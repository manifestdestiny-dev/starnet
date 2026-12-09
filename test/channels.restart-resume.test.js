/* node test/channels.restart-resume.test.js - RESUME AFTER A RESTART on a channel (hub restartResume).
   A run the station's own shutdown stopped used to be answered "stopped" and settled, and an attempt a restart cut after
   a tool step waited for someone to reply "continue". With the host's restartResume on, the shutdown leaves the receipt
   pending and says nothing, and the next boot continues the message once, telling the run its earlier steps happened.
   Real hub over the real channel store on an in-memory disk; a restart is a new store over the same disk. Controls:
   resume off, a Stop that is not a shutdown, a next boot with resume off, and a second cut. */
'use strict';
const History = require('./helpers/channel-history.js');
const A = require('./_assert.js');
const pathMod = require('path');
const { makeChannelStore } = require('../sidecar/channels/store.js');
const { makeChannelHub } = (() => {
  if (!process.env.CHANNEL_RETRY_HUB_SOURCE) return require('../sidecar/channels/hub.js');
  const Module = require('node:module'), filename = require.resolve('../sidecar/channels/hub.js');
  const owner = new Module(filename, module); owner.filename = filename; owner.paths = Module._nodeModulePaths(pathMod.dirname(filename));
  owner._compile(require('node:fs').readFileSync(process.env.CHANNEL_RETRY_HUB_SOURCE, 'utf8'), filename);
  return owner.exports;
})();

function memFs() {
  const files = new Map();
  return {
    files,
    readFileSync(p) { if (!files.has(p)) { const e = new Error('ENOENT: ' + p); e.code = 'ENOENT'; throw e; } return files.get(p); },
    writeFileSync(p, data) { files.set(p, String(data)); },
    renameSync(a, b) { if (!files.has(a)) { const e = new Error('ENOENT: ' + a); e.code = 'ENOENT'; throw e; } files.set(b, files.get(a)); files.delete(a); },
    mkdirSync() {}
  };
}

let clk = 1000;
const clock = { now: () => clk++ };
const ROOT = '/ws/channels';
const tick = () => new Promise(r => setTimeout(r, 0));
async function waitFor(pred, n) { for (let i = 0; i < (n || 80) && !pred(); i++) await tick(); }
const hang = () => new Promise(() => {});   // the run the kill interrupted: it never returns

// ONE PROCESS: a fresh store over the shared disk + a hub whose runOnce is `script`. Each boot mints its own run ids.
let bootN = 0;
function boot(disk, script, extra, storeOpts) {
  const tag = 'p' + (++bootN);
  const store = makeChannelStore(Object.assign({ fs: disk, pathMod, root: ROOT, clock }, storeOpts || {}));
  const sends = [], runs = [];
  const supplied = Object.assign({}, extra || {});
  if (typeof supplied.historyForStore === 'function') { supplied.history = supplied.historyForStore(store); delete supplied.historyForStore; }
  const hub = makeChannelHub(Object.assign({
    channel: 'telegram',
    runOnce: async (o) => { runs.push(o); return script(o, runs.length); },
    store,
    send: async (chatId, text) => { sends.push({ chatId: String(chatId), text: String(text) }); return { ok: true, messageId: tag + '-m' + sends.length }; },
    secrets: () => ({ key: 'k', model: 'm', configured: true }),
    emit: () => {},
    newId: (() => { let n = 0; return () => tag + '-run-' + (++n); })(),
    sleep: () => Promise.resolve(), outboxRetryMs: 5
  }, supplied));
  return { store, hub, sends, runs };
}
const userCopies = (list, words) => (list || []).filter(m => m && m.role === 'user' && m.content === words).length;


// the scripted model: one tool step (the side effect), then the run ends the way `end` says
const worker = (audit, end) => async (o) => {
  o.emit('agent.run.start', { runId: o.runId });
  o.emit('agent.tool_call', { runId: o.runId, callId: 'c1', name: 'fs_append' });
  audit.push('LINE');
  if (end === 'hang') return hang();
  if (end === 'cancelled') { o.emit('agent.run.end', { reason: 'cancelled' }); return; }
  o.emit('agent.token', { delta: 'All done.' });
  o.emit('agent.run.end', { reason: 'done' });
};
const msg = { chatId: '4242', chatType: 'dm', userId: 'u1', text: 'build the report', messageId: '7046', ts: 1 };
const pending = p => p.store.ledger.pending('telegram');
const said = p => p.sends.map(s => s.text).join('\n');

