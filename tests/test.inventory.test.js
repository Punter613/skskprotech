'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {inventory,EXCLUDED,CHECK}=require('../scripts/check-test-inventory');
const files=[...Object.keys(EXCLUDED),'tests/a.test.js','tests/nested/b.test.js','scripts/test-example.js'];
const make=()=>({test:'npm run test:ci','test:ci':CHECK+' && npm run test:one && npm run test:two',
  'test:one':'node --test tests/a.test.js tests/nested/b.test.js',
  'test:two':'node scripts/test-example.js'});
test('canonical inventory counts distinct suites and standalone scripts',()=>{
 const r=inventory(make(),files);assert.deepEqual(r.errors,[]);assert.equal(r.groups.length,3);
 assert.equal(r.groups.filter(x=>x.kind==='suite').length,2);
});
test('new nested deterministic suites and standalone scripts cannot become orphaned',()=>{
 const r=inventory(make(),[...files,'tests/nested/new.test.js','scripts/test-new.js']);
 assert.ok(r.errors.includes('Orphaned deterministic test: tests/nested/new.test.js'));
 assert.ok(r.errors.includes('Orphaned deterministic test: scripts/test-new.js'));
});
test('repeated canonical files fail even across different groups',()=>{
 const s=make();s['test:two']+=' && node --test tests/a.test.js';
 assert.ok(inventory(s,files).errors.includes('Duplicate canonical execution: tests/a.test.js (2)'));
});
test('repeated groups and missing paths fail',()=>{
 const s=make();s['test:ci']+=' && npm run test:two';s['test:one']+=' tests/absent.test.js';
 const e=inventory(s,files).errors;assert.ok(e.includes('Repeated canonical group: test:two'));
 assert.ok(e.includes('Missing test file: tests/absent.test.js'));
});
test('unknown command forms and selection flags fail closed',()=>{
 for(const cmd of ['node --test --test-only tests/a.test.js','node --test tests/*.test.js','node --test tests/a.test.js || true','npm run test:one']){
  const s=make();s['test:one']=cmd;
  assert.ok(inventory(s,files).errors.some(e=>e.includes('Unsupported test command')));
 }
});
test('live harnesses cannot be promoted accidentally and exclusions cannot go stale',()=>{
 const s=make();s['test:two']+=' && node --test tests/live.harness.test.js';
 assert.ok(inventory(s,files).errors.includes('Unexpected or excluded test execution: tests/live.harness.test.js'));
 assert.ok(inventory(make(),files.filter(f=>f!=='tests/testForemanPipeline.js')).errors.includes('Stale exclusion: tests/testForemanPipeline.js'));
});
test('unclassified files and bypassed canonical entrypoint fail',()=>{
 const s=make();s.test='node --test tests/a.test.js';s['test:ci']=s['test:ci'].replace(CHECK+' && ','');
 const e=inventory(s,[...files,'tests/unknown.js']).errors;
 assert.ok(e.includes('Unclassified test-tree or harness file: tests/unknown.js'));
 assert.ok(e.includes('npm test no longer delegates to test:ci'));
 assert.ok(e.includes('Canonical suite must begin with inventory check'));
});

test('canonical npm lifecycle hooks cannot hide additional test executions',()=>{
 const s=make();s['pretest:one']='node --test tests/a.test.js';s['posttest:ci']='node other.js';
 const e=inventory(s,files).errors;
 assert.ok(e.includes('Unreviewed npm lifecycle hook: pretest:one'));
 assert.ok(e.includes('Unreviewed npm lifecycle hook: posttest:ci'));
});
