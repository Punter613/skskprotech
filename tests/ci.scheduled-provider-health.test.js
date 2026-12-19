'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { probeProviderHealth } = require('../scripts/ci/scheduled-provider-health');

const sha = 'a'.repeat(40);
const env = {
  PREVIEW_URL: 'http://127.0.0.1:3000', HEAD_SHA: sha, GITHUB_SHA: sha,
  GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'schedule',
  GITHUB_RUN_ID: '123', GITHUB_JOB: 'scheduled-provider-health', SKSK_PREVIEW_API_KEY: 'fake-test-only'
};
const health = { ok: true, db: 'connected', preview: { commit: sha, service: 'ci-123-scheduled-provider-health' } };
const translated = { translated: 'Clunk during deceleration and at steering lock', keywords: ['clunk', 'deceleration'] };
const response = (status, body) => ({ status, json: async () => body });

function harness(answers, overrides = {}, time = [0, 100]) {
  const calls = [];
  const pending = [...answers];
  return {
    calls, run: () => probeProviderHealth({
      env: { ...env, ...overrides },
      now: () => time.shift(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        assert.ok(pending.length, 'unexpected extra request');
        const next = pending.shift();
        if (next instanceof Error) throw next;
        return next;
      }
    })
  };
}

test('one Translate-shaped request follows exact identity and yields only safe metrics', async () => {
  const h = harness([response(200, health), response(200, translated)]);
  assert.deepEqual(await h.run(), { ok: true, code: 'PROVIDER_PATH_VERIFIED', elapsedMs: 100, keywordCount: 2 });
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls.map(c => c.url), [env.PREVIEW_URL + '/health/details', env.PREVIEW_URL + '/api/translate']);
  assert.equal(h.calls[1].options.method, 'POST');
  assert.equal(h.calls[1].options.headers['X-SKSK-API-Key'], env.SKSK_PREVIEW_API_KEY);
  assert.equal(h.calls[1].options.redirect, 'error');
  assert.equal(h.calls[0].options.redirect, 'error');
  assert.ok(h.calls.every(c => c.options.signal instanceof AbortSignal));
  assert.match(JSON.parse(h.calls[1].options.body).text, /clunk/);
});

test('wrong ref, event, URL, credential or SHA fails before any network call', async () => {
  for (const overrides of [
    { PREVIEW_URL: 'https://p613-backend.onrender.com' }, { PREVIEW_URL: env.PREVIEW_URL + '/' },
    { GITHUB_REF: 'refs/heads/untrusted' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { SKSK_PREVIEW_API_KEY: '' }, { HEAD_SHA: 'bad' }, { GITHUB_SHA: 'b'.repeat(40) },
    { GITHUB_RUN_ID: '' }, { GITHUB_JOB: '' }
  ]) {
    const h = harness([], overrides);
    assert.equal((await h.run()).ok, false);
    assert.equal(h.calls.length, 0);
  }
});

test('manual trusted-main dispatch is supported', async () => {
  const h = harness([response(200, health), response(200, translated)], { GITHUB_EVENT_NAME: 'workflow_dispatch' });
  assert.equal((await h.run()).ok, true);
});

test('unverified CI identity or startup never spends a provider request', async () => {
  for (const answer of [response(401, {}), response(503, {}), new Error('sensitive'),
    response(200, { ...health, db: 'unavailable' }),
    response(200, { ...health, ok: false }),
    response(200, { ...health, preview: { ...health.preview, commit: 'wrong' } }),
    response(200, { ...health, preview: { ...health.preview, service: 'wrong' } })]) {
    const h = harness([answer]);
    const result = await h.run();
    assert.equal(result.ok, false);
    assert.equal(h.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /sensitive/);
  }
});

test('quota, generic server error and other non-200 responses are failures, no retries', async () => {
  for (const status of [301, 400, 401, 429, 500, 503]) {
    const h = harness([response(200, health), response(status, { code: 'PROVIDER_CAPACITY', secret: 'not logged' })]);
    assert.deepEqual(await h.run(), { ok: false, code: 'TRANSLATE_HTTP_ERROR', httpStatus: status });
    assert.equal(h.calls.length, 2);
  }
});

test('no-provider fallback, malformed content and false success do not pass', async () => {
  for (const body of [null, {}, { translated: 'original', keywords: [] },
    { translated: ' ', keywords: ['valid'] }, { translated: 'valid', keywords: [' '] },
    { translated: 'valid', keywords: [null] }, { translated: 'valid', keywords: 'clunk' }]) {
    const h = harness([response(200, health), response(200, body)]);
    assert.deepEqual(await h.run(), { ok: false, code: 'TRANSLATE_INVALID_RESULT' });
    assert.equal(h.calls.length, 2);
  }
});

test('transport, parse and excessive latency errors fail without raw error disclosure', async () => {
  for (const [answer, time, code] of [
    [new Error('secret upstream URL'), [0, 1], 'TRANSLATE_UNAVAILABLE'],
    [{ status: 200, json: async () => { throw new Error('secret response'); } }, [0, 1], 'TRANSLATE_INVALID_JSON'],
    [response(200, translated), [0, 65001], 'TRANSLATE_LATENCY_EXCEEDED']
  ]) {
    const h = harness([response(200, health), answer], {}, time);
    assert.deepEqual(await h.run(), { ok: false, code });
    assert.equal(h.calls.length, 2);
  }
});

test('real loopback HTTP transport does not follow redirects or make a second Translate request', async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health/details') return res.end(JSON.stringify(health));
    if (req.url === '/api/translate') {
      res.statusCode = 302;
      res.setHeader('Location', '/forbidden-followup');
      return res.end('{}');
    }
    res.end('{}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const result = await probeProviderHealth({
      env,
      // Redirect only the test's hard-coded loopback port to an ephemeral
      // local mock. The production monitor never accepts a URL override.
      fetchImpl: (url, options) => fetch(url.replace(env.PREVIEW_URL,
        'http://127.0.0.1:' + server.address().port), options)
    });
    assert.deepEqual(result, { ok: false, code: 'TRANSLATE_UNAVAILABLE' });
    assert.deepEqual(calls, ['/health/details', '/api/translate']);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('scheduled workflow is independent, trusted-main, read-only and reuses isolated CI action', () => {
  const workflow = fs.readFileSync(path.resolve(__dirname, '../.github/workflows/scheduled-provider-health.yml'), 'utf8');
  assert.match(workflow, /^on:\n  schedule:\n    - cron: '43 12 \* \* \*'\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(pull_request(?:_target)?|push):/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /test "\$GITHUB_REF" = refs\/heads\/main/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /uses: \.\/\.github\/actions\/ci-runtime/);
  assert.match(workflow, /secrets\.SKSK_CI_SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(workflow, /secrets\.SKSK_CI_GROQ_API_KEY/);
  assert.match(workflow, /secrets\.SKSK_CI_GOOGLE_API_KEY/);
  assert.doesNotMatch(workflow, /p613-backend|secrets\.SKSK_(MONITOR|TEST|PREVIEW)_API_KEY|continue-on-error|live_impact/);
  assert.match(workflow, /run: node scripts\/ci\/scheduled-provider-health\.js/);
  assert.match(workflow, /if: failure\(\)/);
});