(async () => {
  // ---- A. CONTROL: resume off. A run the shutdown stops is answered "stopped" and its receipt is settled (the old behaviour).
  {
    const disk = memFs(), audit = [];
    const p1 = boot(disk, worker(audit, 'cancelled'), { restartResume: () => ({ on: false, shuttingDown: true }) });
    await p1.hub.onInbound(msg);
    await waitFor(() => pending(p1).length === 0);
    A.eq(pending(p1), [], 'CONTROL off: the receipt is settled, so nothing is left to resume');
    A.ok(/stopped from the StarNet app/.test(said(p1)), 'CONTROL off: the chat is told the run was stopped');
  }

  // ---- B. CONTROL: resume on, but the station is NOT shutting down (someone pressed Stop). Unchanged.
  {
    const disk = memFs(), audit = [];
    const p1 = boot(disk, worker(audit, 'cancelled'), { restartResume: () => ({ on: true, shuttingDown: false }) });
    await p1.hub.onInbound(msg);
    await waitFor(() => pending(p1).length === 0);
    A.eq(pending(p1), [], 'CONTROL: a Stop that is not a shutdown still settles the receipt');
    A.ok(/stopped from the StarNet app/.test(said(p1)), 'CONTROL: and is still said');
  }

  // ---- C. resume on + shutting down: nothing is said, the receipt stays; the next boot continues it once.
  {
    const disk = memFs(), audit = [];
    const p1 = boot(disk, worker(audit, 'cancelled'), { restartResume: () => ({ on: true, shuttingDown: true }) });
    let thrown = null;
    try { await p1.hub.onInbound(msg); } catch (e) { thrown = e; }
    A.eq(thrown && thrown.code, 'RESTART_CUT', 'the handler leaves by throwing, so its receipt is not settled');
    A.eq(p1.sends.length, 0, 'nothing is sent for a run the restart stopped');
    const r = pending(p1)[0];
    A.ok(r && r.attempt && r.attempt.tools === 1, 'the receipt is still pending and names the tool step that began');
    p1.hub.close();

    // the next boot, resume on: the message is continued by itself
    const p2 = boot(disk, worker(audit, 'done'), { restartResume: () => ({ on: true, shuttingDown: false }) });
    p2.hub.onStatus({ state: 'up' });
    await waitFor(() => pending(p2).length === 0 && p2.runs.length === 1);
    A.eq(p2.runs.length, 1, 'the cut message runs again by itself, once');
    A.ok(/THIS REQUEST WAS INTERRUPTED AND IS BEING CONTINUED/.test(p2.runs[0].system) && /begun 1 tool step/.test(p2.runs[0].system),
      'the continuing run is told the earlier steps already happened');
    A.ok(!/build the report/.test(p2.runs[0].system), 'the note never copies the chat text into the system prompt');
    A.ok(/Picking it back up now/.test(said(p2)) && /All done\./.test(said(p2)), 'the chat is told it is being picked up, then gets the answer');
    A.ok(!/Reply "continue"/.test(said(p2)), 'nobody is asked to reply "continue"');
    A.eq(pending(p2), [], 'and the receipt is settled by the answer');
  }

  // ---- D. CONTROL: the same cut, but the next boot has resume OFF -> the old rule: no run, the chat is asked.
  {
    const disk = memFs(), audit = [];
    const p1 = boot(disk, worker(audit, 'cancelled'), { restartResume: () => ({ on: true, shuttingDown: true }) });
    try { await p1.hub.onInbound(msg); } catch (_) {}
    p1.hub.close();
    const p2 = boot(disk, worker(audit, 'done'));
    p2.hub.onStatus({ state: 'up' });
    await waitFor(() => pending(p2).length === 0);
    A.eq(p2.runs.length, 0, 'CONTROL: with resume off the cut attempt is not run again');
    A.ok(/Reply "continue"/.test(said(p2)), 'CONTROL: the chat is asked to reply "continue", as before');
  }

  // ---- E. ONE continuation per message: a continuation that is cut again is not continued a second time.
  {
    const disk = memFs(), audit = [];
    const on = { restartResume: () => ({ on: true, shuttingDown: false }) };
    const p1 = boot(disk, worker(audit, 'hang'), on);                  // a crash mid-step
    p1.hub.onInbound(msg);
    await waitFor(() => audit.length === 1);
    p1.hub.close();
    const p2 = boot(disk, worker(audit, 'hang'), on);                  // the continuation is cut too
    p2.hub.onStatus({ state: 'up' });
    await waitFor(() => p2.runs.length === 1 && audit.length === 2);
    A.eq(p2.runs.length, 1, 'a crash-cut attempt is continued once too');
    p2.hub.close();
    const p3 = boot(disk, worker(audit, 'done'), on);
    p3.hub.onStatus({ state: 'up' });
    await waitFor(() => pending(p3).length === 0);
    A.eq(p3.runs.length, 0, 'the second cut is NOT continued again');
    A.ok(/NOT run again/.test(said(p3)), 'the chat is told, and asked, the old way');
  }

  A.report('channels.restart-resume.test');
})().catch(e => { console.error(e); process.exit(1); });
