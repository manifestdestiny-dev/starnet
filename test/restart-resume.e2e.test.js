/* node test/restart-resume.e2e.test.js - RESUME AFTER A RESTART for a run the station page started.

   A graceful shutdown (SIGTERM: a deploy, a systemd restart) ends every run 'cancelled', finishes its journal and
   retires it, so the next boot has nothing to continue. With STARNET_RESUME_AFTER_RESTART=1 a page run the shutdown
   stopped keeps its journal: the next boot lists it as an interrupted, resumable run, the page's own automatic
   recovery can prepare a continuation, and the continued run finishes. Real sidecar, private temp workspace, a mock
   provider that holds the model call open so the shutdown lands mid-run.
   CONTROL: the same sequence without the setting leaves nothing to recover and a 'cancelled' history row. */
'use strict';
const A = require('./_assert.js');
const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');
const { bootToken } = require('./_httpToken.js');
const { allocatePort, BIND_REFUSED } = require('./helpers/ports.js');

const HOST = '127.0.0.1';
const INDEX = path.resolve(__dirname, '..', 'sidecar', 'index.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function startMock() {
  let hold = true; const held = []; const waiters = []; const requests = [];
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      if (req.url.indexOf('/models') >= 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'test/model', context_length: 8000, pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'] }] }));
      }
      if (req.url.indexOf('/chat/completions') >= 0) {
        let body = '';
        req.on('data', d => { body += d; });
        req.on('end', () => {
          try { requests.push(JSON.parse(body)); } catch (_) { requests.push({}); }
          if (hold) { held.push(res); waiters.splice(0).forEach(w => w()); return; }
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'The report is finished.' } }] }) + '\n\n');
          res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    server.listen(0, HOST, () => resolve({
      server, requests, base: 'http://' + HOST + ':' + server.address().port + '/api/v1',
      held() { return held.length ? Promise.resolve() : new Promise(r => waiters.push(r)); },
      answerFromNowOn() { hold = false; for (const r of held.splice(0)) { try { r.destroy(); } catch (_) {} } },
      holdAgain() { hold = true; }
    }));
  });
}

