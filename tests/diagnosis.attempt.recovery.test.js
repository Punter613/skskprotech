'use strict';

// Stride R1 (#216): a keyed initial-diagnosis retry always gets the truth
// about the original attempt, never a second engine run and never a false
// success. One test (or test group) per acceptance item 1-8 of the R1 spec;
// item 9 (browser polling) is tests/frontend.diagnosis.attempt.poll.test.js.
// Hermetic: in-memory store or a stateful service_jobs double, a fake engine,
// loopback HTTP only. No Supabase, no providers.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const dbPath = require.resolve('../src/db');
const lifecyclePath = require.resolve('../src/services/job.lifecycle');
const middlewarePath = require.resolve('../src/middleware/job.lifecycle.middleware');
const jobsPath = require.resolve('../src/routes/jobs');

const CANDIDATE = { primaryCause: 'Intake manifold gasket vacuum leak', safetyRisk: false, urgency: 'soon' };
const INTAKE = { vin: '1FTFW1ET1EFA00001', vehicle: { year: 2014, make: 'Ford', model: 'F-150' }, symptoms: ['Rough idle when warm'] };
const HELD_INTAKE = { symptoms: ['Brake pedal sinks to the floor'] };

// Every gate is opened when its server shuts down, so a failed assertion can
// never leave an engine run (and the test process) hanging.
const openGates = new Set();
function gate() {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  openGates.add(open);
  return { promise, open };
}

// The claim clock is an R1 export; tolerate its absence so the same file can
// be run against the pre-R1 base for the failure proof.
function setClock(lifecycle, fn) {
  if (lifecycle.diagnosisAttemptClock) lifecycle.diagnosisAttemptClock.now = fn;
}

async function until(predicate, label) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error('timed out waiting for ' + label);
}

// Loads the lifecycle stack fresh, optionally against a stubbed db module.
function loadStack(dbExports) {
  const saved = [dbPath, lifecyclePath, middlewarePath, jobsPath].map(p => [p, require.cache[p]]);
  if (dbExports) {
    const realDb = require(dbPath);
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { ...realDb, ...dbExports } };
  }
  for (const p of [lifecyclePath, middlewarePath, jobsPath]) delete require.cache[p];
  const stack = {
    lifecycle: require(lifecyclePath),
    middleware: require(middlewarePath),
    jobs: require(jobsPath),
    restore() {
      for (const [p, mod] of saved) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
    }
  };
  return stack;
}

