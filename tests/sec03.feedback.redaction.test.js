'use strict';

// SEC-03 / Stride G1:
// 1. New-format Supabase keys (sb_secret_, sb_publishable_) are redacted in
//    log text, error messages and observability payloads.
// 2. Where persistence is required, the feedback lane fails closed (503,
//    FEEDBACK_STORE_UNAVAILABLE) instead of falling back to memory; the
//    module still loads (server start unaffected) and core lanes do not
//    depend on it.
// Synthetic key shapes are built at runtime so no credential-shaped literal
// is committed (see tests/repo.secret-scan.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const ROOT = path.resolve(__dirname, '..');
const FAKE_SECRET = 'sb_' + 'secret_' + 'Zx9_' + 'A'.repeat(28);
const FAKE_PUBLISHABLE = 'sb_' + 'publishable_' + 'Pq7-' + 'B'.repeat(28);

test('log text scrubs sb_secret_ and sb_publishable_ keys', () => {
  const { scrubLogText } = require('../src/middleware/observability');
  const out = scrubLogText(`connect failed key=${FAKE_SECRET} pub ${FAKE_PUBLISHABLE} end`);
  assert.ok(!out.includes(FAKE_SECRET));
  assert.ok(!out.includes(FAKE_PUBLISHABLE));
  assert.ok(!out.includes('sb_secret_'));
  assert.ok(!out.includes('sb_publishable_'));
});

test('observability payloads and error messages redact new-format keys', () => {
  const { sanitize, errorTelemetry } = require('../src/middleware/observability');
  const payload = sanitize({ note: `apikey header ${FAKE_SECRET}`, nested: { detail: [`pub ${FAKE_PUBLISHABLE}`] } });
  const json = JSON.stringify(payload);
  assert.ok(!json.includes(FAKE_SECRET) && !json.includes(FAKE_PUBLISHABLE));

  const lines = [];
  const original = console.error;
  console.error = line => lines.push(String(line));
  let status = null;
  let body = null;
  try {
    const err = new Error(`supabase rejected ${FAKE_SECRET}`);
    const req = { method: 'GET', originalUrl: '/api/x', path: '/api/x', requestId: 'req-test-1234' };
    const res = { headersSent: false, status(code) { status = code; return this; }, json(v) { body = v; return this; } };
    errorTelemetry(err, req, res, () => {});
  } finally {
    console.error = original;
  }
  assert.equal(status, 500);
  assert.ok(!JSON.stringify(body).includes(FAKE_SECRET), 'client response carries no key');
  assert.ok(lines.length >= 1);
  assert.ok(lines.every(l => !l.includes(FAKE_SECRET) && !l.includes('sb_secret_')), 'error log line carries no key');
});

test('feedback adapter selection: supabase, fail-closed when required, memory only in dev', async () => {
  const { selectFeedbackAdapter } = require('../src/core/learning');
  const ok = selectFeedbackAdapter({ loadSupabaseAdapter: () => ({ marker: 'db' }), db: { supabaseConfigRequired: () => true } });
  assert.equal(ok.mode, 'supabase');

  const failing = () => { throw new Error('not configured'); };
  const required = selectFeedbackAdapter({
    loadSupabaseAdapter: failing,
    loadMemoryAdapter: () => { throw new Error('memory adapter must not load where persistence is required'); },
    db: { supabaseConfigRequired: () => true }
  });
  assert.equal(required.mode, 'unavailable');
  for (const method of ['save', 'saveQuick', 'getExamples', 'getMechanicStats', 'getBlindspots', 'markRetrained']) {
    await assert.rejects(required.adapter[method](), err => err.code === 'FEEDBACK_STORE_UNAVAILABLE');
  }

  const dev = selectFeedbackAdapter({ loadSupabaseAdapter: failing, loadMemoryAdapter: () => ({ marker: 'mem' }), db: { supabaseConfigRequired: () => false } });
  assert.equal(dev.mode, 'memory');

  for (const env of [{ NODE_ENV: 'production' }, { RENDER: 'true' }, { IS_PULL_REQUEST: 'true' }, { SKSK_REQUIRE_PERSISTENCE: 'true' }]) {
    const r = selectFeedbackAdapter({ env, loadSupabaseAdapter: failing, loadMemoryAdapter: () => ({}), db: null });
    assert.equal(r.mode, 'unavailable', JSON.stringify(env));
  }
});

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => { if (previous) require.cache[resolved] = previous; else delete require.cache[resolved]; };
}
function dropCache(modulePath) {
  try { delete require.cache[require.resolve(modulePath)]; } catch (_) { /* not loaded */ }
}
const MODULES = [
  '../src/core/learning',
  '../src/core/learning/feedback.supabase.adapter',
  '../src/core/learning/guard.catch.recorder',
  '../src/routes/intelligence.routes',
  '../src/middleware/api.access'
];
const ENV_KEYS = ['NODE_ENV', 'SKSK_SKIP_AUTH', 'SKSK_API_KEYS', 'SKSK_API_KEY', 'SKSK_SHOP_KEY_BINDINGS'];

