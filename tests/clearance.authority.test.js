'use strict';

// Stride I1 (Brian's rulings 3-6 and decisions D1/D2, Dec 26 2026):
// 3. first clearance code: shop owner only (owner = app_metadata.shop_role "owner");
// 4. clearance holder: a bound signed-in user plus a typed attestation;
//    a shared shop key has no person behind it and is refused (D2);
// 5. corrective evidence required (pinned);
// 6. owner reset with an append-only audit log (actor and time, never the code).
// Hermetic: in-memory stores, no Supabase client.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../src/db');

const VIN = '1FTFW1EF5FFA00071';
const CODE = 'Owner-Code-2026';
const EVIDENCE = { correctiveAction: 'Replaced both front tires showing cords', verifiedResult: 'Tread 10/32, sidewalls intact' };
const owner = (shopId = 'shop_a') => ({ type: 'supabase_user', id: 'user_owner-1', userId: 'owner-1', shopId, shopRole: 'owner' });
const member = (shopId = 'shop_a') => ({ type: 'supabase_user', id: 'user_tech-7', userId: 'tech-7', shopId, shopRole: 'member' });
const shopKey = (shopId = 'shop_a') => ({ type: 'shop_key', id: shopId, shopId });

async function withStore(fn) {
  const saved = { supabase: db.supabase, jobs: global.__jobs, codes: global.__shopClearanceCodes, events: global.__clearanceCodeEvents, env: process.env.NODE_ENV };
  db.supabase = null;
  global.__jobs = {};
  global.__shopClearanceCodes = {};
  global.__clearanceCodeEvents = [];
  process.env.NODE_ENV = 'test';
  try {
    await fn(require('../src/services/hold.clearance'));
  } finally {
    db.supabase = saved.supabase;
    global.__jobs = saved.jobs;
    global.__shopClearanceCodes = saved.codes;
    global.__clearanceCodeEvents = saved.events;
    if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env;
  }
}

async function held(shop = 'shop_a') {
  const { createJob, patchJob } = require('../src/services/job.lifecycle');
  const { detectCriticalSafety, criticalSafetyResult } = require('../src/core/orchestrator/reported.safety');
  const job = await createJob({ customer: { name: 'Synthetic' }, vehicle: { year: 2015, make: 'Ford', model: 'F-150' }, vin: VIN, symptoms: ['tire cords showing'] }, shop);
  const result = criticalSafetyResult(detectCriticalSafety(['tire cords showing']));
  return patchJob(job.jobId, { diagnosis: { result, revision: 1, recordedAt: 'Sat 2026-12-26 6:00 PM EST (UTC-05:00)' } }, shop);
}

const codeOf = err => err?.code;

test('D1: owner role comes only from server-set app_metadata.shop_role', () => {
  const { shopRoleFromUser } = require('../src/auth/supabase.identity');
  assert.equal(shopRoleFromUser({ app_metadata: { shop_role: 'owner' } }), 'owner');
  for (const user of [{ app_metadata: { shop_role: 'OWNER' } }, { app_metadata: { shop_role: 'admin' } }, { user_metadata: { shop_role: 'owner' } }, { app_metadata: {} }, null]) {
    assert.equal(shopRoleFromUser(user), 'member', JSON.stringify(user));
  }
  const source = fs.readFileSync(path.join(__dirname, '../src/auth/supabase.identity.js'), 'utf8');
  assert.ok(source.includes('shopRole: shopRoleFromUser(data.user)'));
  assert.equal(source.includes('user_metadata?.shop_role'), false);
});

test('ruling 3: only the shop owner sets, changes or resets the code; members, shop keys and other shops are refused', async () => {
  await withStore(async c => {
    for (const [principal, expected] of [[null, 'CLEARANCE_USER_REQUIRED'], [shopKey(), 'CLEARANCE_USER_REQUIRED'], [member(), 'CLEARANCE_OWNER_REQUIRED'], [owner('shop_b'), 'CLEARANCE_USER_REQUIRED']]) {
      await assert.rejects(c.setClearanceCode('shop_a', { code: CODE, holder: 'Owner' }, principal), err => codeOf(err) === expected, JSON.stringify(principal));
    }
    assert.equal(global.__shopClearanceCodes.shop_a, undefined, 'nothing stored');
    assert.equal(global.__clearanceCodeEvents.length, 0);

    const set = await c.setClearanceCode('shop_a', { code: CODE, holder: 'Brian (owner)' }, owner());
    assert.deepEqual(set, { set: true, changed: false, holder: 'Brian (owner)' });
    await assert.rejects(c.setClearanceCode('shop_a', { code: 'Another-Code-1', currentCode: CODE, holder: 'x' }, member()), err => codeOf(err) === 'CLEARANCE_OWNER_REQUIRED');
    await assert.rejects(c.resetClearanceCode('shop_a', { code: 'Another-Code-1', holder: 'x' }, member()), err => codeOf(err) === 'CLEARANCE_OWNER_REQUIRED');
    await assert.rejects(c.resetClearanceCode('shop_a', { code: 'Another-Code-1', holder: 'x' }, shopKey()), err => codeOf(err) === 'CLEARANCE_USER_REQUIRED');
    const changed = await c.setClearanceCode('shop_a', { code: 'Changed-Code-1', currentCode: CODE, holder: 'Brian (owner)' }, owner());
    assert.equal(changed.changed, true);
  });
});