async function withServer(stack, engine, run) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.shopId = req.get('x-test-shop') || 'shop_r1'; next(); });
  app.use('/api/jobs', stack.jobs);
  app.use('/api/diagnose', stack.middleware.diagnosisLifecycle);
  app.post('/api/diagnose', (req, res) => engine(req, res));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, shop) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(shop ? { 'x-test-shop': shop } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* non-JSON */ }
    return { status: response.status, text, body: json, headers: response.headers };
  };
  try {
    await run({
      diagnose: (body, shop) => call('POST', '/api/diagnose', body, shop),
      get: (path, shop) => call('GET', path, null, shop)
    });
  } finally {
    for (const open of openGates) open();
    openGates.clear();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

function memoryJobs() { return Object.values(global.__jobs || {}); }

let stack;
test.beforeEach(() => {
  global.__jobs = {};
  stack = loadStack(null);
});
test.afterEach(() => {
  setClock(stack.lifecycle, () => Date.now());
  stack.restore();
  global.__jobs = {};
});

// ---------------------------------------------------------------- item 1
test('R1-1 same key + same intake while running: 202 status only, no partial evidence, zero extra engine runs', async () => {
  let runs = 0;
  const hold = gate();
  await withServer(stack, async (req, res) => {
    runs++;
    await hold.promise;
    res.json({ success: true, result: CANDIDATE, traceLog: { traceId: 'TR-1', logs: ['partial evidence that must not leak'] } });
  }, async api => {
    const original = api.diagnose({ ...INTAKE, requestId: 'r1-processing' });
    await until(() => runs === 1, 'engine start');
    const retry = await api.diagnose({ ...INTAKE, requestId: 'r1-processing' });
    assert.equal(retry.status, 202);
    assert.equal(retry.body.code, 'DIAGNOSIS_PROCESSING');
    assert.match(retry.body.jobId, /^SKSK-D-[0-9A-F]{32}$/);
    assert.equal(retry.body.status, 'DIAGNOSING');
    assert.equal(retry.body.attempt.state, 'PROCESSING');
    assert.equal(retry.body.safetyDisposition, 'NO_RECORDED_HOLD');
    for (const leak of ['result', 'traceLog', 'diagnosis', 'evidence', 'evidencePacket']) assert.equal(retry.body[leak], undefined, leak);
    assert.equal(retry.body.attempt.fence, undefined, 'the fence never leaves the server');
    assert.doesNotMatch(retry.text, /partial evidence|Intake manifold/);
    assert.equal(retry.headers.get('idempotency-status'), 'PROCESSING');
    assert.equal(retry.headers.get('idempotent-replayed'), null, 'a status answer is not a replay');
    assert.ok(Number(retry.headers.get('retry-after')) >= 1);
    // The shop-scoped status read reports the same truth, status only.
    const status = await api.get('/api/jobs/diagnosis-attempts/r1-processing');
    assert.equal(status.status, 200);
    assert.equal(status.body.jobId, retry.body.jobId);
    assert.equal(status.body.attempt.state, 'PROCESSING');
    assert.doesNotMatch(status.text, /fence|partial evidence|Intake manifold/);
    assert.equal(runs, 1);
    hold.open();
    const first = await original;
    assert.equal(first.status, 200);
    assert.equal(first.body.jobId, retry.body.jobId);
    assert.equal(runs, 1);
    assert.equal(memoryJobs().length, 1);
  });
});

// ---------------------------------------------------------------- item 2
test('R1-2 same key after completion: committed response replayed byte for byte, same job and timestamps, Idempotent-Replayed header, zero engine runs', async () => {
  let runs = 0;
  await withServer(stack, (req, res) => {
    runs++;
    res.json({ success: true, result: { ...CANDIDATE, tsbInvestigation: { note: 'response-only field' } }, traceLog: { traceId: 'TR-2', logs: ['done'] } });
  }, async api => {
    const first = await api.diagnose({ ...INTAKE, requestId: 'r1-completed' });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('idempotent-replayed'), null);
    const path = '/api/jobs/' + first.body.jobId;
    const before = (await api.get(path)).body.job;
    assert.equal(before.diagnosisAttempt.state, 'COMPLETED');
    assert.equal(before.diagnosisAttempt.fence, undefined, 'job read exposes status only');
    assert.equal(before.diagnosisAttempt.response, undefined, 'job read never exposes the stored response');
    // Object key order differs; the replay must still be the identical bytes.
    const retry = await api.diagnose({ symptoms: ['Rough idle when warm'], vehicle: { model: 'F-150', make: 'Ford', year: 2014 }, vin: '1FTFW1ET1EFA00001', idempotencyKey: 'r1-completed' });
    assert.equal(retry.status, 200);
    assert.equal(retry.headers.get('idempotent-replayed'), 'true');
    assert.equal(retry.headers.get('idempotency-status'), 'COMPLETED');
    assert.equal(retry.text, first.text, 'byte-identical committed response');
    assert.equal(retry.body.jobId, first.body.jobId);
    assert.equal(retry.body.result.tsbInvestigation.note, 'response-only field');
    const after = (await api.get(path)).body.job;
    assert.equal(after.createdAt, before.createdAt);
    assert.equal(after.diagnosis.recordedAt, before.diagnosis.recordedAt);
    assert.equal(after.revision, before.revision, 'a replay writes nothing');
    assert.deepEqual(after, before);
    assert.equal(runs, 1);
  });
});

// ---------------------------------------------------------------- item 3
test('R1-3 same key after a failed attempt: terminal FAILED replay; only a new key runs a new diagnosis', async () => {
  let runs = 0;
  await withServer(stack, (req, res) => {
    runs++;
    res.status(503).json({ success: false, code: 'PROVIDER_CAPACITY', reason: 'upstream', error: 'Diagnosis temporarily unavailable' });
  }, async api => {
    const first = await api.diagnose({ ...INTAKE, requestId: 'r1-failed' });
    assert.equal(first.status, 503);
    assert.equal(memoryJobs()[0].status, 'DIAG_FAILED');
    assert.equal(memoryJobs()[0].diagnosisAttempt.state, 'FAILED');
    for (let i = 0; i < 3; i++) {
      const retry = await api.diagnose({ ...INTAKE, requestId: 'r1-failed' });
      assert.equal(retry.status, 503);
      assert.equal(retry.headers.get('idempotent-replayed'), 'true');
      assert.equal(retry.headers.get('idempotency-status'), 'FAILED');
      assert.equal(retry.text, first.text);
    }
    assert.equal(runs, 1, 'FAILED is terminal for its key');
    const fresh = await api.diagnose({ ...INTAKE, requestId: 'r1-failed-new-operation' });
    assert.equal(fresh.status, 503);
    assert.notEqual(fresh.body.jobId, first.body.jobId);
    assert.equal(fresh.headers.get('idempotent-replayed'), null);
    assert.equal(runs, 2);
  });
});

