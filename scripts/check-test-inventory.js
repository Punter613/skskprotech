'use strict';

// Canonical regression inventory, not a claim of semantic coverage.
// Deliberately accept only the explicit, fail-fast command grammar used here;
// reject unknown syntax rather than silently failing to count its tests.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ROOT = path.resolve(__dirname, '..');
const CHECK = 'node scripts/check-test-inventory.js';
const EXCLUDED = Object.freeze({
  'scripts/stress-sksk-50.js': 'Opt-in isolated-server benchmark; never run against real data.',
  'scripts/smoke_test.sh': 'Live HTTP smoke harness; target and credentials must be reviewed separately.',
  'tests/testForemanPipeline.js': 'Live provider integration; requires GROQ_API_KEY.',
  'scripts/test-atomic-clearance-postgres.sh': 'Native isolated PostgreSQL clearance lab; required in verify-and-build.',
  'tests/sql/atomic_clearance.sql': 'Native SQL fixture; invoked by atomic clearance lab.',
  'scripts/test-outcome-rpc-postgres.sh': 'Native isolated PostgreSQL outcome lab; required in verify-and-build.',
  'tests/outcome.rpc.postgrest.lab.js': 'Optional native PostgREST lab; invoked by the PostgreSQL harness.',
  'tests/sql/outcome_ledger_grants.sql': 'Native SQL fixture; invoked by the required outcome lab.',
  'tests/sql/outcome_rpc_boundary.sql': 'Native SQL fixture; invoked by the PostgreSQL harness.',
  'tests/fixtures/feedback.ledger.js': 'Synthetic feedback ledger fixture, not a test entry point.',
  'tests/fixtures/verified.outcome.job.js': 'Shared fixture, not a test entry point.',
  'tests/helpers/html.sink.lint.js': 'Shared helper, not a test entry point.',
  'tests/helpers/lifecycle.http.app.js': 'Shared HTTP helper, not a test entry point.'
});
function inventory(scripts, files) {
  const errors = [];
  const all = new Set(files);
  const counts = new Map();
  const groups = [];
  const isSuite = f => /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?js$/.test(f);
  const isPlain = f => /^scripts\/test-[a-z0-9-]+\.js$/.test(f);
  const relevant = f => isSuite(f) || isPlain(f) || /^tests\/.*\.(?:[cm]?js|sql|sh|py)$/.test(f) ||
    /^scripts\/(?:test-|smoke_|stress-).*\.(?:[cm]?js|sh|py)$/.test(f);
  const expected = new Set();
  for (const f of all) {
    if (!relevant(f)) continue;
    if (Object.hasOwn(EXCLUDED, f)) continue;
    if (isSuite(f) || isPlain(f)) expected.add(f);
    else errors.push('Unclassified test-tree or harness file: '+f);
  }
  for (const f of Object.keys(EXCLUDED)) if (!all.has(f)) errors.push('Stale exclusion: '+f);
  function add(f, group, kind) {
    if (!all.has(f)) errors.push('Missing test file: '+f);
    if (!expected.has(f)) errors.push('Unexpected or excluded test execution: '+f);
    if (kind === 'suite' ? !isSuite(f) : !isPlain(f)) errors.push('Wrong runner for '+f);
    counts.set(f, (counts.get(f)||0)+1);
    groups.push({ file:f, group, kind });
  }
  const main = scripts['test:ci'];
  if (typeof main !== 'string') return {errors:['Missing test:ci'],groups,expected:[],counts:{}};
  if (scripts.test !== 'npm run test:ci') errors.push('npm test no longer delegates to test:ci');
  const commands = main.split(' && ');
  if (commands.shift() !== CHECK) errors.push('Canonical suite must begin with inventory check');
  const seenGroups = new Set();
  function checkHooks(name) {
    for (const prefix of ['pre','post']) if (Object.hasOwn(scripts,prefix+name)) errors.push('Unreviewed npm lifecycle hook: '+prefix+name);
  }
  checkHooks('test');checkHooks('test:ci');
  for (const cmd of commands) {
    const match = /^npm run ([a-z0-9:-]+)$/.exec(cmd);
    if (!match) { errors.push('Unsupported canonical command: '+cmd); continue; }
    const group = match[1];
    if (seenGroups.has(group)) errors.push('Repeated canonical group: '+group);
    seenGroups.add(group);
    checkHooks(group);
    if (typeof scripts[group] !== 'string') { errors.push('Unknown canonical group: '+group); continue; }
    for (const step of scripts[group].split(' && ')) {
      const suite = /^node --test ((?:[a-zA-Z0-9_./-]+)(?: [a-zA-Z0-9_./-]+)*)$/.exec(step);
      const plain = /^node (scripts\/test-[a-z0-9-]+\.js)$/.exec(step);
      if (suite && suite[1].split(' ').every(f => /^[a-zA-Z0-9_]/.test(f) && isSuite(f) && !f.split('/').some(part => part === '.' || part === '..'))) {
        for (const f of suite[1].split(' ')) add(f,group,'suite');
      }
      else if (plain) add(plain[1],group,'standalone');
      else errors.push('Unsupported test command in '+group+': '+step);
    }
  }
  for (const f of expected) if (!counts.has(f)) errors.push('Orphaned deterministic test: '+f);
  for (const [f,n] of counts) if (n!==1) errors.push('Duplicate canonical execution: '+f+' ('+n+')');
  return {errors,groups,expected:[...expected].sort(),counts:Object.fromEntries(counts)};
}
function repositoryFiles() {
  // Include new, non-ignored files before they are committed, as well as the index.
  return [...new Set(execFileSync('git',['ls-files','-z','--cached','--others','--exclude-standard'],{
    cwd:ROOT,encoding:'utf8',maxBuffer:16*1024*1024
  }).split('\0').filter(Boolean))].sort();
}
function main() {
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT,'package.json'),'utf8')).scripts;
  const files = repositoryFiles();
  const result = inventory(scripts,files);
  for (const f of new Set([...result.expected,...Object.keys(EXCLUDED)])) {
    try {
      if (!fs.lstatSync(path.join(ROOT,f)).isFile()) result.errors.push('Not a regular file: '+f);
    } catch { result.errors.push('Missing from working tree: '+f); }
  }
  if (result.errors.length) {
    console.error(result.errors.join('\n'));process.exitCode=1;return;
  }
  const suites=result.groups.filter(x=>x.kind==='suite').length;
  const standalone=result.groups.filter(x=>x.kind==='standalone').length;
  console.log('Canonical inventory: '+suites+' unique Node test files; '+standalone+' standalone assertion scripts; zero repeated or orphaned entries.');
  console.log('Noncanonical entries: '+Object.keys(EXCLUDED).length+' explicitly classified (fixtures/helpers and live/native harnesses).');
}
if(require.main===module)main();
module.exports={inventory,EXCLUDED,CHECK};
