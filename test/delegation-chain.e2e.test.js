/* node test/delegation-chain.e2e.test.js — the fork's CHAIN OF COMMAND through the REAL sidecar in ASK mode.

   A person's run (agent) hands a job to an overseer (foreman); the overseer hands part of it to its crew (copywriter);
   the crew member runs a command, which a person approves on the run that started the chain. A mock model plays all
   three, keyed on each agent's own system text, and records the tools each was offered.
   CONTROL: the same station without the fork's settings: the overseer is offered no team.dispatch and the crew member
   no shell.exec, exactly as upstream. */
'use strict';
const A = require('./_assert.js');
const http = require('http');
const { SidecarFixture } = require('./helpers/sidecar-fixture.js');

const MARK = { foreman: 'ZQ-FOREMAN-ZQ', copywriter: 'ZQ-WRITER-ZQ', researcher: 'ZQ-RESEARCH-ZQ' };
const sse = (res, chunks) => { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n'); res.write('data: [DONE]\n\n'); res.end(); };
const say = (res, text) => sse(res, [{ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }]);
const call = (res, name, args) => sse(res, [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_' + name + '_' + Date.now(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ finish_reason: 'tool_calls', delta: {} }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }]);

function startMock(script) {
  const seen = [];   // { who, tools:[names], toolResults:[text] }
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      if (req.url.indexOf('/models') >= 0) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'test/model', context_length: 64000, pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'] }] })); }
      if (req.url.indexOf('/chat/completions') < 0) { res.writeHead(404); return res.end(); }
      let body = ''; req.on('data', d => { body += d; }); req.on('end', () => {
        let p = {}; try { p = JSON.parse(body); } catch (_) {}
        const msgs = Array.isArray(p.messages) ? p.messages : [];
        const sys = msgs.filter(m => m.role === 'system').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
        const who = Object.keys(MARK).find(k => sys.indexOf(MARK[k]) >= 0) || 'agent';
        const tools = (p.tools || []).map(t => (t.function && t.function.name) || t.name || '');
        const toolResults = msgs.filter(m => m.role === 'tool').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
        seen.push({ who, tools, toolResults });
        if (!tools.length) return say(res, 'ok');   // a side call (titles and the like), not an agent turn
        script(who, { tools, toolResults, has: n => tools.indexOf(n) >= 0 }, { say: t => say(res, t), call: (n, a) => call(res, n, a) });
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, base: 'http://127.0.0.1:' + server.address().port + '/api/v1' }));
  });
}

// the three agents, as a model would play them. Each acts once; a lead that is told to settle its Task Brief does that
// first and then makes the same call again, as the gate asks.
function makeScript() {
  const did = {};
  return function script(who, t, out) {
    const last = t.toolResults[t.toolResults.length - 1] || '';
    if (/Task Brief gate/.test(last)) { did[who] = false; return out.call('brief_proceed', { objective: 'do the job as asked', deliverable: 'the result', assumptions: ['use the crew'] }); }
    if (did[who]) return out.say(who + ' finished: ' + t.toolResults.join(' ').slice(0, 300));
    did[who] = true;
    if (who === 'agent') return out.call('team_dispatch', { workers: [{ agentId: 'foreman', prompt: 'Run the listing job with your crew.' }] });
    if (who === 'foreman') return t.has('team_dispatch')
      ? out.call('team_dispatch', { workers: [{ agentId: 'copywriter', prompt: 'Build the sheet with a script.' }, { agentId: 'researcher', prompt: 'Not your crew.' }] })
      : out.say('foreman has no way to pass work on');
    if (who === 'copywriter') return t.has('shell_exec') ? out.call('shell_exec', { cmd: 'echo chain-ok-$((6*7))' }) : out.say('copywriter has no shell');
    return out.say(who + ' was asked');
  };
}

