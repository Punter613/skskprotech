'use strict';

// Stride H1 (Brian's rulings, Dec 26 2026):
// 1. A new hazard test after a clearance flips the job back to DO NOT DRIVE
//    and release is refused until a fresh clearance (pins existing behavior).
// 2. A no-VIN hold binds within the shop by the shop vehicle identifier
//    (plate or unit number), with a fail-closed year/make/model backstop when
//    the held job has neither VIN nor identifier. VIN binding takes over once
//    known; the identifier is a secondary match. Never across shops.
// Hermetic: in-memory job store, no Supabase client, no providers.

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');

const CODE = 'Bay3-Supervisor-77';
const EVIDENCE = { correctiveAction: 'Replaced both front tires showing cords', verifiedResult: 'New tread 10/32, sidewalls intact' };
const OWNER = { type: 'supabase_user', id: 'user_owner-1', userId: 'owner-1', shopId: 'shop_a', shopRole: 'owner' };
const F150 = { year: 2015, make: 'Ford', model: 'F-150', engine: '5.0L V8' };

async function withStore(fn) {
  const saved = { supabase: db.supabase, jobs: global.__jobs, codes: global.__shopClearanceCodes, env: process.env.NODE_ENV };
  db.supabase = null;
  global.__jobs = {};
  global.__shopClearanceCodes = {};
  process.env.NODE_ENV = 'test';
  try {
    await fn();
  } finally {
    db.supabase = saved.supabase;
    global.__jobs = saved.jobs;
    global.__shopClearanceCodes = saved.codes;
    if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env;
  }
}

const svc = () => ({
  ...require('../src/services/job.lifecycle'),
  ...require('../src/services/hold.clearance'),
  ...require('../src/core/orchestrator/reported.safety')
});

async function job(shop, { vin = '', vehicle = F150, symptoms = ['oil change'] } = {}) {
  return svc().createJob({ customer: { name: 'Synthetic' }, vehicle, vin, symptoms }, shop);
}

async function held(shop, opts = {}) {
  const s = svc();
  const created = await job(shop, { ...opts, symptoms: ['tire cords showing'] });
  const result = s.criticalSafetyResult(s.detectCriticalSafety(['tire cords showing']));
  return s.patchJob(created.jobId, { diagnosis: { result, revision: 1, recordedAt: 'Sat 2026-12-26 6:00 PM EST (UTC-05:00)' } }, shop);
}

async function status(j, shop) {
  return svc().safetyHoldStatus(j, shop);
}

async function release(j, shop) {
  try { await svc().assertReleaseAllowed(j, shop); return null; } catch (err) { return err.code; }
}

test('identifier: parsed, normalized, rejected when malformed, and never sent to learning', () => {
  const { parseVehicleIdentifier, vehicleWithoutIdentifier } = require('../src/services/vehicle.identifier');
  assert.deepEqual(parseVehicleIdentifier(' abc-1234 '), { valid: true, value: 'ABC1234' });
  assert.deepEqual(parseVehicleIdentifier('unit 7.7'), { valid: true, value: 'UNIT77' });
  assert.deepEqual(parseVehicleIdentifier(''), { valid: true, value: '' });
  assert.deepEqual(parseVehicleIdentifier(undefined), { valid: true, value: '' });
  for (const bad of ['A', 'X'.repeat(16), 'AB#12', 12345, {}]) assert.equal(parseVehicleIdentifier(bad).valid, false, String(bad));
  assert.deepEqual(vehicleWithoutIdentifier({ make: 'Ford', identifier: 'ABC1234' }), { make: 'Ford' });

  const { validateDiagnoseInput } = require('../src/middleware/job.lifecycle.middleware');
  assert.match(validateDiagnoseInput({ vehicle: { make: 'Ford', identifier: 'AB#12' }, symptoms: ['noise'] }), /vehicle\.identifier/);
  assert.equal(validateDiagnoseInput({ vehicle: { make: 'Ford', identifier: 'abc 1234' }, symptoms: ['noise'] }), null);

  const jobsSource = require('node:fs').readFileSync(require.resolve('../src/routes/jobs'), 'utf8');
  const projectionSource = require('node:fs').readFileSync(require.resolve('../src/services/outcome.learning.projection'), 'utf8');
  assert.match(jobsSource, /projectActiveOutcome\(req\.params\.id, req\.shopId, event\.fingerprint\)/);
  assert.match(projectionSource, /vehicleWithoutIdentifier\(job\.vehicle\)/, 'learning ingestion strips the identifier');
  assert.doesNotMatch(jobsSource + projectionSource, /vehicle: job\.vehicle,/);
});

