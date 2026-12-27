'use strict';

// S-01 / T-01 / S2-01: a DO NOT DRIVE hold binds by canonical VIN, however the
// VIN was typed, on the memory path and on the Supabase path (which reads the
// generated column service_jobs.vehicle_vin_canon from migration 018). A
// missing column fails closed. Owner ruling A1: a check-digit MISMATCH is a
// warning only and never blocks release.
// Hermetic: in-memory store, or a PostgREST-shaped stand-in; no network.

const test = require('node:test');
const assert = require('node:assert/strict');

const V = '1HGCM82633A004352';
const VARIANTS = {
  dashed: '1HGCM-82633-A004352',
  spaced: '1HGCM 82633 A004352',
  lowercase: '1hgcm82633a004352',
  nbsp: '1HGCM\u00A082633A004352',
  zeroWidth: '1HGCM\u200B82633A\u200D004352\uFEFF',
  fullWidth: '１ＨＧＣＭ８２６３３Ａ００４３５２',
  letterIOQ: 'IHGCM82633AOQ4352'
};
const HELD = { result: { driveDisposition: 'DO_NOT_DRIVE', safetyTriage: 'DETERMINISTIC' }, revision: 1, recordedAt: 'Sun 2026-12-27 4:00 AM EST (UTC-05:00)' };

const SERVICES = ['../src/services/job.lifecycle', '../src/services/hold.clearance'];
function dropCache(modulePath) {
  try { delete require.cache[require.resolve(modulePath)]; } catch (_) { /* not loaded */ }
}

// Mirrors the migration 018 expression: upper, strip non [A-Z0-9], I/O/Q ->
// 1/0/0, null unless 17 valid characters. Kept separate from canonicalVin on
// purpose so the stand-in behaves like the database, not like Node.
function sqlVinCanon(vehicleVin) {
  const v = String(vehicleVin ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/I/g, '1').replace(/[OQ]/g, '0');
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(v) ? v : null;
}

// A small PostgREST stand-in for service_jobs: insert/update/select with eq,
// is, gt, order, limit and maybeSingle. vehicle_vin_canon is computed on every
// write like a stored generated column; missingColumn simulates the API
// deployed before the migration.
function makeServiceJobs({ missingColumn = false } = {}) {
  const rows = new Map();
  const read = (row, col) => {
    if (col === 'payload->>shopId') return row.payload?.shopId;
    if (col === 'payload->vehicle->>identifier') return row.payload?.vehicle?.identifier;
    if (col === 'payload->>revision') return row.payload?.revision === undefined ? undefined : String(row.payload.revision);
    if (col === 'payload->revision') return row.payload?.revision ?? null;
    return row[col];
  };
  const store = row => {
    const stored = { ...JSON.parse(JSON.stringify(row)) };
    if (!missingColumn) stored.vehicle_vin_canon = sqlVinCanon(stored.vehicle_vin);
    rows.set(stored.job_id, stored);
  };
  function query(mode, patch) {
    const filters = [];
    let error = null;
    let limitN = Infinity;
    const result = () => {
      if (error) return { data: null, error };
      const hit = [...rows.values()].filter(r => filters.every(f => f(r))).sort((a, b) => (a.job_id < b.job_id ? -1 : 1)).slice(0, limitN);
      if (mode === 'update') { hit.forEach(r => store({ ...r, ...patch })); return { data: hit.map(r => ({ job_id: r.job_id })), error: null }; }
      return { data: hit.map(r => ({ job_id: r.job_id, payload: r.payload })), error: null };
    };
    const q = {
      select() { return q; },
      eq(col, v) {
        if (col === 'vehicle_vin_canon' && missingColumn) error = { code: '42703', message: 'column service_jobs.vehicle_vin_canon does not exist' };
        filters.push(r => read(r, col) !== undefined && read(r, col) !== null && String(read(r, col)) === String(v));
        return q;
      },
      is(col, v) { filters.push(r => (read(r, col) ?? null) === v); return q; },
      gt(col, v) { filters.push(r => read(r, col) > v); return q; },
      ilike() { throw new Error('VIN hold lookup must not use ilike on the raw column'); },
      order() { return q; },
      limit(n) { limitN = n; return Promise.resolve(result()); },
      maybeSingle() { const r = result(); return Promise.resolve({ data: r.data?.[0] || null, error: r.error }); },
      then(resolve, reject) { return Promise.resolve(result()).then(resolve, reject); }
    };
    return q;
  }
  const client = {
    from(table) {
      if (table !== 'service_jobs') throw new Error('unexpected table ' + table);
      return {
        insert(row) { store(row); return Promise.resolve({ error: null }); },
        update(patch) { return query('update', patch); },
        select() { return query('select'); }
      };
    }
  };
  return { client, rows, seed: store };
}

async function withBackend(kind, fn, options = {}) {
  const db = require('../src/db');
  const saved = { supabase: db.supabase, jobs: global.__jobs, env: process.env.NODE_ENV };
  const fake = kind === 'supabase' ? makeServiceJobs(options) : null;
  db.supabase = fake ? fake.client : null;
  global.__jobs = {};
  process.env.NODE_ENV = 'test';
  SERVICES.forEach(dropCache);
  try {
    const svc = { ...require('../src/services/job.lifecycle'), ...require('../src/services/hold.clearance') };
    await fn(svc, fake);
  } finally {
    db.supabase = saved.supabase;
    global.__jobs = saved.jobs;
    if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env;
    SERVICES.forEach(dropCache);
  }
}

async function heldJob(svc, shop, vin) {
  const created = await svc.createJob({ customer: { name: 'Synthetic' }, vin, symptoms: ['brake pedal to floor'] }, shop);
  return svc.patchJob(created.jobId, { diagnosis: HELD }, shop);
}

