'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { runReadback } = require('../scripts/ci/final-invoice-center-readback');

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const KEY = 'synthetic-ci-only-key';
const JOB = 'synthetic-job-with-private-label';
const PAYLOAD = { invoice: { total: 500 }, workOrders: [{}] };
const health = (commit = HEAD, service = 'ci-fixture') => ({
  result: { exitCode: 0, http: '200', curlMs: 4, bytes: 100 },
  body: { ok: true, preview: { commit, service } }
});
const success = (body = PAYLOAD) => ({ result: { exitCode: 0, http: '200', curlMs: 4, bytes: 100 }, body });
const timeout = () => ({ result: { exitCode: 28, http: '000', curlMs: 30, bytes: 0 } });

function fixture(t, entries, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-readback-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outputPath = path.join(dir, 'center.json');
  fs.writeFileSync(outputPath, 'stale prior response');
  const calls = [], logs = [], sleeps = [];
  let now = 0;
  const options = {
    previewUrl: 'http://127.0.0.1:3000', headSha: HEAD, encodedJob: JOB,
    apiKey: KEY, outputPath, clock: () => now, log: line => logs.push(JSON.parse(line)),
    sleep: async ms => { sleeps.push(ms); now += ms; },
    transport: async request => {
      calls.push(request);
      const next = entries.shift();
      assert.ok(next, 'unexpected extra request');
      now += next.elapsed ?? 4;
      if (next.body !== undefined) fs.writeFileSync(request.bodyFile, JSON.stringify(next.body));
      return next.result;
    }, ...config
  };
  return { outputPath, calls, logs, sleeps, run: () => runReadback(options), options, dir };
}

function paths(calls) { return calls.map(call => new URL(call.url).pathname); }
const HP = '/health/details';
const RP = '/api/jobs/estimate-center/' + JOB;

test('normal successful readback checks exact head and service before and after', async t => {
  const f = fixture(t, [health(), success(), health()]);
  assert.deepEqual(await f.run(), { attempts: 1 });
  assert.deepEqual(paths(f.calls), [HP, RP, HP]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.outputPath, 'utf8')), PAYLOAD);
  assert.deepEqual(f.sleeps, []);
  assert.equal(new Set(f.calls.map(call => call.correlationId)).size, 3);
  const serialized = JSON.stringify(f.logs);
  assert.ok(!serialized.includes(KEY));
  assert.ok(!serialized.includes(JOB));
  assert.ok(!serialized.includes('workOrders'));
  assert.ok(f.logs.every(entry => entry.targetCommit === HEAD && entry.correlationId.startsWith('fi-readback-')));
  assert.ok(f.calls.every(call => call.timeoutMs <= 30000 && call.watchdogMs <= 30500));
});

test('exact timeout 28/000/zero bytes retries one GET, with bounded sleep and repeated identity checks', async t => {
  const f = fixture(t, [health(), timeout(), health(), success(), health()]);
  assert.deepEqual(await f.run(), { attempts: 2 });
  assert.deepEqual(paths(f.calls), [HP, RP, HP, RP, HP]);
  assert.deepEqual(f.sleeps, [1000]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.outputPath, 'utf8')), PAYLOAD);
  assert.deepEqual(f.logs.filter(entry => entry.phase === 'read').map(entry => [entry.attempt, entry.exitCode, entry.http]), [[1, 28, '000'], [2, 0, '200']]);
  assert.notEqual(f.calls[1].bodyFile, f.calls[3].bodyFile);
});

test('persistent timeout fails after exactly two readbacks, with no stale response', async t => {
  const f = fixture(t, [health(), timeout(), health(), timeout()]);
  await assert.rejects(f.run(), /READBACK_TRANSPORT_TIMEOUT_EXHAUSTED/);
  assert.deepEqual(paths(f.calls), [HP, RP, HP, RP]);
  assert.deepEqual(f.sleeps, [1000]);
  assert.equal(fs.existsSync(f.outputPath), false);
  const readLogs = f.logs.filter(entry => entry.phase === 'read');
  assert.equal(readLogs.length, 2);
  assert.ok(readLogs.every(entry => entry.curlMs !== null && entry.exitCode === 28 && entry.http === '000'));
});