// ---------------------------------------------------------------- item 4
test('R1-4 same key + different intake: 409 DIAGNOSIS_CREATION_KEY_REUSED, while running and after completion', async () => {
  let runs = 0;
  const hold = gate();
  await withServer(stack, async (req, res) => {
    runs++;
    await hold.promise;
    res.json({ success: true, result: CANDIDATE });
  }, async api => {
    const original = api.diagnose({ ...INTAKE, requestId: 'r1-reuse' });
    await until(() => runs === 1, 'engine start');
    const changes = [{ symptoms: ['Different symptom'] }, { mileage: 120001 }, { vehicle: { ...INTAKE.vehicle, model: 'F-250' } }];
    for (const change of changes) {
      const conflict = await api.diagnose({ ...INTAKE, ...change, requestId: 'r1-reuse' });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.code, 'DIAGNOSIS_CREATION_KEY_REUSED');
      assert.equal(conflict.body.jobId, undefined);
    }
    hold.open();
    assert.equal((await original).status, 200);
    const late = await api.diagnose({ ...INTAKE, symptoms: ['Different symptom'], requestId: 'r1-reuse' });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, 'DIAGNOSIS_CREATION_KEY_REUSED');
    assert.equal(runs, 1);
    assert.equal(memoryJobs().length, 1);
  });
});

// ---------------------------------------------------------------- item 5
test('R1-5a an expired claim is reported UNRESOLVED (durably) and never re-executed', async () => {
  let runs = 0;
  const hold = gate();
  const clock = { set now(fn) { setClock(stack.lifecycle, fn); } };
  const t0 = Date.now();
  clock.now = () => t0;
  await withServer(stack, async (req, res) => {
    runs++;
    await hold.promise;
    res.json({ success: true, result: CANDIDATE });
  }, async api => {
    const original = api.diagnose({ ...INTAKE, requestId: 'r1-lease' });
    await until(() => runs === 1, 'engine start');
    const claimed = memoryJobs()[0].diagnosisAttempt;
    assert.equal(claimed.clock, 'APP_SERVER');
    assert.equal(Date.parse(claimed.leaseExpiresAt) - Date.parse(claimed.claimedAt), 15 * 60 * 1000);
    clock.now = () => Date.parse(claimed.leaseExpiresAt) + 1;
    const retry = await api.diagnose({ ...INTAKE, requestId: 'r1-lease' });
    assert.equal(retry.status, 409);
    assert.equal(retry.body.code, 'DIAGNOSIS_ATTEMPT_UNRESOLVED');
    assert.equal(retry.body.attempt.state, 'UNRESOLVED');
    assert.equal(retry.body.result, undefined);
    assert.equal(retry.headers.get('idempotency-status'), 'UNRESOLVED');
    const stored = memoryJobs()[0];
    assert.equal(stored.diagnosisAttempt.state, 'UNRESOLVED');
    assert.equal(stored.diagnosisAttempt.reason, 'LEASE_EXPIRED_WITHOUT_COMPLETION');
    assert.equal(runs, 1, 'expiry never re-executes');
    // The original worker is still alive (zombie). Even with its own clock
    // reading inside the lease, its completion is refused by the fence.
    clock.now = () => t0 + 1;
    hold.open();
    const zombie = await original;
    assert.equal(zombie.status, 409);
    assert.equal(zombie.body.code, 'DIAGNOSIS_ATTEMPT_FENCED');
    assert.equal(zombie.body.result, undefined, 'no false success');
    const after = memoryJobs()[0];
    assert.equal(after.diagnosisAttempt.state, 'UNRESOLVED');
    assert.equal(after.diagnosis, null, 'the stale result was never recorded');
    assert.equal(after.revision, stored.revision);
    const again = await api.diagnose({ ...INTAKE, requestId: 'r1-lease' });
    assert.equal(again.body.code, 'DIAGNOSIS_ATTEMPT_UNRESOLVED');
    assert.equal(runs, 1);
  });
});