test('identifier is redacted from observability payloads', () => {
  const { sanitize } = require('../src/middleware/observability');
  const out = sanitize({ vehicle: { identifier: 'ABC1234', plate: 'ABC1234', unitNumber: 'U77', make: 'Ford' } });
  assert.equal(out.vehicle.identifier, '[redacted]');
  assert.equal(out.vehicle.plate, '[redacted]');
  assert.equal(out.vehicle.unitNumber, '[redacted]');
  assert.equal(out.vehicle.make, 'Ford');
});

test('identifier binding: a no-VIN hold on plate ABC1234 holds every same-shop job with that plate; other shops see nothing', async () => {
  await withStore(async () => {
    const h = await held('shop_a', { vehicle: { ...F150, identifier: 'abc-1234' } });
    assert.equal(h.vehicle.identifier, 'ABC1234');
    // Same plate, different description, and a VIN now known: still bound.
    const same = await job('shop_a', { vin: '1FTFW1EF5FFA00001', vehicle: { year: 2015, make: 'Ford', model: 'F150', identifier: 'ABC 1234' } });
    const s = await status(same, 'shop_a');
    assert.equal(s.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(s.holdSource, 'SAME_VEHICLE_IDENTIFIER');
    assert.deepEqual(s.heldJobIds, [h.jobId]);
    assert.equal(await release(same, 'shop_a'), 'SAFETY_HOLD_ACTIVE_VEHICLE');

    // Different plate on the same model: not bound (the held job has an identifier).
    const other = await job('shop_a', { vin: '1FTFW1EF5FFA00002', vehicle: { ...F150, identifier: 'XYZ9876' } });
    assert.equal((await status(other, 'shop_a')).safetyDisposition, 'NO_RECORDED_HOLD');
    assert.equal(await release(other, 'shop_a'), null);

    // Another shop with the same plate learns nothing.
    const foreign = await job('shop_b', { vin: '1FTFW1EF5FFA00003', vehicle: { ...F150, identifier: 'ABC1234' } });
    const fs = await status(foreign, 'shop_b');
    assert.equal(fs.safetyDisposition, 'NO_RECORDED_HOLD');
    assert.deepEqual(fs.heldJobIds, []);
    assert.equal(await release(foreign, 'shop_b'), null);
  });
});

test('identifier is secondary: two different VINs sharing a plate are different vehicles; VIN binding still wins', async () => {
  await withStore(async () => {
    await held('shop_a', { vin: '1FTFW1EF5FFA00011', vehicle: { ...F150, identifier: 'ABC1234' } });
    const moved = await job('shop_a', { vin: '1FTFW1EF5FFA00012', vehicle: { ...F150, identifier: 'ABC1234' } });
    assert.equal((await status(moved, 'shop_a')).safetyDisposition, 'NO_RECORDED_HOLD');
    const noVin = await job('shop_a', { vehicle: { ...F150, identifier: 'ABC1234' } });
    assert.equal((await status(noVin, 'shop_a')).holdSource, 'SAME_VEHICLE_IDENTIFIER');
    const sameVin = await job('shop_a', { vin: '1FTFW1EF5FFA00011', vehicle: { year: 2015, make: 'Ford', model: 'F-150' } });
    assert.equal((await status(sameVin, 'shop_a')).holdSource, 'SAME_VIN');
  });
});

test('backstop: a held job with no VIN and no identifier binds same-shop jobs by year/make/model, fail closed', async () => {
  await withStore(async () => {
    const h = await held('shop_a', { vehicle: F150 });
    // The gap this closes: a second job for the vehicle gets a VIN and would release.
    const withVin = await job('shop_a', { vin: '1FTFW1EF5FFA00021', vehicle: { year: '2015', make: 'ford', model: 'F150' } });
    const s = await status(withVin, 'shop_a');
    assert.equal(s.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(s.holdSource, 'NO_VIN_HOLD_MATCH');
    assert.deepEqual(s.heldJobIds, [h.jobId]);
    assert.equal(await release(withVin, 'shop_a'), 'SAFETY_HOLD_ACTIVE_VEHICLE');

    // Even with its own plate (the held job has none): over-block, by ruling.
    const plated = await job('shop_a', { vin: '1FTFW1EF5FFA00022', vehicle: { ...F150, identifier: 'NEW1' } });
    assert.equal((await status(plated, 'shop_a')).holdSource, 'NO_VIN_HOLD_MATCH');

    // A different engine, year or model is a different vehicle.
    for (const vehicle of [{ ...F150, engine: '3.5L V6' }, { ...F150, year: 2016 }, { ...F150, model: 'F-250' }]) {
      const j = await job('shop_a', { vin: '1FTFW1EF5FFA00023', vehicle });
      assert.equal((await status(j, 'shop_a')).safetyDisposition, 'NO_RECORDED_HOLD', JSON.stringify(vehicle));
    }
    // Other shops never see it.
    const foreign = await job('shop_b', { vin: '1FTFW1EF5FFA00024', vehicle: F150 });
    assert.equal((await status(foreign, 'shop_b')).safetyDisposition, 'NO_RECORDED_HOLD');
  });
});

test('backstop narrows once the held job carries a VIN or identifier; clearance releases bound jobs', async () => {
  await withStore(async () => {
    const s = svc();
    const h = await held('shop_a', { vehicle: F150 });
    const other = await job('shop_a', { vin: '1FTFW1EF5FFA00031', vehicle: F150 });
    assert.equal((await status(other, 'shop_a')).holdSource, 'NO_VIN_HOLD_MATCH');

    const plated = await s.patchJob(h.jobId, { vehicle: { ...h.vehicle, identifier: 'HELD1' } }, 'shop_a');
    assert.equal(plated.vehicle.identifier, 'HELD1');
    assert.equal((await status(other, 'shop_a')).safetyDisposition, 'NO_RECORDED_HOLD', 'identifier on the held job ends the backstop');

    const vinned = await s.patchJob(h.jobId, { vehicle: { ...plated.vehicle, vin: '1FTFW1EF5FFA00032' } }, 'shop_a');
    await s.setClearanceCode('shop_a', { code: CODE, holder: 'Bay 3 supervisor' }, OWNER);
    const sameVin = await job('shop_a', { vin: '1FTFW1EF5FFA00032', vehicle: F150 });
    assert.equal((await status(sameVin, 'shop_a')).holdSource, 'SAME_VIN');
    await s.clearSafetyHold(vinned.jobId, 'shop_a', { code: CODE, evidence: EVIDENCE, attestation: s.ATTESTATION }, OWNER);
    assert.equal((await status(sameVin, 'shop_a')).safetyDisposition, 'NO_RECORDED_HOLD');
    assert.equal(await release(sameVin, 'shop_a'), null);
  });
});

test('fail closed: an unreadable store reads DO NOT DRIVE and refuses release on the identity lookup too', async () => {
  await withStore(async () => {
    const s = svc();
    const fresh = await job('shop_a', { vin: '1FTFW1EF5FFA00041', vehicle: { ...F150, identifier: 'ABC1234' } });
    const savedJobs = global.__jobs;
    Object.defineProperty(global, '__jobs', { configurable: true, get() { throw new Error('store down'); } });
    try {
      assert.equal((await status(fresh, 'shop_a')).safetyDisposition, 'DO_NOT_DRIVE');
      await assert.rejects(s.findIdentityHolds(fresh, 'shop_a'), err => err.code === 'SAFETY_HOLD_LOOKUP_FAILED');
      await assert.rejects(s.assertReleaseAllowed(fresh, 'shop_a'));
    } finally {
      Object.defineProperty(global, '__jobs', { configurable: true, writable: true, value: savedJobs });
    }
  });
});

test('ruling 1: a hazard test recorded after a clearance flips CLEARED back to DO NOT DRIVE until a fresh clearance', async () => {
  await withStore(async () => {
    const s = svc();
    const { atomicUnverifiedDiagnosis } = require('../src/services/atomic.evidence.reassessment');
    const vin = '1FTFW1EF5FFA00051';
    const h = await held('shop_a', { vin });
    await s.setClearanceCode('shop_a', { code: CODE, holder: 'Bay 3 supervisor' }, OWNER);
    await s.clearSafetyHold(h.jobId, 'shop_a', { code: CODE, evidence: EVIDENCE, attestation: s.ATTESTATION }, OWNER);
    let current = await s.getJob(h.jobId, 'shop_a', { fresh: true });
    assert.equal((await status(current, 'shop_a')).safetyDisposition, 'CLEARED');
    assert.equal(await release(current, 'shop_a'), null);

    const hazard = { id: 'retest-1', name: 'Tire re-inspection', result: 'Left front tire cords showing again after re-mount', passed: null, evidenceRole: 'NEUTRAL', confirmedFault: '' };
    await assert.rejects(
      atomicUnverifiedDiagnosis(h.jobId, [hazard], { reassessDiagnosisFn: async () => { throw new Error('provider must not run under a hold'); } }, 'shop_a'),
      err => err.code === 'SAFETY_HOLD_ACTIVE'
    );
    current = await s.getJob(h.jobId, 'shop_a', { fresh: true });
    assert.equal(current.diagnosis.revision, 2, 'the retest is recorded as a new held revision');
    const st = await status(current, 'shop_a');
    assert.equal(st.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(st.holdSource, 'THIS_JOB');
    assert.equal(await release(current, 'shop_a'), 'SAFETY_HOLD_ACTIVE');
    assert.equal(current.safetyClearances.length, 1, 'the earlier clearance stays in the record');

    const sameVin = await job('shop_a', { vin, vehicle: F150 });
    assert.equal((await status(sameVin, 'shop_a')).holdSource, 'SAME_VIN');

    await s.clearSafetyHold(h.jobId, 'shop_a', { code: CODE, evidence: { correctiveAction: 'Replaced left front tire again', verifiedResult: 'Tread 10/32, no cords visible' }, attestation: s.ATTESTATION }, OWNER);
    current = await s.getJob(h.jobId, 'shop_a', { fresh: true });
    assert.equal(current.safetyClearances.length, 2);
    assert.equal((await status(current, 'shop_a')).safetyDisposition, 'CLEARED');
    assert.equal(await release(current, 'shop_a'), null);
  });
});

test('J1 (Dec 26 2026): the H1 residual phrasing "now shows cords at the shoulder" re-holds after a clearance', async () => {
  await withStore(async () => {
    const s = svc();
    const { atomicUnverifiedDiagnosis } = require('../src/services/atomic.evidence.reassessment');
    const h = await held('shop_a', { vin: '1FTFW1EF5FFA00057' });
    await s.setClearanceCode('shop_a', { code: CODE, holder: 'Bay 3 supervisor' }, OWNER);
    await s.clearSafetyHold(h.jobId, 'shop_a', { code: CODE, evidence: EVIDENCE, attestation: s.ATTESTATION }, OWNER);
    const retest = { id: 'retest-j1', name: 'Tire re-inspection', result: 'now shows cords at the shoulder', passed: null, evidenceRole: 'NEUTRAL', confirmedFault: '' };
    await assert.rejects(
      atomicUnverifiedDiagnosis(h.jobId, [retest], { reassessDiagnosisFn: async () => { throw new Error('provider must not run under a hold'); } }, 'shop_a'),
      err => err.code === 'SAFETY_HOLD_ACTIVE'
    );
    const current = await s.getJob(h.jobId, 'shop_a', { fresh: true });
    assert.equal((await status(current, 'shop_a')).safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(await release(current, 'shop_a'), 'SAFETY_HOLD_ACTIVE');
  });
});

test('ruling Dec 26 2026: benign evidence after a clearance does not re-hold; the stale intake symptom is not re-run as fresh', async () => {
  await withStore(async () => {
    const s = svc();
    const { atomicUnverifiedDiagnosis } = require('../src/services/atomic.evidence.reassessment');
    const vin = '1FTFW1EF5FFA00061';
    const h = await held('shop_a', { vin });
    await s.setClearanceCode('shop_a', { code: CODE, holder: 'Bay 3 supervisor' }, OWNER);
    await s.clearSafetyHold(h.jobId, 'shop_a', { code: CODE, evidence: EVIDENCE, attestation: s.ATTESTATION }, OWNER);

    const benign = { id: 'post-clear-1', name: 'Tire re-inspection', result: 'Tread 10/32 on all four, sidewalls intact', passed: true, evidenceRole: 'NEUTRAL', confirmedFault: '' };
    let providerCalls = 0;
    await atomicUnverifiedDiagnosis(h.jobId, [benign], {
      reassessDiagnosisFn: async job => {
        providerCalls += 1;
        return { ...job.diagnosis.result, primaryCause: 'Tires replaced; no fault found on re-inspection', driveDisposition: 'OK_TO_DRIVE', safetyTriage: null, safetyAuthority: null, safetyWarning: '', diagnosisGenerated: true, diagnosticStatus: 'UNVERIFIED' };
      }
    }, 'shop_a').catch(err => { if (err.code === 'SAFETY_HOLD_ACTIVE') throw err; });
    assert.equal(providerCalls, 1, 'benign evidence is reassessed, not short-circuited into a hold');

    const current = await s.getJob(h.jobId, 'shop_a', { fresh: true });
    const { hasPersistedSafetyHold } = require('../src/services/diagnostic.reassessment');
    assert.equal(hasPersistedSafetyHold(current.diagnosis.result), false, 'no hold from the stale intake symptom');
    const st = await status(current, 'shop_a');
    assert.equal(st.safetyDisposition, 'CLEARED', 'the clearance carries forward');
    assert.equal(await release(current, 'shop_a'), null);
    const sameVin = await job('shop_a', { vin, vehicle: F150 });
    assert.equal((await status(sameVin, 'shop_a')).safetyDisposition, 'NO_RECORDED_HOLD');

    // A second benign result still does not echo the cleared intake symptom.
    const benign2 = { id: 'post-clear-1b', name: 'Lug torque check', result: 'All lugs torqued to 150 ft-lb', passed: true, evidenceRole: 'NEUTRAL', confirmedFault: '' };
    await atomicUnverifiedDiagnosis(h.jobId, [benign2], {
      reassessDiagnosisFn: async job => ({ ...job.diagnosis.result, primaryCause: 'No fault found', driveDisposition: 'OK_TO_DRIVE' })
    }, 'shop_a');
    const second = await s.getJob(h.jobId, 'shop_a', { fresh: true });
    assert.equal(hasPersistedSafetyHold(second.diagnosis.result), false, 'no echo on later reassessments');
    assert.equal((await status(second, 'shop_a')).safetyDisposition, 'CLEARED');

    // A real hazard recorded later still re-holds.
    const hazard = { id: 'post-clear-2', name: 'Tire re-inspection', result: 'Steel belts showing on right front tire at the shoulder', passed: false, evidenceRole: 'NEUTRAL', confirmedFault: '' };
    await assert.rejects(atomicUnverifiedDiagnosis(h.jobId, [hazard], { reassessDiagnosisFn: async () => { throw new Error('provider must not run under a hold'); } }, 'shop_a'),
      err => err.code === 'SAFETY_HOLD_ACTIVE');
    const after = await s.getJob(h.jobId, 'shop_a', { fresh: true });
    assert.equal((await status(after, 'shop_a')).safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(await release(after, 'shop_a'), 'SAFETY_HOLD_ACTIVE');
  });
});

// Stride J2 R2 (owner ruling Brian, Dec 26 2026, Option B): after a clearance,
// the production reassessment path (sanitizeReassessment) must not carry the
// cleared hold's fields forward, and a model do-not-drive signal is an
// advisory, not a hold. Only a real reported hazard re-holds. Before any
// clearance, a model signal still holds (unchanged).
test('J2 R2: production reassessment after a clearance carries the clearance forward; a model do-not-drive is an advisory', async () => {
  await withStore(async () => {
    const s = svc();
    const r = require('../src/services/diagnostic.reassessment');
    const { atomicUnverifiedDiagnosis } = require('../src/services/atomic.evidence.reassessment');
    const h = await held('shop_a', { vin: '1FTFW1EF5FFA00071' });
    await s.setClearanceCode('shop_a', { code: CODE, holder: 'Bay 3 supervisor' }, OWNER);
    await s.clearSafetyHold(h.jobId, 'shop_a', { code: CODE, evidence: EVIDENCE, attestation: s.ATTESTATION }, OWNER);

    const benign = { id: 'j2-benign', name: 'Tire re-inspection', result: 'Tread 10/32 on all four, sidewalls intact', passed: true, evidenceRole: 'NEUTRAL', confirmedFault: '' };
    await atomicUnverifiedDiagnosis(h.jobId, [benign], {
      reassessDiagnosisFn: async job => r.sanitizeReassessment(job, job.diagnosis.result, { primaryCause: 'Tires replaced; no fault found on re-inspection', safetyRisk: true, driveDisposition: 'DO_NOT_DRIVE', urgency: 'immediate' })
    }, 'shop_a');
    let current = await s.getJob(h.jobId, 'shop_a', { fresh: true });
    const result = current.diagnosis.result;
    assert.equal(r.hasPersistedSafetyHold(result), false, 'no hold from copied prior fields or the model signal');
    assert.equal(result.driveDisposition, 'NOT_ASSESSED');
    assert.equal(result.safetyAuthority, undefined);
    assert.equal(result.safetyTriage, undefined);
    assert.equal(result.safetyAdvisory?.source, 'MODEL_SIGNAL_AFTER_CLEARANCE');
    assert.match(result.safetyAdvisory.message, /inspect before release/i);
    assert.equal((await status(current, 'shop_a')).safetyDisposition, 'CLEARED');
    assert.equal(await release(current, 'shop_a'), null);

    // A real reported hazard after the clearance still re-holds.
    const hazard = { id: 'j2-hazard', name: 'Tire re-inspection', result: 'right front tire now shows cords', passed: false, evidenceRole: 'NEUTRAL', confirmedFault: '' };
    await assert.rejects(atomicUnverifiedDiagnosis(h.jobId, [hazard], { reassessDiagnosisFn: async () => { throw new Error('provider must not run under a hold'); } }, 'shop_a'),
      err => err.code === 'SAFETY_HOLD_ACTIVE');
    current = await s.getJob(h.jobId, 'shop_a', { fresh: true });
    assert.equal((await status(current, 'shop_a')).safetyDisposition, 'DO_NOT_DRIVE');
  });
});

test('J2 R2: without a clearance, a held result is still carried by production reassessment (unchanged)', async () => {
  await withStore(async () => {
    const r = require('../src/services/diagnostic.reassessment');
    const h = await held('shop_a', { vin: '1FTFW1EF5FFA00072' });
    const out = r.sanitizeReassessment(h, h.diagnosis.result, { primaryCause: 'Sidewall damage', safetyRisk: true });
    assert.equal(r.hasPersistedSafetyHold(out), true);
    assert.equal(out.driveDisposition, 'DO_NOT_DRIVE');
  });
});

test('J2: evidence in the same millisecond as a clearance counts as new (fail closed), and new evidence is saved after it', async () => {
  const r = require('../src/services/diagnostic.reassessment');
  const s = svc();
  const at = '2026-12-27T04:00:00.000Z';
  const result = s.criticalSafetyResult(s.detectCriticalSafety(['tire cords showing']));
  const job = {
    intake: { symptoms: ['tire cords showing'] },
    diagnosis: { result, revision: 1, recordedAt: '2026-12-27T03:00:00.000Z' },
    safetyClearances: [{ hold: { diagnosisRevision: 1, recordedAt: '2026-12-27T03:00:00.000Z' }, clearedAt: at }],
    tests: [{ id: 'same-ms', result: 'left front tire shows cords again', recordedAt: at }]
  };
  assert.equal(r.hasPersistedSafetyHold(r.lockReassessmentSafety(job, { primaryCause: 'x' })), true);
  await withStore(async () => {
    const h = await held('shop_a', { vin: '1FTFW1EF5FFA00073' });
    await s.setClearanceCode('shop_a', { code: CODE, holder: 'Bay 3 supervisor' }, OWNER);
    await s.clearSafetyHold(h.jobId, 'shop_a', { code: CODE, evidence: EVIDENCE, attestation: s.ATTESTATION }, OWNER);
    const { persistRecordedEvidence } = require('../src/services/job.lifecycle');
    const saved = await persistRecordedEvidence(h.jobId, [{ id: 'after-clear', name: 'Retest', result: 'ok', passed: true, evidenceRole: 'NEUTRAL' }], 'shop_a');
    const clearedMs = Date.parse(saved.job.safetyClearances[0].clearedAt);
    assert.ok(Date.parse(saved.job.tests.at(-1).recordedAt) > clearedMs);
  });
});

test('without a clearance, intake symptoms still hold on every reassessment (unchanged)', () => {
  const { lockReassessmentSafety, hasPersistedSafetyHold } = require('../src/services/diagnostic.reassessment');
  const job = {
    intake: { customerStates: ['tire cords showing'] },
    tests: [{ id: 't1', result: 'Tread 10/32, sidewalls intact', recordedAt: '2026-12-27T03:00:00.000Z' }],
    diagnosis: { revision: 1, recordedAt: 'x', result: { driveDisposition: 'OK_TO_DRIVE' } }
  };
  assert.equal(hasPersistedSafetyHold(lockReassessmentSafety(job, { driveDisposition: 'OK_TO_DRIVE' })), true);
});
