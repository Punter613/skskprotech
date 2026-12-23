'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { requireApiAccess, createRateLimiter } = require('../src/middleware/api.access');
const { requireGuestDiagnosisKey, validateTestDiagnosis, createTestDiagnosisQuota } = require('../src/middleware/test.diagnose');

const SAVED = new Map();
const ENV = ['NODE_ENV', 'SKSK_SKIP_AUTH', 'SKSK_GUEST_DIAGNOSE_KEYS', 'SKSK_GUEST_DIAGNOSE_ENABLED',
  'SKSK_API_KEYS', 'SKSK_API_KEY', 'SKSK_SHOP_KEY_BINDINGS', 'SUPABASE_URL', 'SUPABASE_ANON_KEY'];

function configure() {
  for (const key of ENV) SAVED.set(key, process.env[key]);
  process.env.NODE_ENV = 'development';
  delete process.env.SKSK_SKIP_AUTH;
  process.env.SKSK_GUEST_DIAGNOSE_ENABLED = 'true';
  process.env.SKSK_GUEST_DIAGNOSE_KEYS = 'demo-test-secret';
  delete process.env.SKSK_API_KEYS;
  delete process.env.SKSK_API_KEY;
  delete process.env.SKSK_SHOP_KEY_BINDINGS;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
}
function restore() {
  for (const [key, value] of SAVED) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

async function withServer(options, run) {
  configure();
  const app = express();
  app.use(express.json());
  const limiter = createRateLimiter({ max: 10, windowMs: 60_000 });
  app.use('/api/test/diagnose', requireGuestDiagnosisKey, validateTestDiagnosis, limiter,
    createTestDiagnosisQuota({ dailyMax: options.dailyMax || 5, perIpMax: options.perIpMax || 5,
      maxInFlight: options.maxInFlight || 2 }),
    (req, res) => {
      assert.equal(req.shopId, undefined);
      assert.equal(req.auth.type, 'guest_diagnose');
      assert.equal(req.skskTesterMode, true);
      if (options.onIntake) options.onIntake(req, res);
      else res.json({ success: true, vin: req.body.vin, vehicle: req.body.vehicle });
    });
  const safetyLimiter = createRateLimiter({max:30,windowMs:60_000});
  app.use('/api/test/safety-triage', requireGuestDiagnosisKey, safetyLimiter, require('../src/routes/safety.triage'));
  app.use('/api/jobs', requireApiAccess, (req, res) => res.json({ success: true }));
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, key = 'demo-test-secret') => fetch(base + '/api/test/diagnose', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SKSK-API-Key': key },
    body: JSON.stringify(body)
  });
  try { await run({ base, post }); }
  finally { safetyLimiter.close(); limiter.close(); await new Promise(resolve => server.close(resolve)); restore(); }
}

const VALID = { vin: 'KNDJC736385765089', symptoms: ['Engine hesitates under load'], obdCodes: ['P0300'] };

test('tester key reaches only isolated diagnosis and never acquires a shop identity', async () => {
  await withServer({}, async ({ base, post }) => {
    const noKey = await post(VALID, '');
    assert.equal(noKey.status, 401);
    const wrongKey = await post(VALID, 'bad-key');
    assert.equal(wrongKey.status, 401);
    const accepted = await post(VALID);
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).vin, VALID.vin);
    const jobs = await fetch(base + '/api/jobs', { headers: { 'X-SKSK-API-Key': 'demo-test-secret' } });
    assert.notEqual(jobs.status, 200);
  });
});

test('guest lane stays closed if disabled or its secret collides with a shop key', async () => {
  await withServer({}, async ({ post }) => {
    process.env.SKSK_GUEST_DIAGNOSE_ENABLED = 'false';
    assert.equal((await post(VALID)).status, 503);
    process.env.SKSK_GUEST_DIAGNOSE_ENABLED = 'true';
    process.env.SKSK_API_KEYS = 'demo-test-secret';
    assert.equal((await post(VALID)).status, 503);
  });
});