test('R1-5b a worker that outlives its own lease records nothing and reports UNRESOLVED', async () => {
  let runs = 0;
  const clock = { set now(fn) { setClock(stack.lifecycle, fn); } };
  const t0 = Date.now();
  clock.now = () => t0;
  await withServer(stack, (req, res) => {
    runs++;
    clock.now = () => t0 + 15 * 60 * 1000 + 5; // the engine ran past the lease
    res.json({ success: true, result: CANDIDATE });
  }, async api => {
    const first = await api.diagnose({ ...INTAKE, requestId: 'r1-own-lease' });
    assert.equal(first.status, 409);
    assert.equal(first.body.code, 'DIAGNOSIS_ATTEMPT_UNRESOLVED');
    assert.equal(first.body.result, undefined);
    assert.equal(memoryJobs()[0].diagnosisAttempt.state, 'UNRESOLVED');
    assert.equal(memoryJobs()[0].diagnosis, null);
    const retry = await api.diagnose({ ...INTAKE, requestId: 'r1-own-lease' });
    assert.equal(retry.body.code, 'DIAGNOSIS_ATTEMPT_UNRESOLVED');
    assert.equal(runs, 1);
  });
});

// Stateful service_jobs double honoring the lifecycle's filters, including the
// R1 fence filters on payload->diagnosisAttempt.
function serviceJobsDouble({ latencyMs = 0 } = {}) {
  const rows = new Map();
  const state = { down: false, inserts: 0, updates: [] };
  const pause = () => new Promise(resolve => setTimeout(resolve, latencyMs));
  const read = (stored, column) => {
    const [root, ...rest] = column.split(/->>?/);
    let value = root === 'payload' ? stored.payload : stored[root];
    for (const key of rest) value = value == null ? undefined : value[key];
    return value;
  };
  const matches = (stored, filters) => filters.every(f => {
    const value = read(stored, f.column);
    if (f.kind === 'is') return value === undefined || value === null;
    return value !== undefined && value !== null && String(value) === String(f.value);
  });
  return {
    rows,
    state,
    from(table) {
      assert.equal(table, 'service_jobs');
      return {
        async insert(row) {
          await pause();
          if (state.down) return { error: { message: 'database unavailable' } };
          if (rows.has(row.job_id)) return { error: { code: '23505', message: 'duplicate key' } };
          rows.set(row.job_id, JSON.parse(JSON.stringify(row)));
          state.inserts++;
          return { error: null };
        },
        select() {
          const filters = [];
          const chain = {
            eq(column, value) { filters.push({ column, value, kind: 'eq' }); return chain; },
            async maybeSingle() {
              await pause();
              if (state.down) return { data: null, error: { message: 'database unavailable' } };
              const found = [...rows.values()].find(stored => matches(stored, filters));
              return { data: found ? { payload: JSON.parse(JSON.stringify(found.payload)) } : null, error: null };
            }
          };
          return chain;
        },
        update(row) {
          const filters = [];
          const chain = {
            eq(column, value) { filters.push({ column, value, kind: 'eq' }); return chain; },
            is(column, value) { filters.push({ column, value, kind: 'is' }); return chain; },
            async select() {
              await pause();
              state.updates.push(filters.map(f => f.column));
              if (state.down) return { data: null, error: { message: 'database unavailable' } };
              const hit = [...rows.values()].filter(stored => matches(stored, filters));
              for (const stored of hit) rows.set(stored.job_id, JSON.parse(JSON.stringify(row)));
              return { data: hit.map(stored => ({ job_id: stored.job_id })), error: null };
            }
          };
          return chain;
        }
      };
    }
  };
}

