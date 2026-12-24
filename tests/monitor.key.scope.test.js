'use strict';

// PR-B monitor-key scope: a monitor credential is least-privilege. It reads
// /health/details and is refused on every shop route: no job access, no write
// authority, no clearance capability. A key configured as both monitor and
// shop/test credential fails closed.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const db = require('../src/db');

const ENV_KEYS = ['NODE_ENV', 'SKSK_SKIP_AUTH', 'SKSK_API_KEYS', 'SKSK_API_KEY', 'SKSK_SHOP_KEY_BINDINGS', 'SKSK_MONITOR_KEYS', 'SKSK_TEST_API_KEYS', 'SKSK_REQUIRE_PERSISTENCE'];

async function withApp(env, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const savedSupabase = db.supabase;
  const savedJobs = global.__jobs;
  db.supabase = null;
  global.__jobs = {};
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test' }, env);
  const { requireApiAccess, requireMonitorAccess } = require('../src/middleware/api.access');
  const app = express();
  app.use(express.json());
  app.get('/health/details', requireMonitorAccess, (req, res) => res.json({ ok: true, principal: req.auth?.type || null }));
  app.use('/api/jobs', requireApiAccess, require('../src/routes/jobs.protected'));
  app.use('/api/diagnose', requireApiAccess, (req, res) => res.json({ success: true }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, key, body) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(key ? { 'X-SKSK-API-Key': key } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    return { status: r.status, text };
  };
  try { await fn({ call }); } finally {
    await new Promise(resolve => server.close(resolve));
    db.supabase = savedSupabase;
    global.__jobs = savedJobs;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

const ENV = {
  SKSK_API_KEYS: 'mon-shop-key',
  SKSK_SHOP_KEY_BINDINGS: JSON.stringify({ 'mon-shop-key': 'shop_alpha' }),
  SKSK_MONITOR_KEYS: 'mon-monitor-key'
};

test('monitor key reads health detail and is refused on every shop route', async () => {
  await withApp(ENV, async ({ call }) => {
    const { createJob } = require('../src/services/job.lifecycle');
    const job = await createJob({ customer: { name: 'Monitor scope canary' }, vin: '1FTFW1ET1EFA00001' }, 'shop_alpha');

    const health = await call('GET', '/health/details', 'mon-monitor-key');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.text).principal, 'monitor');

    for (const [method, path, body] of [
      ['GET', `/api/jobs/${job.jobId}`],
      ['GET', `/api/jobs/estimate-center/${job.jobId}`],
      ['POST', '/api/jobs/estimate-center/job', { customer: { name: 'x' } }],
      ['POST', `/api/jobs/${job.jobId}/tests`, { name: 'x', result: 'y' }],
      ['POST', `/api/jobs/${job.jobId}/safety-clearance`, { code: 'whatever-1', evidence: { correctiveAction: 'abc', verifiedResult: 'abc' } }],
      ['POST', '/api/jobs/clearance-code', { code: 'monitor-set-1', holder: 'Monitor' }],
      ['GET', '/api/jobs/clearance-code/status'],
      ['POST', `/api/jobs/${job.jobId}/final-invoice`, {}],
      ['POST', '/api/diagnose', { symptoms: ['x'] }]
    ]) {
      const res = await call(method, path, 'mon-monitor-key', body);
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.doesNotMatch(res.text, /Monitor scope canary|shop_alpha/);
    }
    assert.equal(Object.keys(global.__jobs).length, 1, 'the monitor key created nothing');
    // The shop key still works where the monitor key is refused.
    assert.equal((await call('GET', `/api/jobs/${job.jobId}`, 'mon-shop-key')).status, 200);
    assert.equal((await call('GET', '/health/details', 'mon-shop-key')).status, 200);
    assert.equal((await call('GET', '/health/details', 'wrong-key')).status, 401);
  });
});

test('a key configured as both monitor and shop credential fails closed', async () => {
  await withApp({ ...ENV, SKSK_MONITOR_KEYS: 'mon-shop-key' }, async ({ call }) => {
    assert.equal((await call('GET', '/health/details', 'mon-shop-key')).status, 503);
  });
});