test('ruling 4: clearance needs a signed-in user of the shop plus the typed attestation, stored verbatim with user and time', async () => {
  await withStore(async c => {
    const job = await held();
    await c.setClearanceCode('shop_a', { code: CODE, holder: 'Brian (owner)' }, owner());
    const base = { code: CODE, evidence: EVIDENCE, attestation: c.ATTESTATION };
    for (const [principal, expected] of [[null, 'CLEARANCE_USER_REQUIRED'], [shopKey(), 'CLEARANCE_USER_REQUIRED'], [member('shop_b'), 'CLEARANCE_USER_REQUIRED']]) {
      await assert.rejects(c.clearSafetyHold(job.jobId, 'shop_a', base, principal), err => codeOf(err) === expected);
    }
    for (const attestation of [undefined, '', 'yes', 'I agree', c.ATTESTATION.slice(0, -1) + '?']) {
      await assert.rejects(c.clearSafetyHold(job.jobId, 'shop_a', { ...base, attestation }, member()), err => codeOf(err) === 'CLEARANCE_ATTESTATION_REQUIRED', String(attestation));
    }
    const { getJob } = require('../src/services/job.lifecycle');
    assert.equal(((await getJob(job.jobId, 'shop_a', { fresh: true })).safetyClearances || []).length, 0, 'hold stands after every refusal');

    const typed = '  ' + c.ATTESTATION.toUpperCase().replace(/ /g, '   ') + ' ';
    const record = await c.clearSafetyHold(job.jobId, 'shop_a', { ...base, attestation: typed }, member());
    assert.equal(record.clearedBy.userId, 'tech-7');
    assert.equal(record.clearedBy.principalType, 'supabase_user');
    assert.equal(record.attestation.statement, c.ATTESTATION);
    assert.equal(record.attestation.typed, typed, 'stored exactly as typed');
    assert.deepEqual(record.evidence, EVIDENCE);
    assert.ok(Number.isFinite(Date.parse(record.clearedAt)));
    assert.equal(JSON.stringify(record).includes(CODE), false);
  });
});

test('ruling 5 (pinned): corrective evidence is still required with a valid user and attestation', async () => {
  await withStore(async c => {
    const job = await held();
    await c.setClearanceCode('shop_a', { code: CODE, holder: 'Owner' }, owner());
    for (const evidence of [undefined, {}, { correctiveAction: 'Replaced tires' }, { verifiedResult: 'ok ok' }, { correctiveAction: 'x', verifiedResult: 'y' }]) {
      await assert.rejects(c.clearSafetyHold(job.jobId, 'shop_a', { code: CODE, evidence, attestation: c.ATTESTATION }, member()), err => codeOf(err) === 'CLEARANCE_EVIDENCE_REQUIRED');
    }
  });
});