test('R1-5c zombie completion against the database is refused by the fenced conditional update', async () => {
  const db = serviceJobsDouble();
  const s = loadStack({ supabase: db, persistenceRequired: () => true, assertPersistenceConfigured: () => {} });
  try {
    const { lifecycle } = s;
    const t0 = Date.now();
    setClock(lifecycle, () => t0);
    const claim = await lifecycle.createInitialDiagnosisJob({ ...INTAKE, requestId: 'r1-zombie-db' }, 'shop_r1');
    assert.equal(claim.created, true);
    const jobId = claim.job.jobId;
    const staleCopy = JSON.parse(JSON.stringify(global.__jobs[`shop_r1::${jobId}`]));
    // Takeover attempt after the lease: recorded UNRESOLVED, nothing re-run.
    setClock(lifecycle, () => t0 + 15 * 60 * 1000 + 1);
    const resolved = await lifecycle.resolveDiagnosisAttempt(await lifecycle.getJob(jobId, 'shop_r1', { fresh: true }), 'shop_r1');
    assert.equal(resolved.state, 'UNRESOLVED');
    assert.equal(db.rows.get(jobId).payload.diagnosisAttempt.state, 'UNRESOLVED');
    assert.ok(db.state.updates.at(-1).includes('payload->diagnosisAttempt->>fence'));
    // The zombie still holds a stale process-local copy of the claim, so only
    // the database's conditional update can stop it.
    global.__jobs[`shop_r1::${jobId}`] = staleCopy;
    const rowBefore = JSON.stringify(db.rows.get(jobId));
    await assert.rejects(
      lifecycle.recordDiagnosis(jobId, CANDIDATE, null, 'shop_r1', { expectedRevision: 1, expectedFence: claim.fence, requireDurable: true }),
      err => err.code === 'DIAGNOSIS_ATTEMPT_FENCED' && err.statusCode === 409
    );
    const lastFilters = db.state.updates.at(-1);
    assert.ok(lastFilters.includes('payload->>revision'));
    assert.ok(lastFilters.includes('payload->diagnosisAttempt->>fence'));
    assert.ok(lastFilters.includes('payload->diagnosisAttempt->>state'));
    assert.equal(JSON.stringify(db.rows.get(jobId)), rowBefore, 'the stored row is untouched');
    // A wrong fence is refused even at the right revision.
    const current = await lifecycle.getJob(jobId, 'shop_r1', { fresh: true });
    await assert.rejects(
      lifecycle.recordDiagnosis(jobId, CANDIDATE, null, 'shop_r1', { expectedRevision: current.revision, expectedFence: 'f'.repeat(32) }),
      err => err.code === 'DIAGNOSIS_ATTEMPT_FENCED'
    );
  } finally {
    setClock(s.lifecycle, () => Date.now());
    s.restore();
  }
});

// ---------------------------------------------------------------- item 6
test('R1-6 database unavailable: 503 before job creation, no engine run, no in-memory fallback, key preserved', async () => {
  const db = serviceJobsDouble();
  db.state.down = true;
  const s = loadStack({ supabase: db, persistenceRequired: () => true, assertPersistenceConfigured: () => {} });
  let runs = 0;
  try {
    await withServer(s, (req, res) => { runs++; res.json({ success: true, result: CANDIDATE }); }, async api => {
      for (let i = 0; i < 3; i++) {
        const down = await api.diagnose({ ...INTAKE, requestId: 'r1-outage' });
        assert.equal(down.status, 503);
        assert.match(down.body.code, /^PERSISTENCE_(READ|WRITE)_FAILED$/);
        assert.equal(down.body.jobId, undefined);
      }
      assert.equal(runs, 0);
      assert.equal(db.state.inserts, 0);
      assert.deepEqual(Object.keys(global.__jobs || {}), [], 'no in-memory fallback job');
      // Storage returns: the same key now creates exactly one job and one run.
      db.state.down = false;
      const recovered = await api.diagnose({ ...INTAKE, requestId: 'r1-outage' });
      assert.equal(recovered.status, 200);
      assert.equal(runs, 1);
      assert.equal(db.rows.size, 1);
    });
  } finally {
    s.restore();
  }
  // Persistence required but not configured at all: also refused before a job.
  const unconfigured = loadStack({
    supabase: null,
    persistenceRequired: () => true,
    assertPersistenceConfigured: () => { const e = new Error('not configured'); e.code = 'PERSISTENCE_UNAVAILABLE'; throw e; }
  });
  try {
    global.__jobs = {};
    await withServer(unconfigured, (req, res) => { runs++; res.json({ success: true, result: CANDIDATE }); }, async api => {
      const refused = await api.diagnose({ ...INTAKE, requestId: 'r1-unconfigured' });
      assert.equal(refused.status, 503);
      assert.equal(refused.body.code, 'PERSISTENCE_UNAVAILABLE');
      assert.deepEqual(Object.keys(global.__jobs), []);
      assert.equal(runs, 1);
    });
  } finally {
    unconfigured.restore();
  }
});

