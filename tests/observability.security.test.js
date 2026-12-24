'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitize, requestId } = require('../src/middleware/observability');

test('observability redacts credentials and customer identifiers recursively', () => {
  const value = sanitize({
    authorization: 'Bearer secret',
    apiKey: 'secret',
    nested: { vin: '1HGBH41JXMN109186', phone: '555-0100', email: 'shop@example.com' },
    safe: 'ok'
  });
  assert.equal(value.authorization, '[redacted]');
  assert.equal(value.apiKey, '[redacted]');
  assert.equal(value.nested.vin, '[redacted]');
  assert.equal(value.nested.phone, '[redacted]');
  assert.equal(value.nested.email, '[redacted]');
  assert.equal(value.safe, 'ok');
});

test('request ids accept safe caller correlation ids and reject unsafe values', () => {
  assert.equal(requestId('shop-request-123'), 'shop-request-123');
  assert.match(requestId('bad id with spaces'), /^req_[0-9a-f-]{36}$/i);
});

test('server wires request telemetry before routes and structured error telemetry at terminus', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../api/server'), 'utf8');
  const telemetry = source.indexOf('app.use(requestTelemetry)');
  const diagnose = source.indexOf("app.use('/api/diagnose'");
  assert.ok(telemetry >= 0 && telemetry < diagnose);
  assert.match(source, /errorTelemetry\(err, req, res, next\)/);
});

test('global client error handler redacts internal messages outside development', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../api/server'), 'utf8');
  const handler = source.match(/app\.use\(\(err, req, res, next\) => \{([\s\S]*?)return errorTelemetry\(err, req, res, next\);/);
  assert.ok(handler, 'global error handler must be present');
  assert.match(handler[1], /error:\s*process\.env\.NODE_ENV\s*===\s*'development'\s*\?\s*\(err\.message\s*\|\|\s*'Request error'\)\s*:\s*'Request error'/);
  assert.doesNotMatch(handler[1], /:\s*err\.message\s*[,}]/, 'production must not expose err.message');
});

test('sensitive keys are anchored without losing diagnostic fields', () => {
  const value = sanitize({ drivingNotes: 'normal', province: 'Ohio', tokenCount: 42,
    customerEmail: 'private', access_token: 'private', vehicleVIN: 'private',
    'X-API-Key': 'private', refreshToken: 'private', clientSecret: 'private' });
  assert.deepEqual(value, { drivingNotes: 'normal', province: 'Ohio', tokenCount: 42,
    customerEmail: '[redacted]', access_token: '[redacted]', vehicleVIN: '[redacted]',
    'X-API-Key': '[redacted]', refreshToken: '[redacted]', clientSecret: '[redacted]' });
});

test('free text scrubs credentials and identifiers before truncation', () => {
  const value = sanitize({ error: { message: 'Bearer synthetic-credential; email shop@example.com; VIN 1HGBH41JXMN109186; phone (330) 555-0123; api_key=synthetic-key' },
    nested: ['password=synthetic-password', 'https://example.com/?token=synthetic-token'],
    long: 'x'.repeat(480) + ' Bearer synthetic-long-credential' });
  const serialized = JSON.stringify(value);
  for (const secret of ['synthetic-credential', 'shop@example.com', '1HGBH41JXMN109186', '555-0123', 'synthetic-key', 'synthetic-password', 'synthetic-token', 'synthetic-long']) {
    assert.ok(!serialized.includes(secret), 'leaked ' + secret);
  }
  assert.match(value.error.message, /\[redacted\]/);
});

test('health HTTP boundary exposes only liveness and protects operational detail', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const express = require('express');
  const { requireApiAccess, requireMonitorAccess, requireTestAccess } = require('../src/middleware/api.access');
  const app = express();
  const env = { NODE_ENV: 'production', SKSK_API_KEYS: 'synthetic-shop-key', SKSK_MONITOR_KEYS: 'synthetic-monitor-key',
    SKSK_SHOP_KEY_BINDINGS: '{"synthetic-shop-key":"shop_test"}',
    SKSK_TEST_API_KEYS: 'synthetic-test-key', SKSK_ALLOW_TEST_KEYS: 'true',
    IS_PULL_REQUEST: 'true', RENDER_GIT_COMMIT: 'synthetic-head' };
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  let probes = 0, fail = false;
  const source = fs.readFileSync(require('node:path').join(__dirname, '../api/server.js'), 'utf8');
  const start = source.indexOf("app.get('/health/auth-test'");
  const end = source.indexOf('// Render PR previews', start);
  let server;
  try {
    vm.runInNewContext(source.slice(start, end), { app, requireApiAccess, requireMonitorAccess, requireTestAccess,
      process: { env }, evidenceRetrievalProfile: () => ({ budget: 123 }),
      require: () => ({ persistenceRequired: () => true, probeDatabase: async () => {
        probes++; if (fail) throw new Error('synthetic failure');
        return { ok: true, configured: true, latencyMs: 5 };
      } }) });
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const get = (path, key) => fetch(base + path, { headers: key ? {'X-SKSK-API-Key': key} : {} });
    const live = await get('/health');
    assert.equal(live.status, 200);
    assert.deepEqual(await live.json(), { ok: true });
    for (const key of [undefined, 'wrong-key', 'synthetic-test-key']) {
      const denied = await get('/health/details', key);
      assert.equal(denied.status, 401);
      assert.equal((await denied.json()).database, undefined);
    }
    assert.equal(probes, 0);
    const allowed = await get('/health/details', 'synthetic-shop-key');
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('cache-control'), 'no-store');
    const detail = await allowed.json();
    assert.equal(detail.database.ok, true);
    assert.equal(detail.preview.commit, 'synthetic-head');
    assert.equal(probes, 1);
    // PR-B: the narrow monitor credential reads health detail too.
    const monitored = await get('/health/details', 'synthetic-monitor-key');
    assert.equal(monitored.status, 200);
    assert.equal((await monitored.json()).database.ok, true);
    assert.equal(probes, 2);
    fail = true;
    assert.equal((await (await get('/health/details', 'synthetic-shop-key')).json()).ok, false);
    assert.deepEqual(await (await get('/health')).json(), { ok: true });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    for (const [k,v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
