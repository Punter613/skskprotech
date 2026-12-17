'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const sql=fs.readFileSync(path.join(__dirname,'../db/migrations/011_supabase_least_privilege.sql'),'utf8').toLowerCase();

test('direct database roles are closed by default',()=>{
  for(const role of ['anon','authenticated']){
    assert.ok(sql.includes('all on all tables in schema public from '+role));
    assert.ok(sql.includes('all on all sequences in schema public from '+role));
    assert.ok(sql.includes('execute on all functions in schema public from '+role));
  }
  assert.ok(sql.includes('alter default privileges'));
});

test('service role is not revoked by the migration',()=>{
  assert.equal(/from\s+service_role/.test(sql),false);
});


test('013 installs the versioned scoped RPC and revokes legacy backend execution',()=>{
  const migration=fs.readFileSync(path.join(__dirname,'../db/migrations/013_outcome_rpc_boundary.sql'),'utf8').toLowerCase();
  assert.match(migration,/create or replace function public\.record_job_outcome_event_v2\(\s*p_job_id text,\s*p_shop_id text,\s*p_expected_revision bigint/);
  assert.match(migration,/security invoker\s+set search_path = ''/);
  assert.match(migration,/revoke execute on function public\.record_job_outcome_event\([^;]+\)\s+from public, anon, authenticated, service_role;/);
  assert.match(migration,/revoke execute on function public\.record_job_outcome_event_v2\([^;]+\)\s+from public, anon, authenticated;/);
  assert.match(migration,/grant execute on function public\.record_job_outcome_event_v2\([^;]+\)\s+to service_role;/);
  assert.match(migration,/for update;/);
  assert.match(migration,/v_revision <> p_expected_revision/);
  assert.match(migration,/has_function_privilege\('service_role', v_old, 'execute'\)/);
  const caller=fs.readFileSync(path.join(__dirname,'../src/services/job.outcome.events.js'),'utf8');
  assert.ok(caller.includes("supabase.rpc('record_job_outcome_event_v2'"));
  assert.ok(!caller.includes("supabase.rpc('record_job_outcome_event'"));
});