for (const [label, entry] of [
  ['HTTP 401', { result: { exitCode: 0, http: '401', bytes: 10 }, body: { secret: 'not-logged' } }],
  ['HTTP 503', { result: { exitCode: 0, http: '503', bytes: 10 } }],
  ['redirect', { result: { exitCode: 0, http: '302', bytes: 0 } }],
  ['connection refusal', { result: { exitCode: 7, http: '000', bytes: 0 } }],
  ['watchdog/unknown exit', { result: { exitCode: null, http: '000', bytes: 0 } }],
  ['partial HTTP 200 timeout', { result: { exitCode: 28, http: '200', bytes: 8 }, body: { incomplete: true } }],
  ['partial pre-header download', { result: { exitCode: 28, http: '000', bytes: 8 }, body: { incomplete: true } }],
  ['inconsistent zero-byte metadata', { result: { exitCode: 28, http: '000', bytes: 0 }, body: { incomplete: true } }],
  ['unclassified transport', { result: { exitCode: 28, http: '000', bytes: null } }]
]) {
  test('does not retry ' + label, async t => {
    const f = fixture(t, [health(), entry]);
    await assert.rejects(f.run(), /READBACK_NON_RETRYABLE/);
    assert.deepEqual(paths(f.calls), [HP, RP]);
    assert.deepEqual(f.sleeps, []);
    assert.equal(fs.existsSync(f.outputPath), false);
    assert.ok(!JSON.stringify(f.logs).includes('not-logged'));
  });
}

for (const [label, sequence, expectedCalls] of [
  ['wrong initial head', [health(OTHER)], [HP]],
  ['head changes before retry', [health(), timeout(), health(OTHER)], [HP, RP, HP]],
  ['head changes after successful retry', [health(), timeout(), health(), success(), health(OTHER)], [HP, RP, HP, RP, HP]],
  ['service changes before retry', [health(), timeout(), health(HEAD, 'different-service')], [HP, RP, HP]],
  ['service changes after success', [health(), success(), health(HEAD, 'different-service')], [HP, RP, HP]]
]) {
  test('fails closed if ' + label, async t => {
    const f = fixture(t, sequence);
    await assert.rejects(f.run(), /READBACK_EXACT_HEAD_MISMATCH/);
    assert.deepEqual(paths(f.calls), expectedCalls);
    assert.equal(fs.existsSync(f.outputPath), false);
  });
}

test('health transport failure is never retried', async t => {
  const f = fixture(t, [timeout()]);
  await assert.rejects(f.run(), /READBACK_IDENTITY_HTTP_FAILED/);
  assert.deepEqual(paths(f.calls), [HP]);
  assert.deepEqual(f.sleeps, []);
});

test('global budget prevents retry when no full backoff and request fit', async t => {
  const f = fixture(t, [{ ...health(), elapsed: 20 }, { ...timeout(), elapsed: 40 }],
    { limits: { healthMs: 20, readMs: 40, overallMs: 70, backoffMs: 10, graceMs: 5 } });
  await assert.rejects(f.run(), /READBACK_DEADLINE_EXCEEDED/);
  assert.deepEqual(paths(f.calls), [HP, RP]);
  assert.deepEqual(f.sleeps, []);
  assert.ok(f.calls.every(call => call.watchdogMs <= 70));
  assert.equal(fs.existsSync(f.outputPath), false);
});

test('late nominal success cannot publish after the global deadline', async t => {
  const f = fixture(t, [health(), success(), { ...health(), elapsed: 70 }],
    { limits: { healthMs: 20, readMs: 40, overallMs: 70, backoffMs: 10, graceMs: 5 } });
  await assert.rejects(f.run(), /READBACK_DEADLINE_EXCEEDED/);
  assert.equal(fs.existsSync(f.outputPath), false);
});