test('tester intake strips shop, private customer, history and verification fields', async () => {
  await withServer({}, async ({ post }) => {
    for (const addition of [
      { customer: { name: 'Real customer' } }, { jobId: 'SHOP-REAL-JOB' },
      { history: ['Completed work'] }, { dtcEvidence: [{ code: 'P0300', verified: true }] }
    ]) {
      assert.equal((await post({ ...VALID, ...addition })).status, 400);
    }
    const manual = await post({ vehicle: { year: 2017, make: 'Kia', model: 'Sorento' }, symptoms: ['Rough idle'] });
    assert.equal(manual.status, 200);
    assert.deepEqual((await manual.json()).vehicle, { year: 2017, make: 'Kia', model: 'Sorento' });
  });
});

test('HK-03 raw intake rejects ambiguous, oversized or malformed safety context and preserves legacy limits', async () => {
  await withServer({}, async ({post}) => {
    const vehicle={year:2017,make:'Kia',model:'Sorento'};
    for (const body of [
      {rawObservations:{symptoms:'normal',badField:'no brakes'}},
      {rawObservations:{symptoms:'x'.repeat(961)}},
      {rawObservations:{mechanicNotices:'x'.repeat(961)}},
      {rawObservations:{symptoms:['no brakes']}},
      {rawObservations:null},
      {rawObservations:{symptoms:'normal'},symptoms:['no brakes']},
      {rawObservations:{symptoms:'normal'},customerStates:[]},
      {rawObservations:{symptoms:'normal'},mechanicNotices:[]},
      {rawObservations:{symptoms:'   '}},
      {symptoms:['a','b','c','d','e']},
      {symptoms:['x'.repeat(241)]}
    ]) assert.equal((await post({vehicle,...body})).status,400,JSON.stringify(body));
    assert.equal((await post({vehicle,rawObservations:{symptoms:'x'.repeat(960)}})).status,200);
  });
});

test('tester quotas cap requests and report retry guidance', async () => {
  await withServer({ dailyMax: 2, perIpMax: 2 }, async ({ base, post }) => {
    assert.equal((await post(VALID)).status, 200);
    assert.equal((await post(VALID)).status, 200);
    const limited = await post(VALID);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  });
});

test('tester concurrency cap holds while earlier requests are in flight', async () => {
  let unlock;
  const release = new Promise(resolve => { unlock = resolve; });
  let started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  await withServer({ maxInFlight: 1, onIntake(req, res) {
    started();
    release.then(() => res.json({ success: true }));
  } }, async ({ post }) => {
    const first = post(VALID);
    await firstStarted;
    const second = await post(VALID);
    assert.equal(second.status, 429);
    unlock();
    assert.equal((await first).status, 200);
    assert.equal((await post(VALID)).status, 200);
  });
}, { concurrency: false });

