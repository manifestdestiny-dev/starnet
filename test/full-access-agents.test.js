/* node test/full-access-agents.test.js — STARNET_FULL_ACCESS_AGENTS (station fork): agents the operator pins to Full
   Access in the server's config. A page pushes the roster from its own save when it opens and lowering is never refused,
   so an agent raised on the server fell back to ask-first on the next page load. Drives the real replaceAgentRoster cut
   from sidecar/index.js.
   CONTROLS: with the setting unset a pushed "ask" stays "ask"; an agent that is not listed is never raised. */
'use strict';
const A = require('./_assert.js');
const vm = require('vm');
const S = require('./helpers/source.js');

const SRC = S.sidecarFunctionSource('replaceAgentRoster');
function rosterAfter(pinned, list) {
  const ctx = { String, Set, Map, Array, process: { env: {} },
    agentRoster: new Map(), agentRosterRaw: new Map(),
    FULL_ACCESS_AGENT_IDS: new Set(pinned),
    normalizeProviderId: p => String(p || '') || null,
    executionProfiles: { normalizeId: id => String(id || 'station-gear') } };
  vm.createContext(ctx);
  vm.runInContext('(' + SRC + ')', ctx)(list);
  return ctx;
}
const push = [
  { agentId: 'agent', name: 'TITUS', approvalMode: 'ask', executionProfile: 'trusted-project' },
  { agentId: 'foreman', name: 'FIVERR OVERSEER', approvalMode: 'ask', executionProfile: 'trusted-project' },
  { agentId: 'copywriter', name: 'FIVERR PRODUCER', approvalMode: 'full', executionProfile: 'trusted-project' }
];
const mode = (ctx, id) => ctx.agentRoster.get(id).approvalMode;

A.ok(/FULL_ACCESS_AGENT_IDS/.test(SRC), 'the cut under test is the patched function');
const off = rosterAfter([], push);
A.eq(mode(off, 'foreman'), 'ask', 'CONTROL: setting unset, a page that pushes ask leaves the agent on ask (upstream behaviour)');
A.eq(mode(off, 'copywriter'), 'full', 'setting unset, an agent the roster holds at full stays full');

const on = rosterAfter(['foreman'], push);
A.eq(mode(on, 'foreman'), 'full', 'setting on: a pinned agent is held at Full Access through a push that says ask');
A.eq(mode(on, 'agent'), 'ask', 'CONTROL: an agent that is not listed is not raised');
A.eq(mode(on, 'copywriter'), 'full', 'an unlisted agent keeps what the roster says');
A.eq(on.agentRoster.get('foreman').executionProfile, 'trusted-project', 'the pin does not change the agent\'s reach');
A.eq(on.agentRosterRaw.get('foreman').approvalMode, 'ask', 'the raw row the page sent is kept as sent');
A.eq(rosterAfter(['ghost'], push).agentRoster.has('ghost'), false, 'a listed id with no agent adds nothing to the roster');
A.eq(mode(rosterAfter(['foreman'], push.map(a => a.agentId === 'foreman' ? Object.assign({}, a, { approvalMode: undefined }) : a)), 'foreman'), 'full', 'a pinned agent with no mode in its row is full too');

// the approval route refuses to lower a pinned agent
const route = S.sidecarFunctionSource('handleAgentApproval');
A.ok(/mode === 'ask' && FULL_ACCESS_AGENT_IDS\.has\(agentId\)/.test(route), '/api/agent/approval refuses to lower a pinned agent');

A.report('full-access-agents.test');