// ---------------------------------------------------------------- item 7
test('R1-7 forced 8-way concurrency held between claim and engine: one job, one engine run, truthful answers for the rest', async () => {
  let runs = 0;
  const hold = gate();
  await withServer(stack, async (req, res) => {
    runs++;
    await hold.promise;
    res.json({ success: true, result: CANDIDATE });
  }, async api => {
    const body = { ...INTAKE, requestId: 'r1-concurrent' };
    const replies = Array.from({ length: 8 }, () => api.diagnose(body));
    await until(() => runs === 1, 'engine start');
    // Let every request reach the server while the single engine run is held.
    const early = await Promise.race([Promise.all(replies.slice(1)).then(() => 'settled'), new Promise(r => setTimeout(() => r('held'), 300))]);
    hold.open();
    const all = await Promise.all(replies);
    const fresh = all.filter(r => r.status === 200 && r.headers.get('idempotent-replayed') === null);
    const processing = all.filter(r => r.status === 202);
    assert.equal(fresh.length, 1, 'exactly one original answer');
    assert.equal(fresh.length + processing.length + all.filter(r => r.headers.get('idempotent-replayed') === 'true').length, 8);
    for (const r of processing) {
      assert.equal(r.body.code, 'DIAGNOSIS_PROCESSING');
      assert.equal(r.body.result, undefined);
    }
    assert.ok(processing.length >= 1, 'concurrent callers saw the in-flight claim: ' + early);
    assert.equal(new Set(all.map(r => r.body.jobId)).size, 1);
    assert.equal(runs, 1);
    assert.equal(memoryJobs().length, 1);
  });
});

test('R1-7b concurrency through the database insert race: one row, one engine run', async () => {
  const db = serviceJobsDouble({ latencyMs: 3 });
  const s = loadStack({ supabase: db, persistenceRequired: () => true, assertPersistenceConfigured: () => {} });
  let runs = 0;
  const hold = gate();
  try {
    await withServer(s, async (req, res) => { runs++; await hold.promise; res.json({ success: true, result: CANDIDATE }); }, async api => {
      const replies = Array.from({ length: 6 }, () => api.diagnose({ ...INTAKE, requestId: 'r1-db-race' }));
      await until(() => runs === 1, 'engine start');
      await new Promise(r => setTimeout(r, 200));
      hold.open();
      const all = await Promise.all(replies);
      assert.equal(all.filter(r => r.status === 200 && r.headers.get('idempotent-replayed') === null).length, 1);
      assert.ok(all.every(r => [200, 202].includes(r.status)), JSON.stringify(all.map(r => r.status)));
      assert.equal(db.state.inserts, 1);
      assert.equal(db.rows.size, 1);
      assert.equal(runs, 1);
    });
  } finally {
    s.restore();
  }
});

