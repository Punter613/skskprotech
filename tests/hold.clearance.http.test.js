'use strict';

// Audited DO NOT DRIVE hold clearance and VIN-bound holds (owner rulings,
// Brian, Dec 23 2026), over real HTTP with the production access middleware.
// Hermetic: in-memory job store, no Supabase client, no providers, loopback.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const db = require('../src/db');

const ENV_KEYS = ['NODE_ENV', 'SKSK_SKIP_AUTH', 'SKSK_API_KEYS', 'SKSK_API_KEY', 'SKSK_SHOP_KEY_BINDINGS', 'SKSK_REQUIRE_PERSISTENCE', 'RENDER', 'IS_PULL_REQUEST'];
const VIN = '1FTFW1ET1EFA00001';
const CODE = 'Bay3-Supervisor-77';
const { ATTESTATION } = require('../src/services/hold.clearance');
const EVIDENCE = { correctiveAction: 'Replaced both front tires showing cords', verifiedResult: 'New tread 10/32, sidewalls intact, torqued 150 ft-lb' };

async function withApp(fn) {
  const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const savedSupabase = db.supabase;
  const savedJobs = global.__jobs;
  const savedCodes = global.__shopClearanceCodes;
  db.supabase = null;
  global.__jobs = {};
  global.__shopClearanceCodes = {};
  process.env.NODE_ENV = 'test';
  for (const k of ['SKSK_SKIP_AUTH', 'SKSK_API_KEY', 'SKSK_REQUIRE_PERSISTENCE', 'RENDER', 'IS_PULL_REQUEST']) delete process.env[k];
  process.env.SKSK_API_KEYS = 'clr-alpha-key,clr-beta-key';
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({ 'clr-alpha-key': 'shop_alpha', 'clr-beta-key': 'shop_beta' });
  const { requireApiAccess } = require('../src/middleware/api.access');
  const app = express();
  app.use(express.json());
  // Stride I1: a verified Supabase user session, simulated after the real
  // shop-key check (requireApiAccess binds the shop). X-Test-User: none means
  // the shared shop key alone; otherwise the user id and shop role.
  app.use('/api/jobs', requireApiAccess, (req, _res, next) => {
    const asUser = req.get('x-test-user');
    if (asUser && asUser !== 'none') {
      const [userId, role] = asUser.split(':');
      req.auth = { type: 'supabase_user', id: `user_${userId}`, userId, shopId: req.shopId, shopRole: role === 'owner' ? 'owner' : 'member' };
    }
    next();
  }, require('../src/routes/jobs.protected'));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/jobs`;
  // Default caller: the shop owner, signed in. Clearance requests carry the
  // attestation unless a test sets it explicitly.
  const call = async (method, path, key, body, user = 'owner-1:owner') => {
    if (body && /\/safety-clearance$/.test(path) && !Object.hasOwn(body, 'attestation')) body = { ...body, attestation: ATTESTATION };
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'X-Test-User': user, ...(key ? { 'X-SKSK-API-Key': key } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  };
  try {
    await fn({ call });
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.supabase = savedSupabase;
    global.__jobs = savedJobs;
    global.__shopClearanceCodes = savedCodes;
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

async function heldJob(shop, { vin = VIN } = {}) {
  const { createJob, patchJob } = require('../src/services/job.lifecycle');
  const { detectCriticalSafety, criticalSafetyResult } = require('../src/core/orchestrator/reported.safety');
  const job = await createJob({ customer: { name: 'Synthetic held' }, vehicle: { year: 2014, make: 'Ford', model: 'F-150' }, vin, symptoms: ['tire cords showing'] }, shop);
  const result = criticalSafetyResult(detectCriticalSafety(['tire cords showing']));
  return patchJob(job.jobId, { diagnosis: { result, revision: 1, recordedAt: '2026-12-23T23:00:00.000Z' } }, shop);
}

async function openJob(shop, vin = VIN) {
  const { createJob } = require('../src/services/job.lifecycle');
  return createJob({ customer: { name: 'Synthetic fresh' }, vehicle: { year: 2014, make: 'Ford', model: 'F-150' }, vin, symptoms: ['oil change'] }, shop);
}

const releaseRefusal = async (job, shop) => {
  const { assertReleaseAllowed } = require('../src/services/hold.clearance');
  try { await assertReleaseAllowed(job, shop); return null; } catch (err) { return err.code; }
};

test('clearance: no code, wrong code, missing evidence, no shop and no hold are all refused; hold stands', async () => {
  await withApp(async ({ call }) => {
    const held = await heldJob('shop_alpha');
    const path = `/${held.jobId}/safety-clearance`;
    const before = (await call('GET', `/${held.jobId}`, 'clr-alpha-key')).body.job;

    assert.equal((await call('POST', path, 'clr-alpha-key', { code: CODE, evidence: EVIDENCE })).body.code, 'CLEARANCE_CODE_NOT_SET');
    assert.equal((await call('POST', '/clearance-code', 'clr-alpha-key', { code: CODE, holder: 'Bay 3 supervisor' })).status, 201);
    for (const [body, code] of [
      [{ evidence: EVIDENCE }, 'CLEARANCE_CODE_REJECTED'],
      [{ code: 'wrong-code-1', evidence: EVIDENCE }, 'CLEARANCE_CODE_REJECTED'],
      [{ code: CODE }, 'CLEARANCE_EVIDENCE_REQUIRED'],
      [{ code: CODE, evidence: { correctiveAction: 'Replaced tires' } }, 'CLEARANCE_EVIDENCE_REQUIRED'],
      [{ code: CODE, evidence: { correctiveAction: 'ok', verifiedResult: 'ok' } }, 'CLEARANCE_EVIDENCE_REQUIRED'],
      [{ code: CODE, evidence: { ...EVIDENCE, approvedBy: 'admin' } }, 'CLEARANCE_EVIDENCE_REQUIRED'],
      [{ code: CODE, evidence: 'done' }, 'CLEARANCE_EVIDENCE_REQUIRED']
    ]) {
      const res = await call('POST', path, 'clr-alpha-key', body);
      assert.equal(res.body.code, code, JSON.stringify(body));
      assert.equal(res.body.safetyDisposition, 'DO_NOT_DRIVE');
    }
    assert.equal((await call('POST', path, null, { code: CODE, evidence: EVIDENCE })).status, 401);
    assert.equal((await call('POST', path, 'clr-beta-key', { code: CODE, evidence: EVIDENCE })).status, 404, 'another shop cannot clear');
    const after = (await call('GET', `/${held.jobId}`, 'clr-alpha-key')).body;
    assert.deepEqual(after.job.diagnosis, before.diagnosis);
    assert.equal(after.job.safetyClearances, undefined);
    assert.equal(after.safetyHold.safetyDisposition, 'DO_NOT_DRIVE');

    const plain = await openJob('shop_alpha', '1FTFW1ET1EFA00002');
    assert.equal((await call('POST', `/${plain.jobId}/safety-clearance`, 'clr-alpha-key', { code: CODE, evidence: EVIDENCE })).body.code, 'NO_SAFETY_HOLD');
  });
});

test('clearance: correct code plus evidence appends a record; hold history is unchanged; code never appears', async () => {
  await withApp(async ({ call }) => {
    const logs = [];
    const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    for (const k of Object.keys(saved)) console[k] = (...args) => { logs.push(args.map(String).join(' ')); };
    try {
      const held = await heldJob('shop_alpha');
      const before = (await call('GET', `/${held.jobId}`, 'clr-alpha-key')).body.job;
      const setRes = await call('POST', '/clearance-code', 'clr-alpha-key', { code: CODE, holder: 'Bay 3 supervisor' });
      const cleared = await call('POST', `/${held.jobId}/safety-clearance`, 'clr-alpha-key', { code: CODE, evidence: EVIDENCE });
      assert.equal(cleared.status, 201, cleared.text);
      assert.equal(cleared.body.safetyDisposition, 'CLEARED');
      assert.deepEqual(cleared.body.clearance.evidence, EVIDENCE);
      assert.equal(cleared.body.clearance.vin, VIN);
      assert.equal(cleared.body.clearance.clearedBy.codeHolder, 'Bay 3 supervisor');
      assert.equal(cleared.body.clearance.clearedBy.principalType, 'supabase_user');
      assert.equal(cleared.body.clearance.clearedBy.userId, 'owner-1');
      assert.equal(cleared.body.clearance.attestation.typed, ATTESTATION);
      assert.equal(cleared.body.clearance.hold.driveDisposition, 'DO_NOT_DRIVE');

      const read = await call('GET', `/${held.jobId}`, 'clr-alpha-key');
      assert.deepEqual(read.body.job.diagnosis, before.diagnosis, 'hold and its evidence are never edited');
      assert.equal(read.body.job.safetyClearances.length, 1);
      assert.equal(read.body.safetyHold.safetyDisposition, 'CLEARED');
      assert.equal((await call('POST', `/${held.jobId}/safety-clearance`, 'clr-alpha-key', { code: CODE, evidence: EVIDENCE })).body.code, 'SAFETY_HOLD_ALREADY_CLEARED');
      const status = await call('GET', '/clearance-code/status', 'clr-alpha-key');
      assert.deepEqual(status.body, { success: true, codeSet: true, holder: 'Bay 3 supervisor', locked: false });

      for (const text of [setRes.text, cleared.text, read.text, status.text, ...logs]) assert.ok(!text.includes(CODE), 'clearance code leaked');
      const stored = JSON.stringify(global.__shopClearanceCodes);
      assert.ok(!stored.includes(CODE), 'clearance code stored in plaintext');
      assert.match(global.__shopClearanceCodes.shop_alpha.code_hash, /^[0-9a-f]{128}$/);
    } finally {
      Object.assign(console, saved);
    }
  });
});

test('clearance code: change needs the current code; repeated wrong codes lock clearance, which stays closed', async () => {
  await withApp(async ({ call }) => {
    assert.equal((await call('POST', '/clearance-code', 'clr-alpha-key', { code: 'short', holder: 'Owner' })).body.code, 'CLEARANCE_CODE_INVALID');
    assert.equal((await call('POST', '/clearance-code', 'clr-alpha-key', { code: CODE })).body.code, 'CLEARANCE_HOLDER_REQUIRED');
    assert.equal((await call('POST', '/clearance-code', null, { code: CODE, holder: 'Owner' })).status, 401);
    assert.equal((await call('POST', '/clearance-code', 'clr-alpha-key', { code: CODE, holder: 'Owner' })).status, 201);
    assert.equal((await call('POST', '/clearance-code', 'clr-alpha-key', { code: 'new-code-123', holder: 'Thief' })).body.code, 'CLEARANCE_CODE_REJECTED');
    const changed = await call('POST', '/clearance-code', 'clr-alpha-key', { code: 'new-code-123', currentCode: CODE, holder: 'Owner' });
    assert.equal(changed.status, 200, changed.text);
    assert.equal((await call('GET', '/clearance-code/status', 'clr-beta-key')).body.codeSet, false, 'codes are per shop');

    const held = await heldJob('shop_alpha');
    const { MAX_FAILED_ATTEMPTS } = require('../src/services/hold.clearance');
    let last;
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) last = await call('POST', `/${held.jobId}/safety-clearance`, 'clr-alpha-key', { code: `bad-code-${i}`, evidence: EVIDENCE });
    assert.equal(last.status, 423);
    const locked = await call('POST', `/${held.jobId}/safety-clearance`, 'clr-alpha-key', { code: 'new-code-123', evidence: EVIDENCE });
    assert.equal(locked.body.code, 'CLEARANCE_LOCKED', 'the right code is refused while locked');
    assert.equal((await call('GET', `/${held.jobId}`, 'clr-alpha-key')).body.safetyHold.safetyDisposition, 'DO_NOT_DRIVE');
  });
});

test('VIN-bound holds: a fresh job on a held VIN reads DO NOT DRIVE and cannot release; clearance opens it; other shops see nothing', async () => {
  await withApp(async ({ call }) => {
    const held = await heldJob('shop_alpha');
    const fresh = await openJob('shop_alpha', ' 1ftfw1et1efa00001 ');
    const freshRead = await call('GET', `/${fresh.jobId}`, 'clr-alpha-key');
    assert.equal(freshRead.body.safetyHold.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(freshRead.body.safetyHold.holdSource, 'SAME_VIN');
    assert.deepEqual(freshRead.body.safetyHold.heldJobIds, [held.jobId]);
    assert.equal(await releaseRefusal(fresh, 'shop_alpha'), 'SAFETY_HOLD_ACTIVE_VIN');
    assert.equal(await releaseRefusal(held, 'shop_alpha'), 'SAFETY_HOLD_ACTIVE');

    // Repair outcome steps are release steps too.
    const { recordOutcomeEvent, outcomeRevision } = require('../src/services/job.outcome.events');
    await assert.rejects(recordOutcomeEvent({ jobId: fresh.jobId, eventType: 'REPAIR_COMPLETED' }, 'shop_alpha', outcomeRevision(fresh)), err => err.code === 'SAFETY_HOLD_ACTIVE_VIN');

    // Another shop with the same VIN sees no hold and learns nothing.
    const other = await openJob('shop_beta');
    const otherRead = await call('GET', `/${other.jobId}`, 'clr-beta-key');
    assert.equal(otherRead.body.safetyHold.safetyDisposition, 'NO_RECORDED_HOLD');
    assert.doesNotMatch(otherRead.text, new RegExp(held.jobId));
    assert.equal(await releaseRefusal(other, 'shop_beta'), null);

    await call('POST', '/clearance-code', 'clr-alpha-key', { code: CODE, holder: 'Bay 3 supervisor' });
    assert.equal((await call('POST', `/${held.jobId}/safety-clearance`, 'clr-alpha-key', { code: CODE, evidence: EVIDENCE })).status, 201);
    assert.equal(await releaseRefusal(fresh, 'shop_alpha'), null);
    const { getJob } = require('../src/services/job.lifecycle');
    assert.equal(await releaseRefusal(await getJob(held.jobId, 'shop_alpha'), 'shop_alpha'), null);
    assert.equal((await call('GET', `/${fresh.jobId}`, 'clr-alpha-key')).body.safetyHold.safetyDisposition, 'NO_RECORDED_HOLD');
  });
});

test('VIN required: a hold on a job with no valid VIN cannot be cleared', async () => {
  await withApp(async ({ call }) => {
    await call('POST', '/clearance-code', 'clr-alpha-key', { code: CODE, holder: 'Bay 3 supervisor' });
    // S-01 (PR A): I/O/Q fold to 1/0/0, so '...0000I' is now a VIN; a
    // character no VIN can hold stays invalid.
    for (const vin of ['', 'NOT-A-VIN', '1FTFW1ET1EFA0000#']) {
      const held = await heldJob('shop_alpha', { vin });
      const res = await call('POST', `/${held.jobId}/safety-clearance`, 'clr-alpha-key', { code: CODE, evidence: EVIDENCE });
      assert.equal(res.body.code, 'VIN_REQUIRED', JSON.stringify(vin));
      assert.equal(await releaseRefusal(held, 'shop_alpha'), 'VIN_REQUIRED_FOR_RELEASE');
    }
  });
});

test('fail closed: a failed hold lookup never clears, and reassessment cannot clear', async () => {
  await withApp(async () => {
    const { safetyHoldStatus, assertReleaseAllowed, findVinHolds } = require('../src/services/hold.clearance');
    const fresh = await openJob('shop_alpha');
    const savedJobs = global.__jobs;
    // Simulate an unreadable store for the VIN lookup.
    Object.defineProperty(global, '__jobs', { configurable: true, get() { throw new Error('store down'); } });
    try {
      assert.equal((await safetyHoldStatus(fresh, 'shop_alpha')).safetyDisposition, 'DO_NOT_DRIVE');
      await assert.rejects(findVinHolds(VIN, 'shop_alpha'));
      await assert.rejects(assertReleaseAllowed(fresh, 'shop_alpha'));
    } finally {
      Object.defineProperty(global, '__jobs', { configurable: true, writable: true, value: savedJobs });
    }

    const { lockReassessmentSafety, hasPersistedSafetyHold } = require('../src/services/diagnostic.reassessment');
    const held = await heldJob('shop_alpha', { vin: '1FTFW1ET1EFA00003' });
    const reassessed = lockReassessmentSafety(held, { primaryCause: 'All good', driveDisposition: 'OK_TO_DRIVE', safetyRisk: false });
    assert.equal(hasPersistedSafetyHold(reassessed), true, 'reassessment cannot clear a hold');
  });
});

test('release needs a VIN (owner ruling Dec 23 2026): no VIN or an invalid VIN cannot release even with no hold', async () => {
  await withApp(async () => {
    const { recordOutcomeEvent, outcomeRevision } = require('../src/services/job.outcome.events');
    // S-01 (PR A): I/O/Q fold to 1/0/0 (canonical VIN), so a typed letter O
    // is no longer an invalid VIN; see the canonical cases below.
    for (const vin of ['', '   ', 'NOT-A-VIN', '1FTFW1ET1EFA0000#', '1FTFW1ET1EFA0001']) {
      const job = await openJob('shop_alpha', vin);
      assert.equal(await releaseRefusal(job, 'shop_alpha'), 'VIN_REQUIRED_FOR_RELEASE', JSON.stringify(vin));
      await assert.rejects(recordOutcomeEvent({ jobId: job.jobId, eventType: 'REPAIR_COMPLETED' }, 'shop_alpha', outcomeRevision(job)),
        err => err.code === 'VIN_REQUIRED_FOR_RELEASE', JSON.stringify(vin));
    }
    for (const vin of ['1FTFW1ET1EFA00004', ' 1ftfw1et1efa00005 ', '1FTFW-1ET1E-FA00006', '1FTFW1ET1EFA0000O']) {
      assert.equal(await releaseRefusal(await openJob('shop_alpha', vin), 'shop_alpha'), null, vin);
    }
  });
});

test('Stride I1 over HTTP: a shared shop key alone cannot set, reset or clear; a member cannot manage the code', async () => {
  await withApp(async ({ call }) => {
    const held = await heldJob('shop_alpha');
    for (const path of ['/clearance-code', '/clearance-code/reset']) {
      const res = await call('POST', path, 'clr-alpha-key', { code: CODE, holder: 'Key holder' }, 'none');
      assert.equal(res.status, 403, path);
      assert.equal(res.body.code, 'CLEARANCE_USER_REQUIRED');
      assert.equal((await call('POST', path, 'clr-alpha-key', { code: CODE, holder: 'Tech' }, 'tech-7:member')).body.code, 'CLEARANCE_OWNER_REQUIRED');
    }
    assert.equal((await call('POST', '/clearance-code', 'clr-alpha-key', { code: CODE, holder: 'Owner' })).status, 201);
    const keyOnly = await call('POST', `/${held.jobId}/safety-clearance`, 'clr-alpha-key', { code: CODE, evidence: EVIDENCE }, 'none');
    assert.equal(keyOnly.status, 403);
    assert.equal(keyOnly.body.code, 'CLEARANCE_USER_REQUIRED');
    assert.equal(keyOnly.body.safetyDisposition, 'DO_NOT_DRIVE');
    const noAttest = await call('POST', `/${held.jobId}/safety-clearance`, 'clr-alpha-key', { code: CODE, evidence: EVIDENCE, attestation: 'ok' }, 'tech-7:member');
    assert.equal(noAttest.body.code, 'CLEARANCE_ATTESTATION_REQUIRED');
    const byMember = await call('POST', `/${held.jobId}/safety-clearance`, 'clr-alpha-key', { code: CODE, evidence: EVIDENCE }, 'tech-7:member');
    assert.equal(byMember.status, 201, byMember.text);
    assert.equal(byMember.body.clearance.clearedBy.userId, 'tech-7');
    const reset = await call('POST', '/clearance-code/reset', 'clr-alpha-key', { code: 'Reset-Code-2026', holder: 'Owner' });
    assert.equal(reset.status, 200, reset.text);
    assert.doesNotMatch(reset.text, /Reset-Code-2026/);
  });
});
