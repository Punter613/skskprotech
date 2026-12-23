'use strict';

// S9 follow-up to #377: other job reads must report a storage outage as 503,
// not 404 "not found" or a 409 conflict, while true misses stay 404.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const SRC = path.join(__dirname, '..', 'src') + path.sep;
const dbPath = require.resolve('../src/db');

function fakeSupabase(state) {
  return {
    from() {
      const q = {
        select() { return q; }, eq() { return q; }, gt() { return q; }, order() { return q; }, limit() { return q; },
        async maybeSingle() {
          if (state.fail) return { data: null, error: { message: 'simulated read outage' } };
          return { data: state.row || null, error: null };
        },
        then(resolve) { return resolve(state.failList ? { data: null, error: { message: 'secret list detail' } } : { data: [], error: null }); }
      };
      return q;
    }
  };
}

async function withApp(state, mount, fn) {
  const saved = new Map(Object.entries(require.cache).filter(([k]) => k.startsWith(SRC)));
  for (const key of saved.keys()) delete require.cache[key];
  const realDb = require(dbPath);
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true,
    exports: { ...realDb, supabase: fakeSupabase(state), persistenceRequired: () => true, assertPersistenceConfigured: () => {} } };
  global.__jobs = {};
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.shopId = 'shop-a'; next(); });
  mount(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const warn = console.warn, error = console.error;
  console.warn = () => {}; console.error = () => {};
  try { await fn(base); } finally {
    console.warn = warn; console.error = error;
    await new Promise(r => server.close(r));
    for (const key of Object.keys(require.cache)) if (key.startsWith(SRC)) delete require.cache[key];
    for (const [key, value] of saved) require.cache[key] = value;
    global.__jobs = {};
  }
}

const mounts = {
  workOrders: app => app.use('/api/jobs/:id/work-orders', require('../src/routes/work.order')),
  estimateCenter: app => app.use('/api/jobs/estimate-center', require('../src/routes/customer.estimate.center')),
  estimate: app => {
    const { estimateLifecycle } = require('../src/middleware/job.lifecycle.middleware');
    app.use('/api/estimateHeuristic', estimateLifecycle, require('../src/routes/estimate.authorized'));
  },
  estimateRouteOnly: app => app.use('/api/estimateHeuristic', require('../src/routes/estimate.authorized')),
  jobs: app => app.use('/api/jobs', require('../src/routes/jobs')),
  finalInvoice: app => app.use('/api/jobs', require('../src/routes/final.work.invoice'))
};
const post = (url, body = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const outageCases = [
  ['work order list', 'workOrders', base => fetch(`${base}/api/jobs/job-x/work-orders`)],
  ['work order read', 'workOrders', base => fetch(`${base}/api/jobs/job-x/work-orders/wo-1`)],
  ['work item state', 'workOrders', base => fetch(`${base}/api/jobs/job-x/work-orders/wo-1/items/wi-1/state`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: 'IN_PROGRESS' }) })],
  ['estimate center', 'estimateCenter', base => fetch(`${base}/api/jobs/estimate-center/job-x`)],
  ['estimate lifecycle', 'estimate', base => fetch(`${base}/api/estimateHeuristic`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId: 'job-x' }) })],
  ['estimate authorization', 'estimateRouteOnly', base => fetch(`${base}/api/estimateHeuristic`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId: 'job-x' }) })],
  ['unverified diagnosis', 'jobs', base => post(`${base}/api/jobs/job-x/unverified-diagnosis`)],
  ['repair completed', 'jobs', base => post(`${base}/api/jobs/job-x/repair-completed`, { operationIds: ['op-1'] })],
  ['outcome', 'jobs', base => post(`${base}/api/jobs/job-x/outcome`, { result: 'FIXED' })],
  ['verified estimate handoff', 'estimateCenter', base => post(`${base}/api/jobs/estimate-center/job-x/from-verified-estimate`)],
  ['quick estimate', 'estimateCenter', base => post(`${base}/api/jobs/estimate-center/job-x/quick`, { basis: 'DIAGNOSTIC_TIME' })],
  ['present quick estimate', 'estimateCenter', base => post(`${base}/api/jobs/estimate-center/job-x/quick/est-1/1/present`)],
  ['final invoice read', 'finalInvoice', base => fetch(`${base}/api/jobs/job-x/final-invoice`)]
];

