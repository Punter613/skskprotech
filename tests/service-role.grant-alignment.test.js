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
      if (!m) continue;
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