test('ruling 6: owner reset needs no current code, clears a lockout, and every code event is audited without the code', async () => {
  await withStore(async c => {
    const job = await held();
    await c.setClearanceCode('shop_a', { code: CODE, holder: 'Owner' }, owner());
    await assert.rejects(c.resetClearanceCode('shop_b', { code: 'New-Code-2026', holder: 'Owner' }, owner('shop_b')), err => codeOf(err) === 'CLEARANCE_CODE_NOT_SET');
    const attempt = { code: 'wrong-code-1', evidence: EVIDENCE, attestation: c.ATTESTATION };
    let last;
    for (let i = 0; i < c.MAX_FAILED_ATTEMPTS; i++) last = await c.clearSafetyHold(job.jobId, 'shop_a', attempt, member()).catch(err => err);
    assert.equal(last.code, 'CLEARANCE_LOCKED');
    await assert.rejects(c.clearSafetyHold(job.jobId, 'shop_a', { ...attempt, code: CODE }, member()), err => codeOf(err) === 'CLEARANCE_LOCKED');

    const reset = await c.resetClearanceCode('shop_a', { code: 'New-Code-2026', holder: 'Owner' }, owner());
    assert.deepEqual(reset, { reset: true, holder: 'Owner' });
    assert.equal((await c.clearanceCodeStatus('shop_a')).locked, false, 'reset clears the lockout');
    await assert.rejects(c.clearSafetyHold(job.jobId, 'shop_a', { ...attempt, code: CODE }, member()), err => codeOf(err) === 'CLEARANCE_CODE_REJECTED', 'old code is dead');
    await c.clearSafetyHold(job.jobId, 'shop_a', { ...attempt, code: 'New-Code-2026' }, member());

    const events = global.__clearanceCodeEvents.filter(e => e.shop_id === 'shop_a');
    assert.deepEqual(events.map(e => e.event_type), ['SET', 'FAILED_ATTEMPT', 'FAILED_ATTEMPT', 'FAILED_ATTEMPT', 'FAILED_ATTEMPT', 'LOCKOUT', 'RESET', 'FAILED_ATTEMPT', 'HOLD_CLEARED']);
    assert.equal(events.find(e => e.event_type === 'RESET').actor_user_id, 'owner-1');
    assert.equal(events.find(e => e.event_type === 'HOLD_CLEARED').actor_user_id, 'tech-7');
    assert.equal(events.find(e => e.event_type === 'HOLD_CLEARED').job_id, job.jobId);
    assert.ok(events.every(e => Number.isFinite(Date.parse(e.occurred_at))));
    const row = global.__shopClearanceCodes.shop_a;
    const text = JSON.stringify(events);
    for (const secret of [CODE, 'New-Code-2026', 'wrong-code-1', row.code_hash, row.salt]) assert.equal(text.includes(secret), false);
  });
});

test('fail closed: an unwritable audit refuses set, reset and clearance; the code is unchanged and the hold stands', async () => {
  await withStore(async c => {
    const job = await held();
    await c.setClearanceCode('shop_a', { code: CODE, holder: 'Owner' }, owner());
    const before = { ...global.__shopClearanceCodes.shop_a };
    const savedEvents = global.__clearanceCodeEvents;
    Object.defineProperty(global, '__clearanceCodeEvents', { configurable: true, get() { throw new Error('audit down'); } });
    try {
      await assert.rejects(c.resetClearanceCode('shop_a', { code: 'New-Code-2026', holder: 'Owner' }, owner()), err => codeOf(err) === 'SAFETY_HOLD_LOOKUP_FAILED');
      await assert.rejects(c.setClearanceCode('shop_a', { code: 'New-Code-2026', currentCode: CODE, holder: 'Owner' }, owner()), err => codeOf(err) === 'SAFETY_HOLD_LOOKUP_FAILED');
      await assert.rejects(c.clearSafetyHold(job.jobId, 'shop_a', { code: CODE, evidence: EVIDENCE, attestation: c.ATTESTATION }, member()), err => codeOf(err) === 'SAFETY_HOLD_LOOKUP_FAILED');
    } finally {
      Object.defineProperty(global, '__clearanceCodeEvents', { configurable: true, writable: true, value: savedEvents });
    }
    assert.deepEqual(global.__shopClearanceCodes.shop_a, before, 'code unchanged');
    const { getJob } = require('../src/services/job.lifecycle');
    assert.equal(((await getJob(job.jobId, 'shop_a', { fresh: true })).safetyClearances || []).length, 0, 'hold stands');
  });
});

test('audit migration: append-only, service role only, no code columns, mirrored in db/migrations', () => {
  const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261227000000_shop_clearance_code_events.sql'), 'utf8');
  const mirror = fs.readFileSync(path.join(__dirname, '../db/migrations/016_shop_clearance_code_events.sql'), 'utf8');
  assert.equal(mirror, migration);
  const sql = migration.toLowerCase();
  assert.match(sql, /create table if not exists public\.shop_clearance_code_events/);
  assert.match(sql, /revoke all on table public\.shop_clearance_code_events from public, anon, authenticated/);
  assert.match(sql, /grant select, insert on table public\.shop_clearance_code_events to service_role/);
  assert.doesNotMatch(sql, /grant[^;]*(update|delete)[^;]*shop_clearance_code_events/);
  assert.match(sql, /before update or delete on public\.shop_clearance_code_events/);
  const columns = sql.slice(sql.indexOf('('), sql.indexOf(');')).replace(/--.*$/gm, '');
  for (const forbidden of ['code_hash', 'salt', 'code text']) assert.equal(columns.includes(forbidden), false, forbidden);
});