for (const [name, mount, call] of outageCases) {
  test(`S9: ${name} answers 503 on a storage read outage`, async () => {
    await withApp({ fail: true }, mounts[mount], async base => {
      const res = await call(base);
      assert.equal(res.status, 503, name);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.match(body.error, /storage/i);
    });
  });

  test(`S9: ${name} still answers 404 for a job that does not exist`, async () => {
    await withApp({ fail: false, row: null }, mounts[mount], async base => {
      const res = await call(base);
      assert.equal(res.status, 404, name);
    });
  });
}

test('S9: another shop\'s job still reads as 404 on the estimate center', async () => {
  const payload = { jobId: 'job-x', shopId: 'shop-b', status: 'VERIFIED', revision: 1 };
  await withApp({ fail: false, row: { payload } }, mounts.estimateCenter, async base => {
    assert.equal((await fetch(`${base}/api/jobs/estimate-center/job-x`)).status, 404);
  });
});

const verifiedRow = { payload: { jobId: 'job-x', shopId: 'shop-a', status: 'VERIFIED', revision: 1 } };

test('S9: estimate center answers 503 when the return-visit lookup fails, not a partial list', async () => {
  await withApp({ fail: false, row: verifiedRow, failList: true }, mounts.estimateCenter, async base => {
    const res = await fetch(`${base}/api/jobs/estimate-center/job-x`);
    assert.equal(res.status, 503);
    assert.doesNotMatch(JSON.stringify(await res.json()), /secret list detail/);
  });
  await withApp({ fail: false, row: verifiedRow }, mounts.estimateCenter, async base => {
    const res = await fetch(`${base}/api/jobs/estimate-center/job-x`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).returnVisits, []);
  });
});

test('S9: outcome events answer 503 on a job or event read outage and never leak DB detail', async () => {
  for (const state of [{ fail: true }, { fail: false, row: verifiedRow, failList: true }]) {
    await withApp(state, mounts.jobs, async base => {
      const res = await fetch(`${base}/api/jobs/job-x/outcome-events`);
      assert.equal(res.status, 503, JSON.stringify(state));
      const body = await res.json();
      assert.match(body.error, /storage/i);
      assert.doesNotMatch(JSON.stringify(body), /secret list detail|simulated read outage/);
    });
  }
  await withApp({ fail: false, row: verifiedRow }, mounts.jobs, async base => {
    const res = await fetch(`${base}/api/jobs/job-x/outcome-events`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).events, []);
  });
});

test('findReturnVisits keeps its memory-only fallback for non-strict callers', async () => {
  await withApp({ fail: false, failList: true }, () => {}, async () => {
    const { findReturnVisits } = require('../src/services/job.lifecycle');
    assert.deepEqual(await findReturnVisits('job-x', 'shop-a'), []);
    await assert.rejects(findReturnVisits('job-x', 'shop-a', { strict: true }), { code: 'PERSISTENCE_READ_FAILED' });
  });
});

test('S9: recording evidence during a job-store outage is 503, not a 409 conflict', async () => {
  const evidence = { id: 'ev-1', name: 'Road test', result: 'Clunk reproduced on throttle lift', passed: null };
  await withApp({ fail: true }, mounts.jobs, async base => {
    const res = await fetch(`${base}/api/jobs/job-x/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(evidence) });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'PERSISTENCE_READ_FAILED');
  });
  await withApp({ fail: true }, app => app.use('/api/jobs', require('../src/routes/atomic.evidence.reassessment')), async base => {
    for (const path of ['tests/batch', 'unverified-diagnosis']) {
      const res = await fetch(`${base}/api/jobs/job-x/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ evidence: [evidence] }) });
      assert.equal(res.status, 503, path);
      const body = await res.json();
      assert.equal(body.code, 'PERSISTENCE_READ_FAILED', path);
      assert.doesNotMatch(JSON.stringify(body), /simulated read outage/);
    }
  });
});
