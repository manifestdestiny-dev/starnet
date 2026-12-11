/* node test/delegation-chain.test.js — the fork's CHAIN OF COMMAND (sidecar/delegation-chain.js).
   1. the rules themselves: who is a delegator, how deep, who it may hand work to;
   2. the tool list a delegator's run is projected (same projection the authority census drives);
   3. team.dispatch against a fake run host: crew-only, no loops, depth carried to the worker, worker cap.
   Each block carries a control: the same call without the setting behaves as upstream. */
'use strict';
const A = require('./_assert.js');
const path = require('path');
const DC = require('../sidecar/delegation-chain.js');
const Census = require('./helpers/authority-census.js');
const { makeOrchestrationTools } = require('../sidecar/tools/builtin/orchestration.js');
const ROOT = path.resolve(__dirname, '..');

(async () => {
  // ---- 1. rules ----
  const map = DC.parse('foreman=envoy, copywriter support;foreman-2=researcher,designer;bad id=x;solo=;loop=loop');
  A.eq(Array.from(map.keys()).join(','), 'foreman,foreman-2', 'only well-formed delegators with a crew are kept (a self-only crew is empty)');
  A.eq(map.get('foreman').join(','), 'envoy,copywriter,support', 'crew list accepts commas and spaces');
  A.eq(DC.parse('').size, 0, 'CONTROL: unset means no delegators');

  const lead = DC.facts(map, { agentId: 'agent', delegated: false });
  A.ok(lead.depth === 0 && !lead.delegator && lead.crew === null, 'the run a person started is depth 0 and not a "delegator"');
  A.eq(DC.refusal(lead, 'anyone'), '', 'CONTROL: the commanded run keeps upstream rules (no chain refusal)');

  const n1 = DC.next(lead, 'agent');
  A.ok(n1.delegationDepth === 1 && n1.delegationChain.join(',') === 'agent', 'its workers are depth 1 with the lead above them');
  const overseer = DC.facts(map, { agentId: 'foreman', delegated: true, depth: n1.delegationDepth, chain: n1.delegationChain });
  A.ok(overseer.delegator && overseer.crew.join(',') === 'envoy,copywriter,support', 'a listed agent handed work by the lead is a delegator with its crew');
  A.eq(DC.refusal(overseer, 'copywriter'), '', 'it may hand work to its crew');
  A.ok(/not on your crew/.test(DC.refusal(overseer, 'researcher')), 'not to another crew');
  A.ok(DC.refusal(overseer, 'agent') !== '', 'not back up to the lead');

  const plain = DC.facts(map, { agentId: 'copywriter', delegated: true, depth: 1, chain: ['agent'] });
  A.ok(!plain.delegator && /may not pass work on/.test(DC.refusal(plain, 'envoy')), 'an unlisted worker cannot pass work on');
  const n2 = DC.next(overseer, 'foreman');
  A.ok(n2.delegationDepth === 2 && n2.delegationChain.join(',') === 'agent,foreman', 'a delegator\'s workers are depth 2');
  const deep = DC.facts(map, { agentId: 'foreman-2', delegated: true, depth: n2.delegationDepth, chain: n2.delegationChain });
  A.ok(!deep.delegator && DC.refusal(deep, 'researcher') !== '', 'a listed delegator at depth 2 is NOT a delegator: the chain stops at two hand-offs');
  const unknown = DC.facts(map, { agentId: 'foreman', delegated: true });
  A.ok(!unknown.delegator, 'a delegated run with no recorded depth (team.spawn, resume, a line) is never a delegator');
  const crossed = DC.facts(DC.parse('foreman=agent,envoy'), { agentId: 'foreman', delegated: true, depth: 1, chain: ['agent'] });
  A.eq(crossed.crew.join(','), 'envoy', 'an ancestor named in a crew list is dropped from it (no loops)');
  A.ok(DC.withheldFromDelegator('team.spawn') && DC.withheldFromDelegator('team.summon') && DC.withheldFromDelegator('routine.create'), 'a delegator gets no clones, new agents or routines');
  A.ok(!DC.withheldFromDelegator('team.dispatch') && !DC.withheldFromDelegator('team.subagents') && !DC.withheldFromDelegator('fs.read'), 'it keeps dispatch, the read-back and everything outside that kit');

  // ---- 2. projection: what tools a delegator run is given ----
  const worker = Census.ORIGINS.find(x => x.id === 'worker');
  const cells = async (extra) => Census.projectMatrix(ROOT, { id: 'x@ask', origin: Object.assign({}, worker, { o: Object.assign({}, worker.o, extra) }), posture: 'ask', facts: {} });
  const has = (c, name) => (c.granted || []).indexOf(name) >= 0;
  const base = await cells({});
  A.ok(!has(base, 'team.dispatch'), 'CONTROL: an ordinary worker has no team.dispatch');
  A.ok(!has(base, 'shell.exec'), 'CONTROL: an ordinary ASK worker has no shell.exec');
  const del = await cells({ delegator: true });
  A.ok(has(del, 'team.dispatch'), 'a delegator worker is given team.dispatch');
  for (const t of ['team.spawn', 'team.summon', 'team.resume', 'team.steer', 'team.interrupt', 'routine.create', 'routine.manage', 'routine.list'])
    A.ok(!has(del, t), 'but not ' + t);
  A.eq(has(del, 'shell.exec'), false, 'being a delegator does not add shell');
  const att = await cells({ attendedProcess: true });
  A.ok(has(att, 'shell.exec') && has(att, 'verify.run'), 'an attended worker (STARNET_WORKER_SHELL, watched chain) is given shell.exec and verify.run');
  A.ok(!has(att, 'team.dispatch'), 'and that does not make it a delegator');

  // ---- 3. team.dispatch ----
  const roster = new Map([['agent', { name: 'TITUS' }], ['foreman', { name: 'OVERSEER' }], ['copywriter', { name: 'PRODUCER' }], ['envoy', { name: 'INTAKE' }], ['researcher', { name: 'RESEARCHER' }]]);
  const host = () => { const calls = []; const fn = async (o) => { calls.push(o); return { reason: 'done', messages: [{ role: 'assistant', content: 'out:' + o.agentId }], usd: 0 }; }; fn.calls = calls; return fn; };
  let n = 0; const newId = () => 'r' + (++n);
  const mk = (ro, more) => makeOrchestrationTools(Object.assign({ runOnce: ro, roster: () => roster, key: 'k', model: 'm', perWorker: 1, newId }, more || {})).dispatchTool;
  const ctxOf = (agentId, delegation, more) => Object.assign({ agentId, runId: 'run-' + agentId, signal: { aborted: false }, emit: () => {}, consent: {}, delegation }, more || {});

  // the lead hands to an overseer: the worker run carries depth 1 and the watched-root bit
  let ro = host();
  await mk(ro).run({ workers: [{ agentId: 'foreman', prompt: 'run the Fiverr job' }] }, ctxOf('agent', lead, { attendedRoot: true }));
  A.eq(ro.calls.length, 1, 'lead -> overseer runs');
  A.ok(ro.calls[0].delegationDepth === 1 && ro.calls[0].delegationChain.join(',') === 'agent', 'the overseer run is told it is depth 1 under the lead');
  A.eq(ro.calls[0].attendedRoot, true, 'and that a person is watching the chain');
  A.eq(ro.calls[0].lead, undefined, 'it is still not a lead');

  // the overseer hands to its crew, and is refused everything else
  ro = host();
  const out = await mk(ro).run({ workers: [{ agentId: 'copywriter', prompt: 'write' }, { agentId: 'researcher', prompt: 'other crew' }, { agentId: 'agent', prompt: 'back up' }] }, ctxOf('foreman', overseer, { attendedRoot: true }));
  A.eq(ro.calls.map(c => c.agentId).join(','), 'copywriter', 'overseer -> crew member runs; the other-crew and back-up-the-chain targets never start');
  A.ok(ro.calls[0].delegationDepth === 2 && ro.calls[0].delegationChain.join(',') === 'agent,foreman', 'the crew run is depth 2 under lead and overseer');
  A.ok(/not on your crew/.test(JSON.stringify(out)) && /back up the chain|not on your crew/.test(JSON.stringify(out)), 'the refusals are reported to the overseer');

  // a crew member at depth 2 cannot hand on, even if something gave it the tool
  ro = host();
  const crewFacts = DC.facts(map, { agentId: 'copywriter', delegated: true, depth: 2, chain: ['agent', 'foreman'] });
  await mk(ro).run({ workers: [{ agentId: 'envoy', prompt: 'x' }] }, ctxOf('copywriter', crewFacts));
  A.eq(ro.calls.length, 0, 'depth 2 -> nothing runs');

  // CONTROL: with no chain facts at all (upstream caller) dispatch behaves as before
  ro = host();
  await mk(ro).run({ workers: [{ agentId: 'researcher', prompt: 'x' }] }, ctxOf('agent', undefined));
  A.eq(ro.calls.length, 1, 'CONTROL: no chain facts, no chain refusal');

  // worker cap
  ro = host();
  const capped = await mk(ro, { maxWorkers: 2 }).run({ workers: [{ agentId: 'foreman', prompt: 'a' }, { agentId: 'copywriter', prompt: 'b' }, { agentId: 'envoy', prompt: 'c' }] }, ctxOf('agent', lead));
  A.eq(ro.calls.length, 2, 'a cap of 2 starts 2 workers');
  A.ok(/NOT dispatched|not-dispatched|NOT RUN/.test(JSON.stringify(capped)), 'and says which one did not run');
  ro = host();
  await mk(ro).run({ workers: [{ agentId: 'foreman', prompt: 'a' }, { agentId: 'copywriter', prompt: 'b' }, { agentId: 'envoy', prompt: 'c' }] }, ctxOf('agent', lead));
  A.eq(ro.calls.length, 3, 'CONTROL: no cap starts all 3');

  // ---- 4. unattended chain starters (STARNET_UNATTENDED_DELEGATION) and the consent tier that lets them dispatch ----
  const starter = DC.facts(map, { agentId: 'agent', delegated: false, unattendedLead: true });
  A.ok(starter.delegator && starter.depth === 0 && starter.crew === null, 'an unattended starter with no crew list is a depth-0 delegator over the whole roster');
  A.eq(DC.refusal(starter, 'researcher'), '', 'it may hand work to anyone, as the commanded run can');
  const starter2 = DC.facts(map, { agentId: 'foreman', delegated: false, unattendedLead: true });
  A.ok(/not on your crew/.test(DC.refusal(starter2, 'researcher')) && DC.refusal(starter2, 'envoy') === '', 'a starter that has a crew list keeps to it');
  A.ok(!DC.facts(map, { agentId: 'foreman', delegated: true, unattendedLead: true }).unattended, 'a handed-over run is never an unattended starter');
  const n3 = DC.next(starter, 'agent');
  A.ok(DC.facts(map, { agentId: 'foreman', delegated: true, depth: n3.delegationDepth, chain: n3.delegationChain }).delegator, 'its overseers are depth 1 and may hand on, so the two-level chain works unattended too');

  const { makeConsentBroker } = require('../sidecar/permissions.js');
  const dispatch = { name: 'team.dispatch', capability: 'orchestrator', scope: 'execute', requiresConsent: true };
  const broker = (extra) => makeConsentBroker(Object.assign({ surface: 'autonomous', agentId: 'agent' }, extra));
  const verdict = async (b, tool) => { const d = await b({ id: 'c1', name: tool.name, args: { workers: [] } }, tool); return !!(d && d.allow === true); };
  A.eq(await verdict(broker({}), dispatch), false, 'CONTROL: an unattended run with no grant may not dispatch');
  A.eq(await verdict(broker({ delegationGrant: () => true }), dispatch), true, 'the host grant lets an unattended run dispatch');
  A.eq(await verdict(broker({ delegationGrant: () => false }), dispatch), false, 'CONTROL: a grant that says no (tainted run) does not');
  for (const name of ['team.spawn', 'team.summon', 'routine.create', 'shell.exec'])
    A.eq(await verdict(broker({ delegationGrant: () => true }), { name, capability: name === 'shell.exec' ? 'workbench' : 'orchestrator', scope: 'execute', requiresConsent: true }), false, 'the grant covers team.dispatch only, not ' + name);

  // the hub hands the run the owner-sender fact; the run host is its only reader
  const hubSrc = require('fs').readFileSync(path.join(ROOT, 'sidecar/channels/hub.js'), 'utf8');
  A.ok(/ownerSender: \(!lineWithheld && senderIsOwner === true\) \|\| undefined/.test(hubSrc), 'the hub passes ownerSender from its own owner check, withheld on a withheld line');

  A.report('delegation-chain.test');
})().catch(e => { console.error(e); process.exit(1); });