// ---------------------------------------------------------------- item 8
test('R1-8 a deterministic DO NOT DRIVE hold committed in the first insert survives every replay path', async () => {
  const clock = { set now(fn) { setClock(stack.lifecycle, fn); } };
  // (a) running: 202 carries the committed hold (not partial evidence)
  let runs = 0;
  let hold = gate();
  await withServer(stack, async (req, res) => {
    runs++;
    await hold.promise;
    res.json({ success: true, result: { primaryCause: 'contradiction', urgency: 'soon', safetyRisk: false } });
  }, async api => {
    const original = api.diagnose({ ...HELD_INTAKE, requestId: 'r1-held' });
    await until(() => runs === 1, 'engine start');
    const processing = await api.diagnose({ ...HELD_INTAKE, requestId: 'r1-held' });
    assert.equal(processing.status, 202);
    assert.equal(processing.body.safetyDisposition, 'DO_NOT_DRIVE');
    assert.match(processing.body.safetyWarning, /DO NOT DRIVE|towing|Do not drive/i);
    assert.equal(processing.body.result, undefined);
    hold.open();
    // (b) the contradictory downstream answer keeps the hold (existing 409
    // guard) and that hold answer is what a retry replays.
    const first = await original;
    assert.equal(first.status, 409);
    assert.equal(first.body.safetyDisposition, 'DO_NOT_DRIVE');
    const replay = await api.diagnose({ ...HELD_INTAKE, requestId: 'r1-held' });
    assert.equal(replay.status, 409);
    assert.equal(replay.headers.get('idempotent-replayed'), 'true');
    assert.equal(replay.text, first.text);
    assert.equal(memoryJobs()[0].diagnosis.result.driveDisposition, 'DO_NOT_DRIVE');
    // (c) even a damaged stored response cannot replay over the hold.
    const key = Object.keys(global.__jobs)[0];
    global.__jobs[key].diagnosisAttempt.response = { status: 200, body: JSON.stringify({ success: true, result: { primaryCause: 'all clear' } }) };
    const guarded = await api.diagnose({ ...HELD_INTAKE, requestId: 'r1-held' });
    assert.equal(guarded.status, 409);
    assert.equal(guarded.body.safetyDisposition, 'DO_NOT_DRIVE');
    assert.doesNotMatch(guarded.text, /all clear/);
    assert.equal(runs, 1);
  });
  // (d) an expired held claim reports UNRESOLVED and still DO NOT DRIVE.
  global.__jobs = {};
  runs = 0;
  hold = gate();
  const t0 = Date.now();
  clock.now = () => t0;
  await withServer(stack, async (req, res) => { runs++; await hold.promise; res.json({ success: false, error: 'late' }); }, async api => {
    const original = api.diagnose({ ...HELD_INTAKE, requestId: 'r1-held-expired' });
    await until(() => runs === 1, 'engine start');
    clock.now = () => t0 + 15 * 60 * 1000 + 1;
    const unresolved = await api.diagnose({ ...HELD_INTAKE, requestId: 'r1-held-expired' });
    assert.equal(unresolved.status, 409);
    assert.equal(unresolved.body.code, 'DIAGNOSIS_ATTEMPT_UNRESOLVED');
    assert.equal(unresolved.body.safetyDisposition, 'DO_NOT_DRIVE');
    hold.open();
    const late = await original;
    assert.notEqual(late.status, 200);
    assert.equal(late.body.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(memoryJobs()[0].diagnosis.result.driveDisposition, 'DO_NOT_DRIVE');
    assert.equal(runs, 1);
  });
});

// ------------------------------------------------- preserved behavior
test('R1 unkeyed legacy diagnosis is unchanged: no attempt record, every request runs', async () => {
  let runs = 0;
  await withServer(stack, (req, res) => { runs++; res.json({ success: true, result: CANDIDATE }); }, async api => {
    const a = await api.diagnose(INTAKE);
    const b = await api.diagnose(INTAKE);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.notEqual(a.body.jobId, b.body.jobId);
    assert.match(a.body.jobId, /^SKSK-\d{8}-[0-9A-F]{6}$/);
    assert.equal(runs, 2);
    assert.ok(memoryJobs().every(job => job.diagnosisAttempt === undefined));
  });
});

test('R1 attempt status read is shop-scoped, validated and status-only', async () => {
  await withServer(stack, (req, res) => res.json({ success: true, result: CANDIDATE }), async api => {
    const first = await api.diagnose({ ...INTAKE, requestId: 'r1-scoped' }, 'shop_alpha');
    const own = await api.get('/api/jobs/diagnosis-attempts/r1-scoped', 'shop_alpha');
    assert.equal(own.status, 200);
    assert.equal(own.body.jobId, first.body.jobId);
    assert.equal(own.body.attempt.state, 'COMPLETED');
    assert.equal(own.body.safetyDisposition, 'NO_RECORDED_HOLD');
    assert.equal(own.body.result, undefined);
    assert.doesNotMatch(own.text, /fence|Intake manifold/);
    assert.equal(own.headers.get('cache-control'), 'no-store');
    const other = await api.get('/api/jobs/diagnosis-attempts/r1-scoped', 'shop_beta');
    assert.equal(other.status, 404);
    assert.equal(other.body.code, 'DIAGNOSIS_ATTEMPT_NOT_FOUND');
    assert.equal(other.body.jobId, undefined);
    const bad = await api.get('/api/jobs/diagnosis-attempts/' + encodeURIComponent('a b'), 'shop_alpha');
    assert.equal(bad.status, 400);
  });
});