async function withFeedbackApp(required, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  MODULES.forEach(dropCache);
  const unstubDb = stubModule('../src/db', { supabase: null, supabaseConfigRequired: () => required });
  process.env.NODE_ENV = 'production';
  process.env.SKSK_API_KEYS = 'key-a';
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({ 'key-a': 'shop_a' });
  delete process.env.SKSK_SKIP_AUTH;
  delete process.env.SKSK_API_KEY;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  let server;
  try {
    // Loading the learning module must not throw: server start is unaffected.
    const learning = require('../src/core/learning');
    const { requireApiAccess } = require('../src/middleware/api.access');
    const router = require('../src/routes/intelligence.routes');
    const app = express();
    app.use(express.json());
    app.use('/api/intelligence', requireApiAccess, router);
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/intelligence`;
    const call = async (p, method = 'GET', body) => {
      const res = await fetch(base + p, {
        method,
        headers: { 'content-type': 'application/json', 'X-SKSK-API-Key': 'key-a' },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    await fn({ call, learning });
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
    if (server) await new Promise(resolve => server.close(resolve));
    unstubDb();
    MODULES.forEach(dropCache);
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('feedback routes answer 503 when the store is unavailable where persistence is required', async () => {
  await withFeedbackApp(true, async ({ call, learning }) => {
    assert.equal(learning.feedbackStoreMode, 'unavailable');
    assert.equal(learning.usingSupabase, false);
    const full = await call('/feedback', 'POST', { repairKey: 'rk-1', feedback: { note: 'x' } });
    assert.equal(full.status, 503);
    assert.equal(full.data.code, 'FEEDBACK_STORE_UNAVAILABLE');
    assert.equal(full.data.persisted, false);
    const quick = await call('/feedback/quick', 'POST', { requestId: 'r1', verdict: 'up' });
    assert.equal(quick.status, 503);
    assert.equal(quick.data.code, 'FEEDBACK_STORE_UNAVAILABLE');
    const blind = await call('/feedback/blindspots');
    assert.equal(blind.status, 503);
  });
});

test('dev without persistence keeps the in-memory feedback lane', async () => {
  await withFeedbackApp(false, async ({ call, learning }) => {
    assert.equal(learning.feedbackStoreMode, 'memory');
    const quick = await call('/feedback/quick', 'POST', { requestId: 'r1', verdict: 'up' });
    assert.equal(quick.status, 200);
    assert.equal(quick.data.persisted, false);
  });
});

test('core lanes do not depend on the feedback lane', () => {
  // Only the intelligence router and the job outcome path load the learning
  // module, both lazily; the job outcome path treats a learning failure as
  // non-fatal, so outcomes, diagnosis and safety holds are unaffected.
  const { execFileSync } = require('node:child_process');
  const files = execFileSync('git', ['ls-files', 'src', 'api'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(f => /\.js$/.test(f));
  const loaders = files.filter(f => !f.startsWith('src/core/learning/'))
    .filter(f => /require\(['"](?:\.\.\/)+core\/learning(?:\/index)?['"]\)/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.deepEqual(loaders.sort(), ['src/routes/intelligence.routes.js', 'src/services/outcome.learning.projection.js']);
  const jobs = fs.readFileSync(path.join(ROOT, 'src/routes/jobs.js'), 'utf8');
  const projection = fs.readFileSync(path.join(ROOT, 'src/services/outcome.learning.projection.js'), 'utf8');
  const at = projection.indexOf("require('../core/learning')");
  const tryAt = projection.lastIndexOf('try {', at);
  const catchAt = projection.indexOf('} catch (_)', at);
  assert.ok(at >= 0 && tryAt >= 0 && catchAt > at, 'learning adapter is loaded only inside a non-fatal try/catch');
  const callAt = jobs.indexOf('learning = await projectActiveOutcome');
  assert.ok(callAt >= 0 && jobs.lastIndexOf('try {', callAt) >= 0 && jobs.indexOf('} catch (_)', callAt) > callAt,
    'outcome route explicitly preserves durable outcome acknowledgement when projection fails');
});
