'use strict';
/* CHAIN OF COMMAND (fork). Upstream StarNet has one level of delegation: only the run a person commands gets
   team.dispatch, and a worker can never pass work on. This module holds the rules for a second level.

   STARNET_DELEGATORS names the agents that may pass work on when they are themselves handed work, and to whom:
     foreman=envoy,copywriter,support;foreman-2=researcher,designer
   Rules, all enforced by the host (none of this is readable from prompt text or tool output):
     - only a listed delegator, and only at depth 1 (handed work by the run a person started), may dispatch;
     - it may dispatch only to its own crew list;
     - never to itself or to an agent already above it in the chain (no loops);
     - a run at depth 2 gets no delegation tools at all, so the chain cannot grow past two hand-offs.

   STARNET_UNATTENDED_DELEGATION names the agents that may start a chain with nobody watching: from a chat channel when
   the sender is the station's owner (or a co-owner), and from their own routines. Such a run is depth 0, keeps the
   same two tools, and (when it is also listed in STARNET_DELEGATORS) hands work to its own crew only.
   Unset, parse() returns an empty map and behaviour is upstream's. */
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_DEPTH = 2;

function parse(spec) {
  const map = new Map();
  for (const part of String(spec || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const id = part.slice(0, i).trim();
    if (!ID_RE.test(id)) continue;
    const crew = part.slice(i + 1).split(/[\s,]+/).map(s => s.trim()).filter(s => ID_RE.test(s) && s !== id);
    if (crew.length) map.set(id, Array.from(new Set(crew)));
  }
  return map;
}

// the facts of one run: how deep it is, who is above it, and (for a delegator) who it may hand work to
function facts(map, o) {
  const depth = Math.max(0, Math.floor(Number(o && o.depth) || 0));
  const chain = (Array.isArray(o && o.chain) ? o.chain : []).map(String).filter(s => ID_RE.test(s)).slice(0, MAX_DEPTH + 1);
  const agentId = String((o && o.agentId) || '');
  const delegated = !!(o && o.delegated);
  // an unattended chain starter (owner's channel message, the agent's own routine): depth 0, its crew if it has one
  if (!delegated && o && o.unattendedLead === true) return { depth: 0, chain: [], delegator: true, unattended: true, crew: (map instanceof Map && map.has(agentId)) ? map.get(agentId).slice() : null };
  // a delegated run with no recorded depth came from a caller that does not take part in the chain: never a delegator
  const delegator = delegated && depth === 1 && chain.length === 1 && map instanceof Map && map.has(agentId) && chain.indexOf(agentId) < 0;
  return { depth, chain, delegator, crew: delegator ? map.get(agentId).filter(id => chain.indexOf(id) < 0) : null };
}

// may the run described by `f` hand work to `targetId`? '' = yes, otherwise the refusal to show the model
function refusal(f, targetId) {
  if (!f) return '';
  if (!f.depth) {                                      // the run a person started: upstream rules apply unchanged...
    if (f.unattended && f.crew && f.crew.indexOf(targetId) < 0) return targetId + ' is not on your crew. Your crew: ' + f.crew.join(', ');   // ...an unattended starter with a crew keeps to it
    return '';
  }
  if (!f.delegator) return 'this run was handed its task and may not pass work on';
  if (f.depth >= MAX_DEPTH) return 'the chain of command stops here: no further hand-offs';
  if (f.chain.indexOf(targetId) >= 0) return 'cannot hand work back up the chain to ' + targetId;
  if (!f.crew || f.crew.indexOf(targetId) < 0) return targetId + ' is not on your crew. Your crew: ' + ((f.crew || []).join(', ') || '(none)');
  return '';
}

// what a run hands to the workers it dispatches
function next(f, agentId) {
  const depth = ((f && f.depth) || 0) + 1;
  return { delegationDepth: depth, delegationChain: ((f && f.chain) || []).concat([String(agentId || '')]).slice(0, MAX_DEPTH + 1) };
}

// the tools a delegator keeps from the orchestrator kit: hand work out and look at the result. No new agents, no
// clones, no routines, no steering of runs it did not start.
const DELEGATOR_KEEPS = new Set(['team.dispatch', 'team.subagents']);
function withheldFromDelegator(name) { return /^(team|routine)\./.test(String(name || '')) && !DELEGATOR_KEEPS.has(String(name)); }

module.exports = { parse, facts, refusal, next, withheldFromDelegator, MAX_DEPTH };
