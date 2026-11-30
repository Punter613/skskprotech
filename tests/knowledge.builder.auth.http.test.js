'use strict';

// SEC-05: /api/knowledge-builder must require authenticated shop access on the
// real server, reject guest diagnosis keys, and never return database error text.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const express = require('express');

const root = path.resolve(__dirname, '..');
const RAW_DB_ERROR = 'relation "internal_secret_table" does not exist; password=hunter2-sec05';
const SHOP_KEY = 'sec05-shop-key';
const GUEST_KEY = 'sec05-guest-key';

// Boots the real api/server.js. Only the knowledge-builder service's database
// client is replaced, with one whose every query fails with raw DB text.
const bootstrap = `
const Module = require('node:module');
const load = Module._load;
const RAW = ${JSON.stringify(RAW_DB_ERROR)};
function failingQuery() {
  const q = { select() { return q; }, order() { return q; },
    range: async () => ({ data: null, error: { code: '42P01', message: RAW } }) };
  return q;
}
Module._load = function(id, parent, ...rest) {
  if (id === 'dotenv') return { config() {} };
  if (id === '../src/services/db_keepawake') return { startKeepAwakeLoop() {} };
  if (id === '../src/workers/aiWorker') return {};
  if (id === 'bull') return class { process() {} on() {} };
  if (id === '../db' && parent && /common\\.vehicle\\.knowledge\\.builder\\.js$/.test(parent.filename)) {
    return { supabase: { from: () => failingQuery() } };
  }
  return load.call(this, id, parent, ...rest);
};
const http = require('node:http');
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function(port, cb) {
  return listen.call(this, 0, '127.0.0.1', () => {
    console.log('TEST_PORT=' + this.address().port);
    if (cb) cb();
  });
};
require('./api/server.js');
`;

async function withRealServer(run) {
  const env = {
    PATH: process.env.PATH || '', NODE_ENV: 'test', PORT: '0',
    SKSK_REQUIRE_AUTH: 'true', SKSK_API_KEYS: SHOP_KEY,
    SKSK_SHOP_KEY_BINDINGS: JSON.stringify({ [SHOP_KEY]: 'shop_sec05' }),
    SKSK_GUEST_DIAGNOSE_ENABLED: 'true', SKSK_GUEST_DIAGNOSE_KEYS: GUEST_KEY
  };
  const child = spawn(process.execPath, ['-e', bootstrap], { cwd: root, env });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Server startup timeout: ' + output)), 15000);
      function check() {
        const match = output.match(/TEST_PORT=([0-9]+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      }
      child.stdout.on('data', check);
      child.once('error', err => { clearTimeout(timer); reject(err); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Server exited: ' + output)); });
      check();
    });
    await run((route, headers = {}) => fetch('http://127.0.0.1:' + port + route, {
      headers, signal: AbortSignal.timeout(10000)
    }));
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
  return output;
}

const ROUTES = ['/api/knowledge-builder/catalog', '/api/knowledge-builder/coverage?make=Kia&model=Sorento&limit=5'];

test('real server: knowledge-builder rejects anonymous, wrong-key and guest callers', async () => {
  await withRealServer(async get => {
    for (const route of ROUTES) {
      const cases = [
        ['anonymous', {}],
        ['wrong key', { 'X-SKSK-API-Key': 'not-a-key' }],
        ['guest key header', { 'X-SKSK-API-Key': GUEST_KEY }],
        ['guest key bearer', { Authorization: 'Bearer ' + GUEST_KEY }]
      ];
      for (const [label, headers] of cases) {
        const response = await get(route, headers);
        assert.ok([401, 403].includes(response.status), `${label} on ${route} got ${response.status}`);
        const body = await response.json();
        assert.equal(body.success, false);
        assert.equal(body.policy, undefined, `${label} must not see coverage data`);
        assert.equal(body.platforms, undefined, `${label} must not see catalog data`);
      }
    }
    // Guest lane itself is still configured (sanity: the guest key is valid somewhere).
    const guestLane = await get('/api/test/diagnose', { 'X-SKSK-API-Key': GUEST_KEY });
    assert.notEqual(guestLane.status, 401);
  });
});

test('real server: shop key reaches catalog and coverage; DB errors are generic', async () => {
  const output = await withRealServer(async get => {
    const catalog = await get(ROUTES[0], { 'X-SKSK-API-Key': SHOP_KEY });
    assert.equal(catalog.status, 200);
    const catalogBody = await catalog.json();
    assert.equal(catalogBody.success, true);
    assert.ok(Array.isArray(catalogBody.platforms) && catalogBody.platforms.length >= 10);

    const coverage = await get(ROUTES[1], { 'X-SKSK-API-Key': SHOP_KEY });
    assert.equal(coverage.status, 200);
    const text = await coverage.text();
    assert.doesNotMatch(text, /internal_secret_table|hunter2|42P01|does not exist/);
    const body = JSON.parse(text);
    assert.equal(body.success, true);
    for (const name of ['vehicleTsbCorpus', 'verifiedRepairCorpus']) {
      assert.equal(body.scanTelemetry[name].errorCode, 'SCAN_FAILED', name);
      assert.equal(body.scanTelemetry[name].error, 'Corpus scan failed', name);
    }
  });
  // The raw text is kept for operators in the server log.
  assert.match(output, /\[Knowledge Builder\] scan failed/);
});

test('coverage 500 path returns a generic message and category, no raw error text', async () => {
  const service = require('../src/services/common.vehicle.knowledge.builder');
  const original = service.buildCommonVehicleCoverage;
  service.buildCommonVehicleCoverage = async () => { throw Object.assign(new Error(RAW_DB_ERROR), { code: '42P01' }); };
  const routePath = require.resolve('../src/routes/knowledge.builder');
  const oemPath = require.resolve('../src/routes/oem');
  delete require.cache[routePath];
  delete require.cache[oemPath];

  const saved = new Map(['NODE_ENV', 'SKSK_SKIP_AUTH', 'SKSK_API_KEYS', 'SKSK_API_KEY', 'SKSK_SHOP_KEY_BINDINGS', 'SUPABASE_URL', 'SUPABASE_ANON_KEY']
    .map(key => [key, process.env[key]]));
  process.env.NODE_ENV = 'test';
  delete process.env.SKSK_SKIP_AUTH;
  delete process.env.SKSK_API_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  process.env.SKSK_API_KEYS = SHOP_KEY;
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({ [SHOP_KEY]: 'shop_sec05' });
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args.join(' ')); };

  const app = express();
  app.use(require('../src/routes/oem'));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/knowledge-builder/coverage`, {
      headers: { 'X-SKSK-API-Key': SHOP_KEY }
    });
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.doesNotMatch(text, /internal_secret_table|hunter2|42P01/);
    assert.deepEqual(JSON.parse(text), {
      success: false, error: 'Knowledge coverage build failed', code: 'COVERAGE_BUILD_FAILED'
    });
    assert.ok(logged.some(line => line.includes('[Knowledge Builder] coverage failed')));
  } finally {
    console.error = originalError;
    await new Promise(resolve => server.close(resolve));
    service.buildCommonVehicleCoverage = original;
    delete require.cache[routePath];
    delete require.cache[oemPath];
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
