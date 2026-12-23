'use strict';

// B8 slice: fleet, intelligence and vehicle-decode routes never return internal
// (DB / provider / upstream) error text to clients.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const LEAK = /ECONNREFUSED|10\.0\.0\.7|secret_table|token=abc123/;
const leakyError = () => Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:5432 relation "secret_table" token=abc123'), { code: 'ECONNREFUSED' });

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => { if (previous) require.cache[resolved] = previous; else delete require.cache[resolved]; };
}
async function serve(mount, router, auth, run) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.auth = auth; next(); });
  app.use(mount, router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const quiet = [console.error, console.warn];
  console.error = () => {}; console.warn = () => {};
  try { await run(`http://127.0.0.1:${server.address().port}${mount}`); } finally {
    [console.error, console.warn] = quiet;
    await new Promise(r => server.close(r));
  }
}
const call = (url, method = 'GET', body) => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  .then(async res => ({ status: res.status, body: await res.json() }));

test('B8: fleet roster/add DB failures are generic 500s', async () => {
  const db = require('../src/db');
  const original = db.supabase;
  const fleetPath = require.resolve('../src/routes/fleet');
  db.supabase = { from() { const q = { select: () => q, eq: () => q, upsert: () => q, single: async () => ({ data: null, error: leakyError() }), order: async () => ({ data: null, error: leakyError() }) }; return q; } };
  delete require.cache[fleetPath];
  try {
    await serve('/api/fleet', require(fleetPath), { type: 'shop_key', shopId: 'shop_a' }, async base => {
      for (const res of [await call(`${base}/roster`), await call(`${base}/add`, 'POST', { vin: '1HGCM82633A004352' })]) {
        assert.equal(res.status, 500);
        assert.equal(res.body.error, 'Fleet request failed');
        assert.doesNotMatch(JSON.stringify(res.body), LEAK);
      }
    });
  } finally { db.supabase = original; delete require.cache[fleetPath]; }
});

test('B8: fleet bulk-estimate item failures hide provider text but keep the missing-asset message', async () => {
  const db = require('../src/db');
  const estimator = require('../src/services/estimator');
  const original = [db.supabase, estimator.processSingleEstimate];
  const fleetPath = require.resolve('../src/routes/fleet');
  const known = '1HGCM82633A004352';
  db.supabase = { from() { const f = {}; const q = { select: () => q, eq: (k, v) => { f[k] = v; return q; }, single: async () => ({ data: f.vin === known ? { year_make_model: '2018 Honda Accord', mileage: 1, status: 'Healthy' } : null, error: null }) }; return q; } };
  estimator.processSingleEstimate = async () => { throw leakyError(); };
  delete require.cache[fleetPath];
  try {
    await serve('/api/fleet', require(fleetPath), { type: 'shop_key', shopId: 'shop_a' }, async base => {
      const res = await call(`${base}/bulk-estimate`, 'POST', { vins: [known, '2T1BURHE0JC000001'] });
      assert.equal(res.status, 200);
      assert.doesNotMatch(JSON.stringify(res.body), LEAK);
      assert.equal(res.body.results[0].error, 'Estimate could not be generated for this vehicle.');
      assert.equal(res.body.results[1].error, 'Asset profile missing from fleet log database.');
    });
  } finally { [db.supabase, estimator.processSingleEstimate] = original; delete require.cache[fleetPath]; }
});

test('B8: intelligence feedback reads fail with a generic 500', async () => {
  const restore = stubModule('../src/core/learning', {
    feedbackLoop: { getAIBlindspots: async () => { throw leakyError(); }, getMechanicInsights: async () => { throw leakyError(); }, recordQuickFeedback: async () => { throw leakyError(); } },
    usingSupabase: true
  });
  const routePath = require.resolve('../src/routes/intelligence.routes');
  delete require.cache[routePath];
  try {
    await serve('/api/intelligence', require(routePath), { type: 'shop_key', shopId: 'shop_a' }, async base => {
      for (const res of [
        await call(`${base}/feedback/blindspots`),
        await call(`${base}/feedback/mechanic/m1`),
        await call(`${base}/feedback/quick`, 'POST', { verdict: 'up' })
      ]) {
        assert.equal(res.status, 500);
        assert.equal(res.body.error, 'Intelligence request failed');
        assert.doesNotMatch(JSON.stringify(res.body), LEAK);
      }
    });
  } finally { restore(); delete require.cache[routePath]; }
});

test('B8: VIN decode failure is a 502 without upstream details', async () => {
  const restore = stubModule('../src/services/vehicle.warmup', { resolveVehicleProfile: async () => { throw leakyError(); }, warmVehicleEvidence: () => ({}) });
  const routePath = require.resolve('../src/routes/vehicle');
  delete require.cache[routePath];
  try {
    await serve('/api/vehicle', require(routePath), {}, async base => {
      const res = await call(`${base}/decode`, 'POST', { vin: '1HGCM82633A004352' });
      assert.equal(res.status, 502);
      assert.equal(res.body.error, 'VIN decode failed.');
      assert.equal('details' in res.body, false);
      assert.doesNotMatch(JSON.stringify(res.body), LEAK);
    });
  } finally { restore(); delete require.cache[routePath]; }
});