test('invalid target, credential and job fail before contacting any server', async t => {
  for (const config of [
    { previewUrl: 'https://p613-backend.onrender.com' },
    { previewUrl: 'https://p613-backend-pr-1.onrender.com.evil.example' },
    { previewUrl: 'https://secret@p613-backend-pr-1.onrender.com' },
    { previewUrl: 'http://192.0.2.1:3000' },
    { apiKey: 'abc\nInjected: value' },
    { headSha: 'not-a-full-sha' },
    { encodedJob: '..' },
    { encodedJob: '%2Fother' }
  ]) {
    const f = fixture(t, [], config);
    await assert.rejects(f.run(), /INVALID_/);
    assert.equal(f.calls.length, 0);
  }
});

test('semantic assertion remains outside the helper and never retries into success', async t => {
  const f = fixture(t, [health(), success({ invoice: { total: 499 }, workOrders: [{}] }), health()]);
  await f.run();
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/final-invoice-runtime.yaml'), 'utf8');
  const invoke = 'node scripts/ci/final-invoice-center-readback.js "$ENCODED_JOB"';
  assert.equal(workflow.split(invoke).length - 1, 1);
  const needle = "const jobBody = JSON.parse(fs.readFileSync('/tmp/fi-job-read.json', 'utf8'));";
  const i = workflow.indexOf(needle);
  const start = workflow.lastIndexOf("const fs = require('fs');", i);
  const end = workflow.indexOf('\n          NODE', i);
  assert.ok(workflow.indexOf(invoke) < start && start >= 0 && i > start && end > i);
  const actualAssertionBlock = workflow.slice(start, end);
  const validJob = { job: { status: 'INVOICED', invoice: { type: 'FINAL_INVOICE' } } };
  assert.throws(() => vm.runInNewContext(actualAssertionBlock, {
    require: name => {
      assert.equal(name, 'fs');
      return { readFileSync: file => file === '/tmp/fi-job-read.json' ? JSON.stringify(validJob) : fs.readFileSync(f.outputPath, 'utf8') };
    },
    process: { exit: code => { throw Error('ASSERTION_EXIT_' + code); } },
    console: { log() {}, error() {} }
  }), /ASSERTION_EXIT_1/);
  assert.deepEqual(paths(f.calls), [HP, RP, HP]);
  assert.deepEqual(f.sleeps, []);
});

test('real curl GET and timeout recovery against a loopback HTTP fixture', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-real-curl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let reads = 0;
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, key: req.headers['x-sksk-api-key'], id: req.headers['x-request-id'] });
    if (req.url === RP) {
      reads++;
      if (reads === 1) return; // no HTTP headers/body; curl's own max-time expires
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === HP ? health().body : PAYLOAD));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const outputPath = path.join(dir, 'center.json');
  const logs = [];
  const result = await runReadback({
    previewUrl: 'http://127.0.0.1:' + server.address().port, headSha: HEAD, encodedJob: JOB,
    apiKey: KEY, outputPath, log: line => logs.push(JSON.parse(line)),
    limits: { readMs: 500, healthMs: 3000, overallMs: 10000, backoffMs: 20, graceMs: 500 }
  });
  assert.deepEqual(result, { attempts: 2 });
  assert.equal(reads, 2);
  assert.deepEqual(requests.map(r => r.path), [HP, RP, HP, RP, HP]);
  assert.ok(requests.every(r => r.method === 'GET' && r.key === KEY && r.id.startsWith('fi-readback-')));
  assert.deepEqual(JSON.parse(fs.readFileSync(outputPath, 'utf8')), PAYLOAD);
  assert.deepEqual(logs.filter(r => r.phase === 'read').map(r => [r.exitCode, r.http]), [[28, '000'], [0, '200']]);
  assert.ok(!JSON.stringify(logs).includes(KEY));
});
