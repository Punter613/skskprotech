'use strict';

// SEC-02 / D-13: /api/intelligence/* must read and write only the
// authenticated caller's shop. Two shops (A and B) through the real
// requireApiAccess middleware, with a small in-memory stand-in for the
// Supabase tables the learning code touches.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  };
}

function dropCache(modulePath) {
  try { delete require.cache[require.resolve(modulePath)]; } catch (_) { /* not loaded */ }
}

const LEARNING_MODULES = [
  '../src/core/learning',
  '../src/core/learning/feedback.supabase.adapter',
  '../src/core/learning/guard.catch.recorder',
  '../src/routes/intelligence.routes',
  '../src/middleware/api.access'
];

// Reads `col` or a `col->>key` JSON path off a row, as text like PostgREST.
function readPath(row, path) {
  const m = /^([a-z_]+)->>(.+)$/.exec(path);
  if (!m) return row[path];
  const v = row[m[1]]?.[m[2]];
  return v == null ? undefined : String(v);
}

function makeFakeSupabase() {
  const tables = { guard_catches: [], feedback_examples: [], quick_feedback: [] };
  const queries = [];
  let seq = 0;

  function from(table) {
    assert.ok(tables[table], `unexpected table ${table}`);
    const filters = [];
    let op = 'select';
    let payload = null;
    let limitN = null;
    const q = { table, filters };
    queries.push(q);

    const matches = row => filters.every(f => f(row));
    function run() {
      const rows = tables[table];
      if (op === 'insert') {
        const row = { id: payload.id || `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, verified: null, created_at: new Date(Date.now() + seq).toISOString(), ...payload };
        rows.push(row);
        return [row];
      }
      if (op === 'upsert') {
        const idx = rows.findIndex(r => r.id === payload.id);
        if (idx >= 0) rows[idx] = { ...rows[idx], ...payload }; else rows.push({ ...payload });
        return [payload];
      }
      if (op === 'update') {
        const hit = rows.filter(matches);
        hit.forEach(r => Object.assign(r, payload));
        return hit;
      }
      let out = rows.filter(matches);
      if (limitN != null) out = out.slice(0, limitN);
      return out;
    }

    const builder = {
      select() { return builder; },
      insert(v) { op = 'insert'; payload = v; return builder; },
      upsert(v) { op = 'upsert'; payload = v; return builder; },
      update(v) { op = 'update'; payload = v; return builder; },
      eq(col, val) { filters.push(r => readPath(r, col) === val); q[`eq:${col}`] = val; return builder; },
      is(col, val) { filters.push(r => (r[col] ?? null) === val); return builder; },
      in(col, vals) { filters.push(r => vals.includes(r[col])); return builder; },
      contains(col, obj) { filters.push(r => Object.entries(obj).every(([k, v]) => r[col]?.[k] === v)); q[`contains:${col}`] = obj; return builder; },
      order() { return builder; },
      limit(n) { limitN = n; q.limit = n; return builder; },
      single() { const d = run(); return Promise.resolve(d.length === 1 ? { data: d[0], error: null } : { data: null, error: { message: 'not exactly one row' } }); },
      maybeSingle() { const d = run(); return Promise.resolve({ data: d[0] || null, error: null }); },
      then(resolve, reject) { return Promise.resolve({ data: run(), error: null }).then(resolve, reject); }
    };
    return builder;
  }
  return { client: { from }, tables, queries };
}

const ENV_KEYS = ['NODE_ENV', 'SKSK_SKIP_AUTH', 'SKSK_API_KEYS', 'SKSK_API_KEY', 'SKSK_SHOP_KEY_BINDINGS'];

async function withApp({ auth = true } = {}, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const fake = makeFakeSupabase();
  LEARNING_MODULES.forEach(dropCache);
  const unstubDb = stubModule('../src/db', { supabase: fake.client });
  if (auth) {
    process.env.NODE_ENV = 'production';
    process.env.SKSK_API_KEYS = 'key-a,key-b';
    process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({ 'key-a': 'shop_a', 'key-b': 'shop_b' });
    delete process.env.SKSK_SKIP_AUTH;
  } else {
    // Auth bypass for isolated tests: no principal, so no shop.
    process.env.NODE_ENV = 'test';
    process.env.SKSK_SKIP_AUTH = 'true';
  }
  delete process.env.SKSK_API_KEY;

  const { requireApiAccess } = require('../src/middleware/api.access');
  const router = require('../src/routes/intelligence.routes');
  const recorder = require('../src/core/learning/guard.catch.recorder');
  const learning = require('../src/core/learning');
  const app = express();
  app.use(express.json());
  app.use('/api/intelligence', requireApiAccess, router);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/intelligence`;
  async function call(path, key, method = 'GET', body) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(key ? { 'X-SKSK-API-Key': key } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  }
  try {
    await fn({ call, fake, recorder, learning });
  } finally {
    await new Promise(resolve => server.close(resolve));
    unstubDb();
    LEARNING_MODULES.forEach(dropCache);
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('guard catches: shop A cannot list, verify, or modify shop B catches; writes are stamped server-side', async () => {
  await withApp({}, async ({ call, fake, recorder, learning }) => {
    assert.equal(learning.usingSupabase, true, 'exercise the Supabase adapter path');
    const vinB = '1HGCM82633A00435B';
    const a = await recorder.recordGuardCatch({ route: '/api/diagnose', vehicle: { vin: 'VINA', _skskShopId: 'shop_b' }, removedItems: ['upper control arm'], shopId: 'shop_a' });
    const b = await recorder.recordGuardCatch({ route: '/api/diagnose', vehicle: { vin: vinB }, removedItems: ['tie rod'], shopId: 'shop_b' });
    // Write with no shop is refused (fail closed), nothing stored.
    assert.equal(await recorder.recordGuardCatch({ route: '/api/diagnose', vehicle: { vin: 'NOSHOP' } }), null);
    // Legacy row from before the stamp existed: no shop at all.
    fake.tables.guard_catches.push({ id: '00000000-0000-4000-8000-0000000000ff', route: '/api/diagnose', vehicle: { vin: 'LEGACY' }, removed_items: [], verified: null, created_at: new Date(0).toISOString() });

    assert.equal(fake.tables.guard_catches.length, 3);
    // Stamp is server-side: a client-supplied stamp in the vehicle cannot claim another shop.
    assert.equal(fake.tables.guard_catches.find(r => r.id === a.id).vehicle._skskShopId, 'shop_a');
    assert.equal(fake.tables.guard_catches.find(r => r.id === b.id).vehicle._skskShopId, 'shop_b');
    assert.equal(a.vehicle._skskShopId, undefined, 'internal stamp never returned');

    const listA = await call('/guard-catches', 'key-a');
    assert.equal(listA.status, 200);
    assert.deepEqual(listA.data.catches.map(c => c.id), [a.id]);
    assert.ok(!JSON.stringify(listA.data).includes(vinB), 'shop B VIN must not reach shop A');
    assert.ok(!JSON.stringify(listA.data).includes('LEGACY'), 'legacy unstamped rows are unreachable');
    assert.equal(listA.data.catches[0].vehicle._skskShopId, undefined);

    const listB = await call('/guard-catches?limit=100000', 'key-b');
    assert.deepEqual(listB.data.catches.map(c => c.id), [b.id]);
    assert.ok(fake.queries.filter(q => q.table === 'guard_catches' && q.limit != null).every(q => q.limit <= 200), 'list limit is bounded');

    // A verifying B's catch: 404 (same as missing), and B's row untouched.
    const cross = await call(`/guard-catches/${b.id}/verify`, 'key-a', 'POST', { correct: true, mechanicId: 'mech_a', note: 'tamper' });
    assert.equal(cross.status, 404);
    const missing = await call('/guard-catches/00000000-0000-4000-8000-0000000000aa/verify', 'key-a', 'POST', { correct: true });
    assert.equal(missing.status, 404);
    assert.deepEqual(cross.data, missing.data, 'cross-shop and missing are indistinguishable');
    assert.equal((await call('/guard-catches/not-a-uuid/verify', 'key-a', 'POST', { correct: false })).status, 404);
    assert.equal((await call('/guard-catches/00000000-0000-4000-8000-0000000000ff/verify', 'key-a', 'POST', { correct: true })).status, 404, 'legacy row cannot be verified');
    const rowB = fake.tables.guard_catches.find(r => r.id === b.id);
    assert.equal(rowB.verified, null);
    assert.equal(rowB.verified_note, undefined);
    assert.equal(fake.tables.feedback_examples.length, 0, 'no training example created by a cross-shop verify');

    // A verifying its own catch works and the training example is stamped shop A.
    const own = await call(`/guard-catches/${a.id}/verify`, 'key-a', 'POST', { correct: true, mechanicId: 'mech_a' });
    assert.equal(own.status, 200);
    assert.equal(own.data.guardCatch.verified, true);
    assert.equal(own.data.guardCatch.vehicle._skskShopId, undefined);
    assert.equal(fake.tables.feedback_examples.length, 1);
    const example = fake.tables.feedback_examples[0];
    assert.equal(example.metadata.shopId, 'shop_a');
    assert.equal(example.labels.vehicle._skskShopId, undefined, 'stamp not leaked into training data');
  });
});

test('feedback, blindspots and mechanic stats are scoped to the caller shop; client cannot choose the shop', async () => {
  await withApp({}, async ({ call, fake }) => {
    const missedB = { requestId: 'job_b', mechanicId: 'mech_shared', mechanicAssessment: { diagnosisCorrect: 'wrong' }, shopId: 'shop_a' };
    const fb = await call('/feedback', 'key-b', 'POST', { repairKey: 'job_b', feedback: missedB });
    assert.equal(fb.status, 200);
    const q = await call('/feedback/quick', 'key-b', 'POST', { requestId: 'job_b', verdict: 'down', metadata: { mechanicId: 'mech_shared', shopId: 'shop_a' } });
    assert.equal(q.status, 200);

    // Writes are stamped with the authenticated shop, not the body's shopId.
    assert.equal(fake.tables.feedback_examples.length, 1);
    assert.equal(fake.tables.feedback_examples[0].metadata.shopId, 'shop_b');
    assert.equal(fake.tables.quick_feedback[0].metadata.shopId, 'shop_b');

    // Seed labels.issues so blindspots has something to aggregate (VIN keyed).
    fake.tables.feedback_examples.push(
      { id: 'fb_b2', mechanic_id: 'mech_shared', weight: 5, labels: { issues: ['ai_missed'], diagnosis: 'wrong' }, metadata: { shopId: 'shop_b', vehicle: { vin: 'VINB_SECRET' } } },
      { id: 'fb_a1', mechanic_id: 'mech_shared', weight: 4, labels: { issues: ['ai_hallucinated'], diagnosis: 'correct' }, metadata: { shopId: 'shop_a', vehicle: { vin: 'VINA_OWN' } } },
      { id: 'fb_legacy', mechanic_id: 'mech_shared', weight: 9, labels: { issues: ['ai_missed'], diagnosis: 'wrong' }, metadata: { vehicle: { vin: 'VIN_LEGACY' } } }
    );

    const blindA = await call('/feedback/blindspots', 'key-a');
    assert.equal(blindA.status, 200);
    assert.deepEqual(blindA.data.blindspots.map(b => b.key), ['VINA_OWN']);
    assert.ok(!JSON.stringify(blindA.data).includes('VINB_SECRET'));
    assert.ok(!JSON.stringify(blindA.data).includes('VIN_LEGACY'));
    const blindB = await call('/feedback/blindspots', 'key-b');
    assert.deepEqual(blindB.data.blindspots.map(b => b.key), ['VINB_SECRET']);

    const statsA = await call('/feedback/mechanic/mech_shared', 'key-a');
    assert.equal(statsA.status, 200);
    assert.equal(statsA.data.insights.totalExamples, 1, 'only shop A examples counted');
    assert.equal(statsA.data.insights.correct, 1);
    assert.equal(statsA.data.insights.wrong, 0);
    assert.deepEqual(statsA.data.insights.quick, { up: 0, down: 0 }, 'shop B thumbs not counted for A');
    const statsB = await call('/feedback/mechanic/mech_shared', 'key-b');
    assert.equal(statsB.data.insights.totalExamples, 2);
    assert.deepEqual(statsB.data.insights.quick, { up: 0, down: 1 });
  });
});

test('missing shop on the principal fails closed with 403 on every intelligence route; unknown paths stay 404', async () => {
  await withApp({ auth: false }, async ({ call, fake }) => {
    const routes = [
      ['/feedback', 'POST', { repairKey: 'x', feedback: {} }],
      ['/feedback/quick', 'POST', { verdict: 'up' }],
      ['/feedback/blindspots', 'GET'],
      ['/feedback/mechanic/m1', 'GET'],
      ['/guard-catches', 'GET'],
      ['/guard-catches/00000000-0000-4000-8000-000000000001/verify', 'POST', { correct: true }]
    ];
    for (const [path, method, body] of routes) {
      const res = await call(path, null, method, body);
      assert.equal(res.status, 403, `${method} ${path} without shop`);
    }
    assert.equal(fake.tables.feedback_examples.length + fake.tables.quick_feedback.length + fake.tables.guard_catches.length, 0, 'nothing written');
    assert.equal((await call('/analyze', null, 'POST', {})).status, 404);
  });
  await withApp({}, async ({ call }) => {
    assert.equal((await call('/guard-catches')).status, 401, 'no credential');
  });
});

test('memory adapter aggregates are shop-scoped and fail closed without a shop', async () => {
  const MechanicFeedbackLoop = require('../src/core/learning/mechanic.feedback.loop');
  const FeedbackMemoryAdapter = require('../src/core/learning/feedback.memory.adapter');
  const loop = new MechanicFeedbackLoop(new FeedbackMemoryAdapter());
  const a = await loop.recordRepairOutcome({ requestId: 'r1', mechanicId: 'm', mechanicAssessment: { diagnosisCorrect: 'correct' }, shopId: 'shop_a' });
  await loop.recordRepairOutcome({ requestId: 'r2', mechanicId: 'm', mechanicAssessment: { diagnosisCorrect: 'wrong' }, shopId: 'shop_b' });
  assert.equal(a.metadata.shopId, 'shop_a');
  loop.adapter.examples.forEach(e => { e.labels = { diagnosis: e.mechanicAssessment.diagnosisCorrect, issues: ['ai_missed'] }; e.metadata.component = e.metadata.shopId; });
  assert.equal((await loop.getMechanicInsights('m', 'shop_a')).totalExamples, 1);
  assert.equal((await loop.getMechanicInsights('m', 'shop_b')).wrong, 1);
  assert.deepEqual((await loop.getAIBlindspots('shop_a')).map(b => b.key), ['shop_a']);
  assert.deepEqual(await loop.getAIBlindspots(), []);
  await assert.rejects(() => loop.getMechanicInsights('m'));
});