function boot(port, env, attemptsLeft) {
  return new Promise((resolve, reject) => {
    const clean = Object.assign({}, process.env);
    for (const k of Object.keys(clean)) if (/^(STARNET_|SKYNET_|HERMES_)/i.test(k)) delete clean[k];
    const child = spawn(process.execPath, [INDEX], { env: Object.assign(clean, env, { SKYNET_PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', settled = false;
    const onData = d => {
      out += d.toString();
      if (!settled && out.indexOf('http://' + HOST + ':' + port) >= 0) { settled = true; resolve({ child, port, output: () => out }); }
      else if (!settled && BIND_REFUSED.test(out)) {
        settled = true; try { child.kill(); } catch (_) {}
        if (attemptsLeft > 0) resolve(allocatePort().then(next => boot(next, env, attemptsLeft - 1)));
        else reject(new Error('no free port'));
      }
    };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    child.on('error', e => { if (!settled) { settled = true; reject(e); } });
    child.on('close', code => { if (!settled) { settled = true; reject(new Error('sidecar exited before it was up (' + code + '):\n' + out)); } });
    setTimeout(() => { if (!settled) { settled = true; try { child.kill(); } catch (_) {} reject(new Error('boot timeout:\n' + out)); } }, 30000).unref();
  });
}
const exited = child => new Promise(r => { if (child.exitCode !== null || child.signalCode) return r(); child.once('close', () => r()); });

async function scenario(label, resumeOn) {
  const mock = await startMock();
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-restart-resume-'));
  const app = path.join(ws, '_appdata');
  const env = {
    SKYNET_WORKSPACES: ws, SKYNET_OPENROUTER_BASE: mock.base, SKYNET_OPENROUTER_KEY: 'sk-or-v1-restart-resume-fake',
    SKYNET_DEFAULT_MODEL: 'test/model', SKYNET_CLOUD_URL: '', SKYNET_CREDITS_URL: '', SKYNET_EDGE_TTS: '0', SKYNET_LIVE_PRICES: '0',
    LOCALAPPDATA: app, APPDATA: app, XDG_DATA_HOME: app
  };
  if (resumeOn) env.STARNET_RESUME_AFTER_RESTART = '1';
  const agentId = 'resume_agent', streamId = 's_resume_' + (resumeOn ? 'on' : 'off');
  let child2 = null;
  try {
    // ---- boot 1: a page run is held at the provider, then the station gets SIGTERM ----
    const b1 = await boot(await allocatePort(), env, 20);
    const B1 = 'http://' + HOST + ':' + b1.port;
    const t1 = await bootToken(B1, B1);
    const h1 = { 'Content-Type': 'application/json', 'X-StarNet-Token': t1, Origin: B1 };
    const ac = new AbortController();
    const running = fetch(B1 + '/api/run', { method: 'POST', headers: h1, signal: ac.signal,
      body: JSON.stringify({ model: 'test/model', provider: 'openrouter', system: '', agentId, isTask: true, streamId,
        messages: [{ role: 'user', content: 'write the quarterly report' }] }) })
      .then(async r => { try { await r.text(); } catch (_) {} return r.status; }).catch(() => 0);
    await Promise.race([mock.held(), sleep(20000).then(() => { throw new Error(label + ': the model call never reached the provider\n' + b1.output()); })]);
    const snap = await (await fetch(B1 + '/api/state/snapshot', { headers: h1 })).json();
    const live = snap.runs.find(r => r.agentId === agentId);
    A.ok(live && live.source === 'interactive', label + ': the run is in flight when the restart arrives');
    b1.child.kill('SIGTERM');
    await Promise.race([exited(b1.child), sleep(8000)]);
    A.ok(b1.child.exitCode !== null || b1.child.signalCode, label + ': the station exits on SIGTERM');
    await running;

    // ---- boot 2: what is left to continue? ----
    mock.answerFromNowOn();
    const b2 = await boot(await allocatePort(), env, 20);
    child2 = b2.child;
    const B2 = 'http://' + HOST + ':' + b2.port;
    const t2 = await bootToken(B2, B2);
    const h2 = { 'Content-Type': 'application/json', 'X-StarNet-Token': t2, Origin: B2 };
    const get = async p => (await fetch(B2 + p, { headers: h2 })).json();
    let rec = null, rows = [];
    for (let i = 0; i < 40; i++) {   // the boot scan runs just after the port opens
      rec = ((await get('/api/run-recoveries?streamId=' + streamId)).recoveries || []).find(r => r.runId === live.runId) || null;
      rows = ((await get('/api/runs?agent=' + agentId)).runs || []).filter(r => r.runId === live.runId);
      if (rows.length && (rec || !resumeOn)) break;
      await sleep(250);
    }
    return { mock, live, rec, rows, B2, h2, get, agentId, streamId };
  } finally {
    // the caller ends boot 2 (it may still need it); boot 1 is already gone
    scenario.cleanup = scenario.cleanup || [];
    scenario.cleanup.push(() => { try { if (child2) child2.kill('SIGKILL'); } catch (_) {} try { mock.server.close(); } catch (_) {} try { fs.rmSync(ws, { recursive: true, force: true }); } catch (_) {} });
  }
}

(async () => {
  try {
    // ---- CONTROL: the setting off. The shutdown finishes the run; nothing can be continued. ----
    const off = await scenario('off', false);
    A.eq(off.rec, null, 'CONTROL off: no recovery is offered for the run the shutdown stopped');
    A.eq(off.rows.map(r => r.reason), ['cancelled'], 'CONTROL off: its history row says cancelled');

    // ---- the setting on: the run is interrupted, resumable, and continues to the end ----
    const on = await scenario('on', true);
    A.ok(on.rec, 'on: the stopped run is offered for recovery after the restart');
    A.eq(on.rec && on.rec.status, 'resumable', 'on: and it can be continued without a review');
    A.eq(on.rows.map(r => r.reason), ['interrupted'], 'on: its one history row says interrupted, not cancelled');

    const prepared = await fetch(on.B2 + '/api/run-recoveries/continue', { method: 'POST', headers: on.h2,
      body: JSON.stringify({ runId: on.live.runId, agentId: on.agentId, recoveryToken: on.rec.recoveryToken, continuationId: 'resume-e2e', mode: 'automatic' }) });
    const pBody = await prepared.json().catch(() => ({}));
    A.eq(prepared.status, 200, 'on: the page\'s automatic continuation is accepted: ' + JSON.stringify(pBody).slice(0, 200));

    const before = on.mock.requests.length;
    const cont = await fetch(on.B2 + '/api/run', { method: 'POST', headers: on.h2,
      body: JSON.stringify({ model: 'test/model', provider: 'openrouter', system: '', messages: [], agentId: on.agentId, isTask: true, streamId: on.streamId,
        recovery: { sourceRunId: on.live.runId, continuationId: 'resume-e2e', continuationToken: pBody.continuationToken } }) });
    const text = await cont.text();
    A.eq(cont.status, 200, 'on: the continuation runs');
    A.ok(/The report is finished\./.test(text), 'on: and the continued run reaches its answer');
    const sent = on.mock.requests[before] || {};
    A.ok((sent.messages || []).some(m => m.role === 'user' && /quarterly report/.test(JSON.stringify(m.content))), 'on: the continuation carries the original request to the model');

    let after = [];
    for (let i = 0; i < 20; i++) { after = (await on.get('/api/runs?agent=' + on.agentId)).runs || []; if (after.some(r => r.recoveryOf === on.live.runId)) break; await sleep(250); }
    A.ok(after.some(r => r.recoveryOf === on.live.runId && r.reason === 'done'), 'on: history shows the continuation finished, linked to the run it resumed');
    const left = ((await on.get('/api/run-recoveries?streamId=' + on.streamId)).recoveries || []).filter(r => r.runId === on.live.runId && r.status === 'resumable');
    A.eq(left, [], 'on: once continued, the run is not offered again');
  } finally {
    for (const fn of (scenario.cleanup || [])) fn();
  }
  A.report('restart-resume.e2e.test');
})().catch(e => { for (const fn of (scenario.cleanup || [])) { try { fn(); } catch (_) {} } console.error(e); process.exit(1); });