async function releaseCode(svc, job, shop) {
  try { await svc.assertReleaseAllowed(job, shop); return null; } catch (err) { return err.code; }
}

for (const kind of ['memory', 'supabase']) {
  test(`${kind}: every typed variant of one VIN binds to the held job; release on the second job is refused SAFETY_HOLD_ACTIVE_VIN`, async () => {
    for (const [label, typed] of Object.entries(VARIANTS)) {
      await withBackend(kind, async (svc, fake) => {
        const held = await heldJob(svc, 'shop_a', typed);
        assert.equal(held.vehicle.vin, V, label);
        if (fake) assert.equal(fake.rows.get(held.jobId).vehicle_vin_canon, V, label);
        const second = await svc.createJob({ customer: { name: 'Synthetic' }, vin: V, symptoms: ['oil change'] }, 'shop_a');
        const fresh = await svc.getJob(second.jobId, 'shop_a', { fresh: true });
        const status = await svc.safetyHoldStatus(fresh, 'shop_a');
        assert.equal(status.safetyDisposition, 'DO_NOT_DRIVE', label);
        assert.equal(status.holdSource, 'SAME_VIN', label);
        assert.deepEqual(status.heldJobIds, [held.jobId], label);
        assert.equal(await releaseCode(svc, fresh, 'shop_a'), 'SAFETY_HOLD_ACTIVE_VIN', label);

        // And the reverse: the second job typed oddly, the held job clean.
        const third = await svc.createJob({ customer: { name: 'Synthetic' }, vin: typed, symptoms: ['oil change'] }, 'shop_a');
        assert.equal(await releaseCode(svc, await svc.getJob(third.jobId, 'shop_a', { fresh: true }), 'shop_a'), 'SAFETY_HOLD_ACTIVE_VIN', label + ' (reverse)');
      });
    }
  });

  test(`${kind}: different VINs do not bind, other shops never bind, and a check-digit MISMATCH is a warning only`, async () => {
    await withBackend(kind, async svc => {
      await heldJob(svc, 'shop_a', '1HGCM-82633-A004352');
      // One character different (also a check-digit MISMATCH): a different vehicle.
      const typo = await svc.createJob({ customer: { name: 'Synthetic' }, vin: '1HGCM82633A004353', symptoms: ['oil change'] }, 'shop_a');
      assert.equal(typo.vehicle.vinCheckDigit, 'MISMATCH');
      assert.match(typo.vehicle.vinWarning, /warning only/);
      const fresh = await svc.getJob(typo.jobId, 'shop_a', { fresh: true });
      assert.equal((await svc.safetyHoldStatus(fresh, 'shop_a')).safetyDisposition, 'NO_RECORDED_HOLD');
      assert.equal(await releaseCode(svc, fresh, 'shop_a'), null, 'MISMATCH never blocks a release when no hold applies');

      const foreign = await svc.createJob({ customer: { name: 'Synthetic' }, vin: V, symptoms: ['oil change'] }, 'shop_b');
      assert.equal(await releaseCode(svc, await svc.getJob(foreign.jobId, 'shop_b', { fresh: true }), 'shop_b'), null);
    });
  });
}

test('supabase: legacy rows written raw before this release bind through the generated column', async () => {
  await withBackend('supabase', async (svc, fake) => {
    for (const [jobId, raw] of [['legacy-dash', '1HGCM-82633-A004352'], ['legacy-space', '1hgcm 82633 a004352']]) {
      fake.seed({ job_id: jobId, vehicle_vin: raw, payload: { jobId, shopId: 'shop_a', revision: 1, vehicle: { vin: raw }, diagnosis: HELD } });
      assert.equal(fake.rows.get(jobId).vehicle_vin_canon, V);
    }
    const second = await svc.createJob({ customer: { name: 'Synthetic' }, vin: V, symptoms: ['oil change'] }, 'shop_a');
    const status = await svc.safetyHoldStatus(await svc.getJob(second.jobId, 'shop_a', { fresh: true }), 'shop_a');
    assert.equal(status.holdSource, 'SAME_VIN');
    assert.deepEqual(status.heldJobIds.sort(), ['legacy-dash', 'legacy-space']);
    // Known SQL gap (documented in migration 018): no immutable NFKC, so a
    // legacy full-width row has no canonical value. Node stores canonical VINs
    // from this release on, so only legacy rows are affected.
    fake.seed({ job_id: 'legacy-fullwidth', vehicle_vin: VARIANTS.fullWidth, payload: { jobId: 'legacy-fullwidth', shopId: 'shop_a', revision: 1, vehicle: { vin: VARIANTS.fullWidth }, diagnosis: HELD } });
    assert.equal(fake.rows.get('legacy-fullwidth').vehicle_vin_canon, null);
  });
});

test('supabase: API deployed before migration 018 (column missing) fails closed: DO NOT DRIVE, release refused 503', async () => {
  await withBackend('supabase', async svc => {
    const job = await svc.createJob({ customer: { name: 'Synthetic' }, vin: V, symptoms: ['oil change'] }, 'shop_a');
    const fresh = await svc.getJob(job.jobId, 'shop_a', { fresh: true });
    const status = await svc.safetyHoldStatus(fresh, 'shop_a');
    assert.equal(status.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(status.holdSource, 'LOOKUP_FAILED');
    await assert.rejects(svc.findVinHolds(V, 'shop_a'), err => err.code === 'SAFETY_HOLD_LOOKUP_FAILED' && err.statusCode === 503);
    await assert.rejects(svc.assertReleaseAllowed(fresh, 'shop_a'), err => err.code === 'SAFETY_HOLD_LOOKUP_FAILED' && err.statusCode === 503);
  }, { missingColumn: true });
});
