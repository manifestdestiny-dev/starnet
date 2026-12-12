/* node test/cron.silent-upstream.test.js — a routine that reads other routines' reports (contextFrom) when one of them
   stayed silent. Every unattended run is told to reply "[SILENT]" when it has nothing to report; upstream treats that
   as "no successful output" and fails the reader, and every routine above it. With STARNET_SILENT_UPSTREAM_OK=1 a clean,
   silent upstream is passed on as "nothing to report". Drives the real cronContextFor cut from sidecar/index.js.
   CONTROLS: the setting off still throws; a failed or empty upstream throws either way. */
'use strict';
const A = require('./_assert.js');
const vm = require('vm');
const S = require('./helpers/source.js');

const SRC = S.sidecarFunctionSource('cronContextFor');
function contextFor(on, jobs, reader) {
  const ctx = { String, Set, Math, Error, Array,
    SILENT_UPSTREAM_OK: on,
    cronStringList: (v) => Array.isArray(v) ? v.slice() : [],
    cronStore: { getJob: (list, id) => list.find(j => j.id === id) || null },
    PromptScrub: { scrubStored: s => s } };
  vm.createContext(ctx);
  return vm.runInContext('(' + SRC + ')', ctx)(reader, jobs);
}
const jobs = [
  { id: 'a', name: 'Daily Log Report: ETSY RESEARCHER', lastStatus: 'ok', lastOutput: '[SILENT]' },
  { id: 'b', name: 'Daily Log Report: ETSY PUBLISHER', lastStatus: 'ok', lastOutput: 'ETSY PUBLISHER: Nothing today.' },
  { id: 'c', name: 'Daily Log Report: FAILED', lastStatus: 'error', lastOutput: 'boom' },
  { id: 'd', name: 'Daily Log Report: NEVER RAN', lastStatus: 'ok', lastOutput: '' },
  { id: 'e', name: 'Daily Log Report: PADDED', lastStatus: 'ok', lastOutput: '  [SILENT]\n' }
];
const reader = refs => ({ id: 'r', contextFrom: refs });
const thrown = fn => { try { fn(); return ''; } catch (e) { return String(e.message); } };

A.ok(/SILENT_UPSTREAM_OK/.test(SRC), 'the cut under test is the patched function');
A.ok(/has no successful output/.test(thrown(() => contextFor(false, jobs, reader(['a', 'b'])))), 'CONTROL: setting off, a silent upstream fails the reader (upstream behaviour, the bug)');

const out = contextFor(true, jobs, reader(['a', 'b']));
A.ok(/### Daily Log Report: ETSY RESEARCHER \[a\]\nNothing to report\./.test(out), 'setting on: the silent report is passed on, under its own name, as nothing to report');
A.ok(out.indexOf('[SILENT]') < 0, 'the marker itself never reaches the reader (it would be told to go silent too)');
A.ok(/### Daily Log Report: ETSY PUBLISHER \[b\]\nETSY PUBLISHER: Nothing today\./.test(out), 'the other reports are passed on unchanged');
A.ok(/Nothing to report\./.test(contextFor(true, jobs, reader(['e']))), 'a padded marker counts as silent too');
A.ok(/FAILED has no successful output/.test(thrown(() => contextFor(true, jobs, reader(['b', 'c'])))), 'CONTROL: setting on, a FAILED upstream still stops the reader');
A.ok(/NEVER RAN has no successful output/.test(thrown(() => contextFor(true, jobs, reader(['d'])))), 'CONTROL: setting on, an upstream with no output still stops the reader');
A.ok(/does not exist/.test(thrown(() => contextFor(true, jobs, reader(['zz'])))), 'CONTROL: a missing upstream still stops the reader');
A.eq(contextFor(true, jobs, reader(['b'])), contextFor(false, jobs, reader(['b'])), 'with no silent upstream the two settings produce the same text');

A.report('cron.silent-upstream.test');