async function scenario(label, forkEnv) {
  const mock = await startMock(makeScript());
  const fixture = SidecarFixture.create({ prefix: 'sk-chain-', env: Object.assign({
    SKYNET_OPENROUTER_BASE: mock.base, STARNET_OPENROUTER_BASE: mock.base,
    SKYNET_OPENROUTER_KEY: 'sk-or-v1-chain-fake', STARNET_OPENROUTER_KEY: 'sk-or-v1-chain-fake',
    SKYNET_DEFAULT_MODEL: 'test/model', STARNET_DEFAULT_MODEL: 'test/model', SKYNET_QUEST_REFRESH: '0'
  }, forkEnv) });
  const prompts = [];
  try {
    await fixture.start();
    const B = fixture.baseUrl, H = { 'Content-Type': 'application/json', 'X-StarNet-Token': fixture.token, Origin: B };
    const roster = await fetch(B + '/api/roster', { method: 'POST', headers: H, body: JSON.stringify({ agents: [
      { agentId: 'agent', system: 'LEAD', name: 'TITUS', model: 'test/model' },
      { agentId: 'foreman', system: MARK.foreman, name: 'OVERSEER', model: 'test/model' },
      { agentId: 'copywriter', system: MARK.copywriter, name: 'PRODUCER', model: 'test/model' },
      { agentId: 'researcher', system: MARK.researcher, name: 'RESEARCHER', model: 'test/model' }
    ] }) });
    A.eq(roster.status, 200, label + ': the crew is on the roster');
    const res = await fetch(B + '/api/run', { method: 'POST', headers: H, body: JSON.stringify({ key: 'sk-or-v1-chain-fake', provider: 'openrouter', model: 'test/model',
      agentId: 'agent', streamId: 'chain-' + Date.now(), isTask: true, messages: [{ role: 'user', content: 'Have the overseer run the listing job.' }] }) });
    A.eq(res.status, 200, label + ': the run is admitted');
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '', leadRun = '';
    const events = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch (_) { continue; }
        events.push(ev);
        if (ev.name === 'agent.run.start' && !leadRun) leadRun = ev.payload.runId;
        if (ev.name === 'permission.prompt') {   // the person watching approves each card once
          prompts.push(ev.payload);
          await fixture.json('POST', '/api/consent', { runId: leadRun, promptId: ev.payload.promptId, decision: 'once' });
        }
      }
    }
    return { mock, events, prompts, output: fixture.output() };
  } catch (e) { e.message += '\nsidecar output:\n' + fixture.output().slice(-3000); throw e; }
  finally { await fixture.dispose(); if (mock.server.closeAllConnections) mock.server.closeAllConnections(); await new Promise(r => mock.server.close(r)); }
}

(async () => {
  const on = await scenario('chain on', { STARNET_DELEGATORS: 'foreman=copywriter', STARNET_WORKER_SHELL: 'copywriter', STARNET_DISPATCH_MAX_WORKERS: '6' });
  const turns = who => on.mock.seen.filter(s => s.who === who && s.tools.length);
  A.ok(turns('foreman').length >= 2, 'on: the overseer ran, and came back after its crew reported (' + turns('foreman').length + ' turns)');
  const f = turns('foreman')[0];
  A.ok(f.tools.indexOf('team_dispatch') >= 0, 'on: the overseer is offered team.dispatch');
  for (const n of ['team_spawn', 'team_summon', 'routine_create', 'routine_manage', 'team_resume'])
    A.ok(f.tools.indexOf(n) < 0, 'on: the overseer is not offered ' + n);
  A.ok(turns('copywriter').length >= 2, 'on: the crew member ran, and came back after its command (' + turns('copywriter').length + ' turns)');
  const w = turns('copywriter')[0];
  A.ok(w.tools.indexOf('shell_exec') >= 0, 'on: the crew member is offered shell.exec');
  A.ok(w.tools.indexOf('team_dispatch') < 0, 'on: the crew member is NOT offered team.dispatch (the chain stops at two hand-offs)');
  A.ok(/chain-ok-42/.test(turns('copywriter')[1].toolResults.join(' ')), 'on: its command really ran after approval (the shell computed 6*7)');
  A.eq(turns('researcher').length, 0, 'on: an agent outside the overseer\'s crew never ran');
  A.ok(/not on your crew/.test(turns('foreman')[1].toolResults.join(' ')), 'on: the overseer is told why that hand-off was refused');
  A.ok(on.prompts.length >= 1, 'on: the person watching was asked (' + on.prompts.length + ' approval cards)');
  A.ok(on.prompts.some(p => /chain-ok|echo/.test(JSON.stringify(p))), 'on: one of those cards was the crew member\'s command');
  A.ok(/finished/.test(turns('agent')[turns('agent').length - 1] ? 'finished' : ''), 'on: the lead wrapped up');

  A.ok(/\[chain\] agent > foreman depth=1 run=\S+ \(may hand on to: copywriter\)/.test(on.output), 'on: the service log records the first hand-off and who may hand on');
  A.ok(/\[chain\] agent > foreman > copywriter depth=2 run=/.test(on.output), 'on: and the second, with the whole chain');

  const off = await scenario('chain off', {});
  const offTurns = who => off.mock.seen.filter(s => s.who === who && s.tools.length);
  A.ok(offTurns('foreman').length >= 1, 'CONTROL: the overseer still runs as a plain worker');
  A.ok(offTurns('foreman')[0].tools.indexOf('team_dispatch') < 0, 'CONTROL: without the setting it is offered no team.dispatch');
  A.eq(offTurns('copywriter').length, 0, 'CONTROL: so its crew never runs');

  const direct = await scenario('shell off', { STARNET_DELEGATORS: 'foreman=copywriter' });
  const dTurns = who => direct.mock.seen.filter(s => s.who === who && s.tools.length);
  A.ok(dTurns('copywriter').length >= 1 && dTurns('copywriter')[0].tools.indexOf('shell_exec') < 0, 'CONTROL: with the chain on but STARNET_WORKER_SHELL unset, the crew member has no shell.exec');

  A.report('delegation-chain.e2e');
})().catch(e => { console.error(e); process.exit(1); });
