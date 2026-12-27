'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const ALIGN = 'supabase/migrations/20261227010000_service_role_grant_alignment.sql';
const MIRROR = 'db/migrations/017_service_role_grant_alignment.sql';
const ATOMIC = 'supabase/migrations/20261227030000_atomic_clearance.sql';
const PRIVS = ['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger'];

// Executable SQL only: drop comments, collapse whitespace, split statements.
function statements(sql) {
  return sql.replace(/--.*$/gm, '').toLowerCase().split(';').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function privilegeList(stmt) {
  return stmt.replace(/^(grant|revoke) /, '').replace(/ on table .*$/, '').split(',').map(s => s.trim());
}

// Model Supabase's default (service_role starts with ALL on a new public
// table), then replay the grant/revoke statements that touch service_role.
function serviceRoleGrants(table, files) {
  const held = new Set(PRIVS);
  for (const file of files) {
    for (const stmt of statements(read(file))) {
      const m = stmt.match(/^(grant|revoke) (.+?) on table (.+?) (to|from) (.+)$/);
      if (!m || /^revoke grant option for /.test(stmt)) continue;
      const tables = m[3].split(',').map(s => s.trim());
      const roles = m[5].split(',').map(s => s.trim());
      if (!tables.includes(`public.${table}`) || !roles.includes('service_role')) continue;
      const privs = m[2].trim() === 'all' ? PRIVS : privilegeList(stmt);
      for (const p of privs) (m[1] === 'grant' ? held.add(p) : held.delete(p));
    }
  }
  return [...held].sort();
}

test('alignment migration is mirrored byte-for-byte in db/migrations', () => {
  assert.equal(read(MIRROR), read(ALIGN));
});

test('alignment migration only revokes from service_role; never grants, drops or alters', () => {
  const stmts = statements(read(ALIGN));
  assert.equal(stmts.length, 3);
  for (const stmt of stmts) {
    assert.match(stmt, /^revoke [a-z, ]+ on table public\.[a-z_]+ from service_role$/);
    for (const forbidden of ['select', 'insert']) assert.equal(privilegeList(stmt).includes(forbidden), false, `${forbidden} kept`);
  }
  assert.doesNotMatch(read(ALIGN).toLowerCase().replace(/--.*$/gm, ''), /\b(grant|drop|alter|create|truncate table)\b/);
});

test('service_role grants are exact after create + alignment', () => {
  assert.deepEqual(serviceRoleGrants('stripe_events', [
    'supabase/migrations/20261224120000_stripe_events.sql', ALIGN
  ]), ['insert', 'select']);
  assert.deepEqual(serviceRoleGrants('shop_clearance_code_events', [
    'supabase/migrations/20261227000000_shop_clearance_code_events.sql', ALIGN, ATOMIC
  ]), ['insert', 'select']);
  assert.deepEqual(serviceRoleGrants('shop_clearance_codes', [
    'supabase/migrations/20261224000000_shop_clearance_codes.sql', ALIGN, ATOMIC
  ]), ['insert', 'select', 'update']);
});

test('without alignment the default privileges would leave TRUNCATE open (guards the model)', () => {
  assert.ok(serviceRoleGrants('stripe_events', ['supabase/migrations/20261224120000_stripe_events.sql']).includes('truncate'));
});

test('append-only triggers stay intact and alignment does not touch them', () => {
  for (const [file, table] of [
    ['supabase/migrations/20261224120000_stripe_events.sql', 'stripe_events'],
    ['supabase/migrations/20261227000000_shop_clearance_code_events.sql', 'shop_clearance_code_events']
  ]) {
    const sql = read(file).toLowerCase();
    assert.match(sql, new RegExp(`create trigger ${table}_append_only\\s+before update or delete on public\\.${table}`));
    assert.match(sql, new RegExp(`raise exception '${table} is append-only' using errcode = '42501'`));
  }
  assert.doesNotMatch(read(ALIGN).toLowerCase().replace(/--.*$/gm, ''), /trigger \w+_append_only|function/);
});

test('API code only uses the operations each table still grants', () => {
  const methodsOn = (src, constName) => {
    const found = new Set();
    const re = new RegExp(`\\.from\\(${constName}\\)\\s*\\.(\\w+)\\(`, 'g');
    for (const m of src.matchAll(re)) found.add(m[1]);
    return [...found].sort();
  };
  const clearance = read('src/services/hold.clearance.js');
  const payment = read('src/services/payment.evidence.js');
  const codeOps = methodsOn(clearance, 'CODE_TABLE');
  const eventOps = methodsOn(clearance, 'EVENT_TABLE');
  const stripeOps = methodsOn(payment, 'EVENT_TABLE');
  // P1-B: writes moved from split REST requests into invoker RPCs. Pin
  // their SQL operations, prohibit the old direct mutation paths, retain
  // previous table grants, and keep the unrelated Stripe checks unchanged.
  assert.deepEqual(codeOps, ['select']);
  assert.deepEqual(eventOps, []);
  assert.doesNotMatch(clearance, /\.from\(['"]shop_clearance_code_events['"]\)/);
  const sql = read(ATOMIC).replace(/--.*$/gm, '').toLowerCase();
  assert.match(sql, /insert into public\.shop_clearance_code_events/);
  assert.doesNotMatch(sql, /(?:update|delete from|truncate(?: table)?) public\.shop_clearance_code_events/);
  assert.match(sql, /insert into public\.shop_clearance_codes/);
  assert.match(sql, /update public\.shop_clearance_codes/);
  assert.doesNotMatch(sql, /(?:delete from|truncate(?: table)?) public\.shop_clearance_codes/);
  assert.equal((sql.match(/security invoker/g) || []).length, 2);
  assert.ok(stripeOps.length, 'Stripe table access found');
  for (const op of stripeOps) assert.ok(['select', 'insert'].includes(op), `stripe: ${op}`);
});

// D27-03 original grant history: under the same Supabase default-ALL model
// used for #416, no migration through 019 revokes ledger mutations. The
// native PostgreSQL lab independently executes the real base ACL witness.
test('D27-03 base migration history leaves outcome-ledger mutation privileges open', () => {
  const baseline = serviceRoleGrants('job_outcome_events', [
    'db/migrations/009_repair_outcome_lifecycle.sql',
    'db/migrations/010_supabase_security_hardening.sql',
    'db/migrations/011_supabase_least_privilege.sql',
    'db/migrations/012_outcome_revision_integrity.sql',
    'db/migrations/013_outcome_rpc_boundary.sql', MIRROR,
    'db/migrations/019_atomic_clearance.sql'
  ]);
  for (const privilege of ['select', 'insert', 'update', 'delete', 'truncate']) {
    assert.ok(baseline.includes(privilege), privilege);
  }
});

const OUTCOME = 'supabase/migrations/20261227040000_outcome_ledger_grant_alignment.sql';
const OUTCOME_MIRROR = 'db/migrations/020_outcome_ledger_grant_alignment.sql';

test('D27-03 migration is mirrored, transactional and narrowly revoke-only', () => {
  assert.equal(read(OUTCOME), read(OUTCOME_MIRROR));
  const stmts = statements(read(OUTCOME));
  assert.equal(stmts[0], 'begin');
  assert.equal(stmts.at(-1), 'commit');
  assert.deepEqual(stmts.filter(s => /^revoke /.test(s)), [
    'revoke update, delete, truncate, references, trigger on table public.job_outcome_events from service_role',
    'revoke grant option for select, insert on table public.job_outcome_events from service_role'
  ]);
  const body = read(OUTCOME).replace(/--.*$/gm, '').toLowerCase();
  assert.match(body, /execute 'revoke maintain on table public\.job_outcome_events from service_role'/);
  assert.match(body, /server_version_num'\)::integer >= 170000/);
  assert.match(body, /has_any_column_privilege\('service_role', v_table, 'update'\)/);
  assert.match(body, /not pg_catalog\.has_table_privilege\('service_role', v_table, 'select'\)/);
  assert.match(body, /not pg_catalog\.has_table_privilege\('service_role', v_table, 'insert'\)/);
  assert.match(body, /not pg_catalog\.has_function_privilege\('service_role', v_rpc, 'execute'\)/);
  assert.doesNotMatch(body, /\b(?:insert into|update public\.|delete from|truncate table|drop table|alter table|alter default privileges|grant [^;]+ to service_role)\b/);
});

test('D27-03 effective default-ALL model retains only SELECT and INSERT on the ledger', () => {
  assert.deepEqual(serviceRoleGrants('job_outcome_events', [
    'db/migrations/009_repair_outcome_lifecycle.sql',
    'db/migrations/013_outcome_rpc_boundary.sql', OUTCOME
  ]), ['insert', 'select']);
  assert.deepEqual(serviceRoleGrants('service_jobs', [OUTCOME]), [...PRIVS].sort());
});

test('D27-03 v2 and all runtime ledger consumers require only read/append privileges', () => {
  const rpc = read('db/migrations/013_outcome_rpc_boundary.sql').replace(/--.*$/gm, '').toLowerCase();
  assert.match(rpc, /security invoker/);
  assert.match(rpc, /insert into public\.job_outcome_events/);
  assert.match(rpc, /update public\.service_jobs/);
  assert.doesNotMatch(rpc, /(?:update|delete from|truncate(?: table)?) public\.job_outcome_events/);
  for (const file of ['src/services/job.outcome.events.js', 'src/core/learning/active.feedback.projection.js']) {
    const source = read(file);
    const operations = [...source.matchAll(/\.from\('job_outcome_events'\)\s*\.(\w+)\(/g)].map(m=>m[1]);
    assert.deepEqual(operations, ['select'], file);
  }
  assert.match(read('src/services/job.outcome.events.js'), /supabase\.rpc\('record_job_outcome_event_v2'/);
});

test('D27-03 native outcome ACL regression is a mandatory integration-pipeline step', () => {
  assert.match(read('.github/workflows/ci.yaml'),
    /- name: Outcome ledger native PostgreSQL lab \(fresh socket-only cluster\)\s+run: bash scripts\/test-outcome-rpc-postgres\.sh/);
  assert.match(read('scripts/test-outcome-rpc-postgres.sh'), /D27-03 BASE reproduced/);
  assert.match(read('scripts/test-outcome-rpc-postgres.sh'), /outcome_ledger_grants\.sql/);
});
