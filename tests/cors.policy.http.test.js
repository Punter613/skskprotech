'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { createCorsMiddleware, createOriginCheck, buildAllowedOrigins } = require('../src/middleware/cors.policy');

const SERVER = fs.readFileSync(path.join(__dirname, '../api/server.js'), 'utf8');

// Same terminal client-error branch as api/server.js (asserted below).
function terminal(err, req, res, next) {
  if (err.statusCode && err.statusCode < 500) {
    return res.status(err.statusCode).json({ success: false, error: 'Request error', requestId: null });
  }
  return res.status(500).json({ success: false, error: 'Internal server error' });
}

async function withApp(run) {
  const app = express();
  app.use(createCorsMiddleware({ CORS_ORIGINS: 'https://shop.example.com' }));
  app.get('/api/ping', (req, res) => res.json({ ok: true }));
  app.use(terminal);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const warn = console.warn;
  console.warn = () => {};
  try { await run(base); } finally { console.warn = warn; await new Promise(r => server.close(r)); }
}

test('B14: a blocked origin answers 403, not 500, and gets no CORS allow header', async () => {
  await withApp(async base => {
    const res = await fetch(`${base}/api/ping`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(await res.json(), { success: false, error: 'Request error', requestId: null });
    const preflight = await fetch(`${base}/api/ping`, { method: 'OPTIONS', headers: {
      Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(preflight.status, 403);
  });
});

test('B14: allowed, configured, preview, and origin-less requests behave as before', async () => {
  await withApp(async base => {
    for (const origin of ['https://skskprotech.pages.dev', 'https://pr-9.skskprotech.pages.dev',
      'https://p613-backend-pr-379.onrender.com', 'https://shop.example.com']) {
      const res = await fetch(`${base}/api/ping`, { headers: { Origin: origin } });
      assert.equal(res.status, 200, origin);
      assert.equal(res.headers.get('access-control-allow-origin'), origin);
    }
    assert.equal((await fetch(`${base}/api/ping`)).status, 200);
  });
  const check = createOriginCheck(buildAllowedOrigins({}));
  for (const origin of ['http://skskprotech.pages.dev', 'https://skskprotech.pages.dev.evil.com',
    'https://p613-backend-pr-x.onrender.com', 'not a url']) assert.equal(check(origin), false, origin);
});

test('B14: api/server.js mounts the shared policy and forwards client errors by statusCode', () => {
  assert.match(SERVER, /require\('\.\.\/src\/middleware\/cors\.policy'\)\.createCorsMiddleware\(\)/);
  assert.doesNotMatch(SERVER, /require\('cors'\)/);
  assert.match(SERVER, /if \(err\.statusCode && err\.statusCode < 500\) \{\s*return res\.status\(err\.statusCode\)/);
});