test('actual backend wiring keeps tester access separate from lifecycle and shop routes', () => {
  const server = fs.readFileSync(path.join(__dirname, '../api/server.js'), 'utf8');
  const route = server.match(/app\.use\('\/api\/test\/diagnose'[\s\S]*?diagnose\);/);
  assert.ok(route);
  assert.match(route[0], /requireGuestDiagnosisKey/);
  assert.match(route[0], /testerDailyQuota/);
  assert.doesNotMatch(route[0], /requireApiAccess|diagnosisLifecycle|estimateLifecycle/);
  const diagnose = fs.readFileSync(path.join(__dirname, '../src/routes/diagnose.js'), 'utf8');
  assert.match(diagnose, /if \(!req\.skskTesterMode\)\s*\{\s*recordGuardCatch/);
  const page = fs.readFileSync(path.join(__dirname, '../public/try.html'), 'utf8');
  assert.match(page, /fetch\('\/api\/test\/diagnose'/);
  assert.doesNotMatch(page, /localStorage\.setItem|sessionStorage\.setItem/);
  const inlineScript = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(inlineScript);
  assert.doesNotThrow(() => new vm.Script(inlineScript));
});

test('preview smoke requires shop authentication for outer and loopback calls', () => {
  const source = fs.readFileSync(path.join(__dirname, '../api/server.js'), 'utf8');
  assert.match(source, /app\.get\('\/health\/preview-evidence', requireApiAccess,/);
  assert.match(source, /app\.get\('\/health\/preview-unverified-diagnosis', requireApiAccess,/);
  assert.match(source, /const shopKey = Object\.keys\(bindings \|\| \{\}\)\.find\(key => configured\.has\(key\)\)/);
  assert.match(source, /return \{ 'Content-Type': 'application\/json', 'X-SKSK-API-Key': shopKey \}/);
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/ci.yaml'), 'utf8');
  assert.match(workflow, /SKSK_PREVIEW_API_KEY: \$\{\{ secrets\.SKSK_PREVIEW_API_KEY \}\}/);
  assert.match(workflow, /curl -H "X-SKSK-API-Key: \$SKSK_PREVIEW_API_KEY"[^\n]*render-evidence-smoke/);
});

// Execute the actual canary ID expression twice against the guarded lifecycle.
test('repeated preview canary invocations create distinct jobs without overwriting', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../api/server.js'), 'utf8');
  const expression = source.match(/const jobId = (`SKSK-PREVIEW-UNVERIFIED-[^`]+`);/)?.[1];
  assert.ok(expression);
  const nextId = () => vm.runInNewContext(expression, { require, process: { env: {} } });
  const first = nextId();
  const second = nextId();
  assert.match(first, /^SKSK-PREVIEW-UNVERIFIED-PR-/);
  assert.notEqual(first, second);
  const { createJob, getJob } = require('../src/services/job.lifecycle');
  await createJob({ jobId: first, customer: { name: 'first canary' } }, 'test-canary');
  await createJob({ jobId: second, customer: { name: 'second canary' } }, 'test-canary');
  assert.equal((await getJob(first, 'test-canary')).customer.name, 'first canary');
  assert.equal((await getJob(second, 'test-canary')).customer.name, 'second canary');
  await assert.rejects(createJob({ jobId: first }, 'test-canary'), { code: 'JOB_REVISION_CONFLICT' });
});

test('normal preview verification fixture is not a reported critical symptom; flashing MIL still holds', () => {
  const source = fs.readFileSync(path.join(__dirname, '../api/server.js'), 'utf8');
  const start = source.indexOf("app.get('/health/preview-unverified-diagnosis'");
  assert.ok(start >= 0);
  const fixture = source.slice(start).match(/customerStates: (\[[^\]]+\])/);
  assert.ok(fixture);
  const { detectCriticalSafety } = require('../src/core/orchestrator/reported.safety');
  assert.equal(detectCriticalSafety(vm.runInNewContext(fixture[1])).triggered, false);
  assert.equal(detectCriticalSafety(['Flashing check-engine light after driving through standing water']).triggered, true);
});

test('B1 guest: a client abort does not free the in-flight slot while the diagnosis is still running', async () => {
  let unlock;
  const release = new Promise(resolve => { unlock = resolve; });
  let started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  let runs = 0;
  await withServer({ maxInFlight: 1, onIntake(req, res) {
    runs++;
    started();
    release.then(() => res.json({ success: true }));
  } }, async ({ base }) => {
    const controller = new AbortController();
    const first = fetch(base + '/api/test/diagnose', { method: 'POST', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'X-SKSK-API-Key': 'demo-test-secret' }, body: JSON.stringify(VALID) }).catch(e => e);
    await firstStarted;
    controller.abort();
    await first;
    await new Promise(resolve => setTimeout(resolve, 50));
    const retry = fetch(base + '/api/test/diagnose', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SKSK-API-Key': 'demo-test-secret' }, body: JSON.stringify(VALID) });
    await new Promise(resolve => setTimeout(resolve, 100));
    const dispatched = runs;
    unlock();
    assert.equal(dispatched, 1, 'no second provider dispatch while the first is still running');
    assert.equal((await retry).status, 429, 'an abandoned request still occupies its provider slot');
    await new Promise(resolve => setTimeout(resolve, 50));
    const after = await fetch(base + '/api/test/diagnose', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SKSK-API-Key': 'demo-test-secret' }, body: JSON.stringify(VALID) });
    assert.equal(after.status, 200, 'the slot is released once the diagnosis handler finishes');
  });
}, { concurrency: false });

test('B1 guest: one running diagnosis per client address prevents a duplicate provider dispatch below the global cap', async () => {
  let unlock;
  const release = new Promise(resolve => { unlock = resolve; });
  let started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  let runs = 0;
  await withServer({ maxInFlight: 2, onIntake(req, res) {
    runs++;
    started();
    release.then(() => res.json({ success: true }));
  } }, async ({ post }) => {
    const first = post(VALID);
    await firstStarted;
    const duplicate = await post(VALID);
    assert.equal(duplicate.status, 429);
    assert.equal((await duplicate.json()).code, 'TESTER_DIAGNOSIS_IN_PROGRESS');
    assert.equal(runs, 1);
    unlock();
    assert.equal((await first).status, 200);
    assert.equal((await post(VALID)).status, 200, 'the address is free again once the first diagnosis ends');
  });
}, { concurrency: false });

test('B1 guest: a handler that never responds releases its slot at the hold bound', async () => {
  const quota = createTestDiagnosisQuota({ maxInFlight: 1, maxHoldMs: 1000, dailyMax: 10, perIpMax: 10 });
  const fakeRes = () => {
    const res = { statusCode: 200, headers: {}, body: null,
      setHeader(k, v) { this.headers[k] = v; }, status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this.end(); }, end() { return this; }, once() {} };
    return res;
  };
  let nexts = 0;
  quota({ ip: '10.0.0.1' }, fakeRes(), () => { nexts++; });
  const blocked = fakeRes();
  quota({ ip: '10.0.0.2' }, blocked, () => { nexts++; });
  assert.equal(blocked.statusCode, 429);
  await new Promise(resolve => setTimeout(resolve, 1100));
  const later = fakeRes();
  quota({ ip: '10.0.0.2' }, later, () => { nexts++; });
  assert.equal(later.statusCode, 200);
  assert.equal(nexts, 2);
});

test('B1 guest page explains a client timeout without inviting a duplicate dispatch', () => {
  const page = fs.readFileSync(path.join(__dirname, '../public/try.html'), 'utf8');
  assert.match(page, /err\?\.name === 'TimeoutError' \? 'Diagnosis took longer than 90 seconds\. It may still be running; a new attempt is refused until it finishes/);
});

test('S2 guest: mechanic TAG measurements reach the diagnosis and TAG holds run', async () => {
  const { evaluateTag } = require('../src/core/orchestrator/tag.overlay');
  let intake;
  await withServer({ onIntake: (req, res) => { intake = req.body; res.json({ success: true }); } }, async ({ post }) => {
    const vehicle = { year: 2017, make: 'Kia', model: 'Sorento',
      componentData: { brakes: { padThicknessMm: 1.5 }, electrical: { batteryVoltageV: 12.6 } } };
    assert.equal((await post({ vehicle, symptoms: ['Squeal when braking'] })).status, 200);
    assert.deepEqual(intake.vehicle.componentData, vehicle.componentData);
    const tag = await evaluateTag(intake.vehicle, 'Squeal when braking');
    assert.equal(tag.status, 'CHECKED');
    assert.ok(tag.overrides.some(o => o.component === 'brakes' && o.metric === 'padThickness'), JSON.stringify(tag.overrides));
    // An empty measurement block is accepted and adds nothing.
    assert.equal((await post({ vehicle: { year: 2017, make: 'Kia', model: 'Sorento', componentData: {} }, symptoms: ['x'] })).status, 200);
    assert.equal(Object.hasOwn(intake.vehicle, 'componentData'), false);
  });
});

test('S2 guest: component measurements outside the mechanic form are rejected', async () => {
  await withServer({}, async ({ post }) => {
    const base = { year: 2017, make: 'Kia', model: 'Sorento' };
    for (const componentData of [
      [], 'brakes', null,
      { engine: { compression: 120 } },
      { brakes: { padThicknessMm: '1.5' } },
      { brakes: { padThicknessMm: -1 } },
      { brakes: { padThicknessMm: 1001 } },
      { brakes: { padThicknessMm: null } },
      { brakes: { notes: 1 } },
      { brakes: [] },
      { steering: { leak: 'true' } },
      { transmission: { slipDetected: 1 } },
      { exhaust: { leakBeforeCatalytic: null } },
      { exhaust: { carbonMonoxidePpm: true } },
      { exhaust: { leak: true } },
      { brakes: { padThicknessMm: true } },
      { __proto__: null, constructor: { prototype: 1 } }
    ]) {
      const res = await post({ vehicle: { ...base, componentData }, symptoms: ['Rough idle'] });
      assert.equal(res.status, 400, JSON.stringify(componentData));
      assert.equal((await res.json()).error, 'Invalid component measurements');
    }
  });
});

test('PR-A guest: yes/no TAG findings and CO ppm reach the diagnosis and hold', async () => {
  const { evaluateTag } = require('../src/core/orchestrator/tag.overlay');
  const { tagDrivingDisposition } = require('../src/core/orchestrator/safety.authority');
  let intake;
  await withServer({ dailyMax: 20, perIpMax: 20, onIntake: (req, res) => { intake = req.body; res.json({ success: true }); } }, async ({ post }) => {
    const base = { year: 2017, make: 'Kia', model: 'Sorento' };
    for (const [componentData, rule] of [
      [{ steering: { leak: true } }, 'steering.leak'],
      [{ transmission: { slipDetected: true } }, 'transmission.slipDetected'],
      [{ exhaust: { leakBeforeCatalytic: true } }, 'exhaust.leakBeforeCatalytic'],
      [{ exhaust: { carbonMonoxidePpm: 150 } }, 'exhaust.carbonMonoxide']
    ]) {
      assert.equal((await post({ vehicle: { ...base, componentData }, symptoms: ['Rough idle'] })).status, 200, rule);
      assert.deepEqual(intake.vehicle.componentData, componentData, rule);
      const tag = await evaluateTag(intake.vehicle, 'Rough idle');
      assert.ok(tag.overrides.some(o => `${o.component}.${o.metric}` === rule && o.severity === 'CRITICAL'), rule);
      assert.equal(tagDrivingDisposition(tag), 'DO_NOT_DRIVE', rule);
    }
    // A finding recorded as absent is accepted and holds nothing.
    const absent = { steering: { leak: false }, transmission: { slipDetected: false }, exhaust: { leakBeforeCatalytic: false, carbonMonoxidePpm: 5 } };
    assert.equal((await post({ vehicle: { ...base, componentData: absent }, symptoms: ['Rough idle'] })).status, 200);
    assert.equal(tagDrivingDisposition(await evaluateTag(intake.vehicle, 'Rough idle')), 'NOT_ASSESSED');
  });
});

test('B22 guest: blank or missing mileage stays unknown, never 0', async () => {
  let intake;
  await withServer({ dailyMax: 20, perIpMax: 20, onIntake: (req, res) => { intake = req.body; res.json({ success: true }); } }, async ({ post }) => {
    const vehicle = { year: 2017, make: 'Kia', model: 'Sorento' };
    for (const extra of [{}, { mileage: null }, { mileage: '' }, { mileage: '   ' }]) {
      assert.equal((await post({ vehicle, symptoms: ['Rough idle'], ...extra })).status, 200, JSON.stringify(extra));
      assert.equal(Object.hasOwn(intake, 'mileage'), false, JSON.stringify(extra));
    }
    for (const [sent, kept] of [[85000, 85000], ['85000', 85000], [' 120500 ', 120500], [0, 0], [2_000_000, 2_000_000]]) {
      assert.equal((await post({ vehicle, symptoms: ['Rough idle'], mileage: sent })).status, 200, JSON.stringify(sent));
      assert.equal(intake.mileage, kept, JSON.stringify(sent));
    }
  });
});

test('B22 guest (Brian ruling Dec 23 2026): commas accepted, tenths rounded down', async () => {
  let intake;
  await withServer({ dailyMax: 20, perIpMax: 20, onIntake: (req, res) => { intake = req.body; res.json({ success: true }); } }, async ({ post }) => {
    const vehicle = { year: 2017, make: 'Kia', model: 'Sorento' };
    for (const [sent, kept] of [['85,000', 85000], ['120 500', 120500], [85000.5, 85000], ['85000.9', 85000], ['1,999,999.9', 1999999]]) {
      assert.equal((await post({ vehicle, symptoms: ['Rough idle'], mileage: sent })).status, 200, JSON.stringify(sent));
      assert.equal(intake.mileage, kept, JSON.stringify(sent));
    }
  });
});

test('B22 guest: coerced, malformed, sub-tenth, or out-of-range mileage is rejected', async () => {
  await withServer({ dailyMax: 30, perIpMax: 30 }, async ({ post }) => {
    const vehicle = { year: 2017, make: 'Kia', model: 'Sorento' };
    for (const mileage of [85000.55, '85000.55', '85000.', -1, '-1', 2_000_001, '2,000,001', true, false, '1e5', '0x10', 'abc', [], {}, '8,5000', '1,20,000']) {
      const res = await post({ vehicle, symptoms: ['Rough idle'], mileage });
      assert.equal(res.status, 400, JSON.stringify(mileage));
      assert.equal((await res.json()).error, 'Invalid mileage');
    }
  });
});
