'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const dbPath = require.resolve('../src/db');
const lifecyclePath = require.resolve('../src/services/job.lifecycle');

function loadLifecycle(supabase, requirePersistence = Boolean(supabase)) {
  const oldDb = require.cache[dbPath];
  const oldLifecycle = require.cache[lifecyclePath];
  const realDb = require(dbPath);
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: {
      ...realDb,
      supabase,
      persistenceRequired: () => requirePersistence,
      assertPersistenceConfigured: () => {}
    }
  };
  delete require.cache[lifecyclePath];
  global.__jobs = {};
  const lifecycle = require(lifecyclePath);
  return {
    lifecycle,
    restore() {
      if (oldDb) require.cache[dbPath] = oldDb; else delete require.cache[dbPath];
      if (oldLifecycle) require.cache[lifecyclePath] = oldLifecycle; else delete require.cache[lifecyclePath];
      global.__jobs = {};
    }
  };
}

// Stateful service_jobs double that honors the same filters the lifecycle uses:
// eq('job_id'), eq('payload->>revision', n) and is('payload->revision', null).
function statefulSupabase() {
  const rows = new Map();
  let failNextWrite = false;
  let failNextInsert = false;
  let loseNextInsertResponse = false;
  let failOnUpdate = null;
  let failNextRead = false;
  let loseNextResponse = false;
  const updates = [];
  return {
    rows,
    updates,
    failNextWrite() { failNextWrite = true; },
    failNextInsert() { failNextInsert = true; },
    loseNextInsertResponse() { loseNextInsertResponse = true; },
    failOnUpdate(number) { failOnUpdate = number; },
    failNextRead() { failNextRead = true; },
    loseNextResponse() { loseNextResponse = true; },
    from(table) {
      assert.equal(table, 'service_jobs');
      return {
        async insert(row) {
          if (failNextInsert) { failNextInsert = false; return { error: { message: 'simulated insert outage' } }; }
          if (rows.has(row.job_id)) return { error: { code: '23505', message: 'duplicate key' } };
          rows.set(row.job_id, JSON.parse(JSON.stringify(row)));
          if (loseNextInsertResponse) { loseNextInsertResponse = false; return { error: { message: 'insert committed but response lost' } }; }
          return { error: null };
        },
        update(row) {
          const filters = [];
          const chain = {
            eq(column, value) { filters.push({ column, value, kind: 'eq' }); return chain; },
            is(column, value) { filters.push({ column, value, kind: 'is' }); return chain; },
            async select() {
              updates.push({ row: JSON.parse(JSON.stringify(row)), filters: JSON.parse(JSON.stringify(filters)) });
              if (failNextWrite || updates.length === failOnUpdate) {
                failNextWrite = false;
                return { data: null, error: { message: 'simulated outage' } };
              }
              const matched = [...rows.values()].filter(stored => filters.every(f => {
                if (f.column === 'job_id') return stored.job_id === f.value;
                if (f.column === 'payload->>revision') return stored.payload?.revision !== undefined && String(stored.payload.revision) === f.value;
                if (f.column === 'payload->revision' && f.kind === 'is') return stored.payload?.revision === undefined || stored.payload?.revision === null;
                throw new Error(`unexpected filter ${f.column}`);
              }));
              for (const stored of matched) rows.set(stored.job_id, JSON.parse(JSON.stringify(row)));
              if (loseNextResponse) {
                loseNextResponse = false;
                return { data: null, error: { message: 'committed but response lost' } };
              }
              return { data: matched.map(r => ({ job_id: r.job_id })), error: null };
            }
          };
          return chain;
        },
        select() {
          let id;
          const chain = {
            eq(column, value) { id = value; return chain; },
            async maybeSingle() {
              if (failNextRead) { failNextRead = false; return { data: null, error: { message: 'simulated read outage' } }; }
              const stored = rows.get(id);
              return { data: stored ? { payload: JSON.parse(JSON.stringify(stored.payload)) } : null, error: null };
            }
          };
          return chain;
        }
      };
    }
  };
}

const intake = { customer: { name: 'Revision canary' }, vehicle: { year: 2015, make: 'Ford', model: 'F-150' } };

test('new jobs start at revision 1 and each saved change advances it', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db);
  try {
    const job = await ctx.lifecycle.createJob(intake, 'shop_a');
    assert.equal(job.revision, 1);
    assert.equal(db.rows.get(job.jobId).payload.revision, 1);
    const patched = await ctx.lifecycle.patchJob(job.jobId, { customer: { name: 'Renamed' } }, 'shop_a');
    assert.equal(patched.revision, 2);
    assert.equal(db.rows.get(job.jobId).payload.revision, 2);
  } finally { ctx.restore(); }
});

test('a stale writer gets JOB_REVISION_CONFLICT instead of silently overwriting', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db);
  try {
    const job = await ctx.lifecycle.createJob(intake, 'shop_a');
    // Simulate another instance saving a change this process has not seen.
    const stored = db.rows.get(job.jobId);
    stored.payload = { ...stored.payload, revision: 2, tests: [{ id: 'other-instance-test' }] };

    await assert.rejects(
      () => ctx.lifecycle.patchJob(job.jobId, { customer: { name: 'Stale overwrite' } }, 'shop_a'),
      err => err.code === 'JOB_REVISION_CONFLICT' && err.statusCode === 409
    );
    assert.deepEqual(db.rows.get(job.jobId).payload.tests, [{ id: 'other-instance-test' }]);

    // The conflict drops the stale cache entry, so a retry reads the durable row.
    const fresh = await ctx.lifecycle.getJob(job.jobId, 'shop_a');
    assert.equal(fresh.revision, 2);
    assert.deepEqual(fresh.tests, [{ id: 'other-instance-test' }]);
  } finally { ctx.restore(); }
});

test('concurrent writers loaded from the same revision: exactly one wins', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db);
  try {
    const job = await ctx.lifecycle.createJob(intake, 'shop_a');
    const results = await Promise.allSettled([
      ctx.lifecycle.addTest(job.jobId, { name: 'Coil swap', result: 'Misfire followed coil to cylinder 3', evidenceRole: 'SUPPORTS' }, 'shop_a'),
      ctx.lifecycle.addTest(job.jobId, { name: 'Compression', result: '165 psi all cylinders', evidenceRole: 'NEUTRAL' }, 'shop_a')
    ]);
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'JOB_REVISION_CONFLICT');
    assert.equal(db.rows.get(job.jobId).payload.tests.length, 1);
  } finally { ctx.restore(); }
});

test('a failed durable write is never served back from the cache', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db);
  try {
    const job = await ctx.lifecycle.createJob(intake, 'shop_a');
    db.failNextWrite();
    await assert.rejects(
      () => ctx.lifecycle.addTest(job.jobId, { name: 'Coil swap', result: 'Misfire followed coil', evidenceRole: 'SUPPORTS' }, 'shop_a'),
      /Persistent job storage is unavailable/
    );
    const reread = await ctx.lifecycle.getJob(job.jobId, 'shop_a');
    assert.deepEqual(reread.tests, []);
    assert.equal(reread.revision, 1);
  } finally { ctx.restore(); }
});

test('legacy rows without a revision are updated once and then guarded', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db);
  try {
    const job = await ctx.lifecycle.createJob(intake, 'shop_a');
    const stored = db.rows.get(job.jobId);
    const { revision, ...legacyPayload } = stored.payload;
    stored.payload = legacyPayload;
    ctx.lifecycle.invalidateJobCache(job.jobId, 'shop_a');

    const patched = await ctx.lifecycle.patchJob(job.jobId, { customer: { name: 'Legacy upgrade' } }, 'shop_a');
    assert.equal(patched.revision, 1);
    assert.equal(db.rows.get(job.jobId).payload.revision, 1);
  } finally { ctx.restore(); }
});

test('callers cannot set the revision through a patch, and reads are copies', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db);
  try {
    const job = await ctx.lifecycle.createJob(intake, 'shop_a');
    const patched = await ctx.lifecycle.patchJob(job.jobId, { revision: 99 }, 'shop_a');
    assert.equal(patched.revision, 2);

    const copy = await ctx.lifecycle.getJob(job.jobId, 'shop_a');
    copy.tests.push({ id: 'unsaved-mutation' });
    const again = await ctx.lifecycle.getJob(job.jobId, 'shop_a');
    assert.deepEqual(again.tests, []);
  } finally { ctx.restore(); }
});

test('duplicate job id on create is a conflict, not an overwrite', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db);
  try {
    const job = await ctx.lifecycle.createJob(intake, 'shop_a');
    await assert.rejects(
      () => ctx.lifecycle.createJob({ ...intake, jobId: job.jobId }, 'shop_b'),
      err => err.code === 'JOB_REVISION_CONFLICT'
    );
    assert.equal(db.rows.get(job.jobId).payload.shopId, 'shop_a');
  } finally { ctx.restore(); }
});

test('memory-only development mode enforces the same revision rule', async () => {
  const ctx = loadLifecycle(null);
  try {
    const job = await ctx.lifecycle.createJob(intake, 'shop_a');
    const results = await Promise.allSettled([
      ctx.lifecycle.addTest(job.jobId, { name: 'Coil swap', result: 'Misfire followed coil', evidenceRole: 'SUPPORTS' }, 'shop_a'),
      ctx.lifecycle.addTest(job.jobId, { name: 'Compression', result: '165 psi all cylinders', evidenceRole: 'NEUTRAL' }, 'shop_a')
    ]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter(r => r.status === 'rejected')[0].reason.code, 'JOB_REVISION_CONFLICT');
    const current = await ctx.lifecycle.getJob(job.jobId, 'shop_a');
    assert.equal(current.tests.length, 1);
    assert.equal(current.revision, 2);
  } finally { ctx.restore(); }
});

test('derived patch cannot adopt a newer cached revision and overwrite the winner', async () => {
  for (const db of [null, statefulSupabase()]) {
    const ctx = loadLifecycle(db);
    try {
      const job = await ctx.lifecycle.createJob(intake, 'shop_a');
      const snapshot = await ctx.lifecycle.getJob(job.jobId, 'shop_a');
      const winner = await ctx.lifecycle.patchJob(job.jobId, { tests: [{ id: 'winner' }] }, 'shop_a', { expectedRevision: snapshot.revision });
      await assert.rejects(ctx.lifecycle.patchJob(job.jobId, { tests: [{ id: 'loser' }] }, 'shop_a', { expectedRevision: snapshot.revision }), err => err.code === 'JOB_REVISION_CONFLICT' && err.statusCode === 409);
      assert.deepEqual(await ctx.lifecycle.getJob(job.jobId, 'shop_a'), winner);
      if (db) assert.deepEqual(db.rows.get(job.jobId).payload, winner);
      assert.equal(await ctx.lifecycle.patchJob(job.jobId, { tests: [] }, 'shop_b', { expectedRevision: snapshot.revision }), null);
    } finally { ctx.restore(); }
  }
});

test('return visit database lookup scopes every page before fetching and checks ownership again', async () => {
  const row = (id, shopId, parent = 'parent', type = 'RETURN_VISIT') => ({
    job_id: id, payload: { jobId: id, shopId, createdAt: id, relationship: { type, priorLifecycleNumber: parent } }
  });
  const rows = Array.from({length: 1051}, (_, i) => row('A'+String(i).padStart(4,'0'), 'shop-a'));
  rows.push(row('B1','shop-b'), row('B2','shop-a','other'), row('B3','shop-a','parent','OTHER'), row('U1',''), row('U2',null));
  const calls = [];
  const db = { from(table) {
    assert.equal(table,'service_jobs');
    return { select(columns) {
      assert.equal(columns,'job_id,payload');
      const filters = {};
      let after = '';
      const chain = {
        eq(k,v) { filters[k]=v; return chain; },
        or(v) { assert.equal(v,'payload->>shopId.eq.,payload->>shopId.is.null'); filters.unscoped=true; return chain; },
        gt(k,v) { assert.equal(k,'job_id'); after=v; return chain; },
        order(k,v) { assert.equal(k,'job_id'); assert.equal(v.ascending,true); return chain; },
        async limit(n) {
          assert.equal(n,100);
          assert.equal(filters['payload->relationship->>type'],'RETURN_VISIT');
          assert.equal(filters['payload->relationship->>priorLifecycleNumber'],'parent');
          assert.ok(filters.unscoped || filters['payload->>shopId']);
          calls.push({filters,after});
          const data = rows.filter(r=>r.job_id>after && r.payload.relationship.type==='RETURN_VISIT' && r.payload.relationship.priorLifecycleNumber==='parent' && (filters.unscoped ? !r.payload.shopId : r.payload.shopId===filters['payload->>shopId'])).sort((a,b)=>a.job_id.localeCompare(b.job_id)).slice(0,n);
          return {data,error:null};
        }
      };
      return chain;
    }};
  }};
  const ctx = loadLifecycle(db);
  try {
    const a = await ctx.lifecycle.findReturnVisits('parent','shop-a');
    assert.equal(a.length,1051);
    assert.equal(new Set(a.map(j=>j.jobId)).size,1051);
    assert.ok(a.every(j=>j.shopId==='shop-a'));
    assert.equal(calls.length,12);
    assert.deepEqual((await ctx.lifecycle.findReturnVisits('parent','shop-b')).map(j=>j.jobId),['B1']);
    assert.deepEqual((await ctx.lifecycle.findReturnVisits('parent')).map(j=>j.jobId),['U1','U2']);
    assert.ok(calls.slice(0,12).every(c=>c.filters['payload->>shopId']==='shop-a'));
  } finally { ctx.restore(); }
});

// Verify uses the real jobs HTTP handler with a stateful revision-checked
// database double. The double deliberately fails the retired second write,
// and separately fails the only write before commit.
const VERIFY_CAUSE = 'Cylinder 1 ignition coil failure';
const VERIFY_SHOP = 'shop_verify';
const copy = value => JSON.parse(JSON.stringify(value));
async function prepareVerify(ctx, cause = VERIFY_CAUSE) {
  const job = await ctx.lifecycle.createJob(intake, VERIFY_SHOP);
  await ctx.lifecycle.recordDiagnosis(job.jobId, { primaryCause: 'Ignition fault requires confirmation', probability: [] }, null, VERIFY_SHOP);
  await ctx.lifecycle.addTest(job.jobId, {
    id: 'verify-t1', name: 'Coil swap', result: 'Misfire moved with coil',
    evidenceRole: 'CONFIRMS', confirmedFault: cause
  }, VERIFY_SHOP);
  await ctx.lifecycle.recordUnverifiedDiagnosis(job.jobId, VERIFY_SHOP);
  return {
    jobId: job.jobId,
    request: { confirmed: true, confirmedCause: cause, conclusion: 'Misfire moved with the swapped coil', notes: 'Stationary physical test', evidenceTestIds: ['verify-t1'] }
  };
}

async function withVerifyHttp(run, db = statefulSupabase(), requirePersistence = true) {
  const ctx = loadLifecycle(db, requirePersistence);
  const routerPath = require.resolve('../src/routes/jobs');
  const protectedPath = require.resolve('../src/routes/jobs.protected');
  const previousRouter = require.cache[routerPath];
  const previousProtected = require.cache[protectedPath];
  delete require.cache[routerPath];
  delete require.cache[protectedPath];
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.shopId = req.headers['x-test-shop'] || VERIFY_SHOP; next(); });
  app.use('/api/jobs', require(protectedPath));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const fetchJob = async (jobId, body, shop = VERIFY_SHOP, action = 'verify') => {
    const path = base + '/api/jobs/' + jobId + (body === undefined ? '' : '/' + action);
    const response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-test-shop': shop },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json() };
  };
  try { await run({ctx, db, fetchJob}); }
  finally {
    await new Promise(resolve => server.close(resolve));
    if (previousRouter) require.cache[routerPath] = previousRouter; else delete require.cache[routerPath];
    if (previousProtected) require.cache[protectedPath] = previousProtected; else delete require.cache[protectedPath];
    ctx.restore();
  }
}

test('atomic Verify HTTP: retired second-write fault cannot occur; exact replay and conflict do not write', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId, request} = await prepareVerify(ctx);
    const original = copy(db.rows.get(jobId).payload);
    const start = db.updates.length;
    db.failOnUpdate(start + 2);

    const verified = await fetchJob(jobId, request);
    assert.equal(verified.status, 200);
    assert.equal(verified.body.status, 'VERIFIED');
    assert.equal(verified.body.estimateReady, true);
    assert.ok(verified.body.verifiedCase.fingerprint);
    assert.equal(db.updates.length, start + 1, 'exactly one database write');
    const attempted = db.updates[start];
    assert.deepEqual(attempted.filters, [
      {column:'job_id',value:jobId,kind:'eq'},
      {column:'payload->>revision',value:String(original.revision),kind:'eq'}
    ]);
    assert.equal(attempted.row.status, 'VERIFIED');
    assert.deepEqual(attempted.row.payload.verifiedCase, verified.body.verifiedCase);
    assert.deepEqual(attempted.row.payload.verification, verified.body.verification);
    const committed = copy(db.rows.get(jobId).payload);
    assert.equal(committed.revision, original.revision + 1);
    assert.equal(committed.unverifiedDiagnosis.supersededBy, 'VERIFIED_CASE');

    ctx.lifecycle.invalidateJobCache(jobId, VERIFY_SHOP); // replay after reload
    assert.deepEqual(await fetchJob(jobId, request), verified);
    for (const conflict of [
      {...request, conclusion:'Changed conclusion'},
      {...request, notes:'Changed notes'},
      {...request, evidenceTestIds:['foreign-test']},
      {...request, confirmedCause:'A different fault'},
      {...request, confirmed:false}
    ]) assert.equal((await fetchJob(jobId, conflict)).status, 409);
    assert.equal((await fetchJob(jobId, request, 'other_shop')).status, 404);
    assert.equal(db.updates.length, start + 1, 'replay and conflicts must never update');
    assert.deepEqual(db.rows.get(jobId).payload, committed);
  });
});

test('atomic Verify HTTP: failed single write leaves durable row and cached TESTING intact, retry succeeds', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId, request} = await prepareVerify(ctx);
    const before = copy(db.rows.get(jobId).payload);
    const start = db.updates.length;
    db.failNextWrite();
    const failed = await fetchJob(jobId, request);
    assert.equal(failed.status, 409);
    assert.match(failed.body.error, /Persistent job storage is unavailable/);
    assert.equal(db.updates.length, start + 1);
    assert.deepEqual(db.rows.get(jobId).payload, before);
    const read = await fetchJob(jobId);
    assert.equal(read.body.status, 'TESTING');
    assert.equal(read.body.job.verification, null);
    assert.equal(read.body.job.verifiedCase, undefined);
    assert.equal(read.body.job.revision, before.revision);
    assert.deepEqual(read.body.job.unverifiedDiagnosis, before.unverifiedDiagnosis);

    const retried = await fetchJob(jobId, request);
    assert.equal(retried.status, 200);
    assert.equal(retried.body.estimateReady, true);
    assert.equal(db.updates.length, start + 2);
    const committed = copy(db.rows.get(jobId).payload);
    assert.equal(committed.revision, before.revision + 1);
    assert.deepEqual(await fetchJob(jobId, request), retried);
    assert.equal(db.updates.length, start + 2);
    assert.deepEqual(db.rows.get(jobId).payload, committed);
  });
});

test('atomic Verify: failure building canonical case happens before any write', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    // The pre-existing canonical builder bounds the fault to 300 chars.
    // This selected test matches the full fault but cannot build a valid case.
    const {jobId, request} = await prepareVerify(ctx, 'a'.repeat(301));
    const before = copy(db.rows.get(jobId).payload);
    const start = db.updates.length;
    const rejected = await fetchJob(jobId, request);
    assert.equal(rejected.status, 409);
    assert.match(rejected.body.error, /same confirmed fault/);
    assert.equal(db.updates.length, start);
    assert.deepEqual(db.rows.get(jobId).payload, before);
    assert.equal((await fetchJob(jobId)).body.status, 'TESTING');
  });
});

function seedLegacyPartial(db, jobId, request) {
  const row = db.rows.get(jobId);
  // Legacy committed verification must be at or after its selected evidence.
  const verifiedAt = new Date(Math.max(Date.now(), ...row.payload.tests.map(t => Date.parse(t.recordedAt) || 0))).toISOString();
  row.payload = {
    ...row.payload,
    status: 'VERIFIED',
    revision: row.payload.revision + 1,
    verification: {...request, diagnosisRevision: row.payload.diagnosis.revision, verifiedAt},
    unverifiedDiagnosis: {...row.payload.unverifiedDiagnosis, supersededBy:'VERIFIED_CASE', supersededAt:verifiedAt},
    updatedAt: verifiedAt
  };
  delete row.payload.verifiedCase;
  row.status = 'VERIFIED';
  return copy(row.payload);
}

test('atomic Verify HTTP: recover the legacy partial row from original evidence only', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId, request} = await prepareVerify(ctx);
    const original = seedLegacyPartial(db, jobId, request);
    const start = db.updates.length;
    ctx.lifecycle.invalidateJobCache(jobId, VERIFY_SHOP);
    assert.equal((await fetchJob(jobId, {...request, notes:'overwrite original'})).status, 409);
    assert.deepEqual(db.rows.get(jobId).payload, original);
    assert.equal(db.updates.length, start);
    db.failNextWrite();
    assert.equal((await fetchJob(jobId, request)).status, 409);
    assert.deepEqual(db.rows.get(jobId).payload, original);

    const recovered = await fetchJob(jobId, request);
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.body.verification, original.verification);
    assert.equal(recovered.body.verifiedCase.verification.verifiedAt, original.verification.verifiedAt);
    assert.equal(db.rows.get(jobId).payload.revision, original.revision + 1);
    assert.equal(db.updates.length, start + 2);
    const committed = copy(db.rows.get(jobId).payload);
    assert.deepEqual(await fetchJob(jobId, request), recovered);
    assert.equal(db.updates.length, start + 2);
    assert.deepEqual(db.rows.get(jobId).payload, committed);
  });
});

test('atomic Verify: invalid legacy evidence or lineage fails closed, never repairs the row from caller input', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    for (const change of [
      row => {row.verification.diagnosisRevision += 1;},
      row => {row.verification.verifiedAt = 'invalid';},
      row => {row.tests[0].result = 'pending';},
      row => {row.tests[0].evidenceRole = 'SUPPORTS';},
      row => {row.tests[0].confirmedFault = 'Different fault';},
      row => {row.tests.push({...row.tests[0]});},
      row => {row.tests[0].recordedAt = new Date(Date.parse(row.verification.verifiedAt) + 60000).toISOString();},
      row => {row.tests = [];}
    ]) {
      const {jobId, request} = await prepareVerify(ctx);
      seedLegacyPartial(db, jobId, request);
      change(db.rows.get(jobId).payload);
      const original = copy(db.rows.get(jobId).payload);
      const start = db.updates.length;
      assert.equal((await fetchJob(jobId, request)).status, 409);
      assert.equal(db.updates.length, start);
      assert.deepEqual(db.rows.get(jobId).payload, original);
    }
  });
});

test('atomic Verify: committed but lost database response replays without another write', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId, request} = await prepareVerify(ctx);
    const start = db.updates.length;
    db.loseNextResponse();
    assert.equal((await fetchJob(jobId, request)).status, 409);
    const committed = copy(db.rows.get(jobId).payload);
    assert.equal(committed.status, 'VERIFIED');
    assert.ok(committed.verifiedCase.fingerprint);
    assert.equal(db.updates.length, start + 1);
    const replayed = await fetchJob(jobId, request);
    assert.equal(replayed.status, 200);
    assert.deepEqual(replayed.body.verifiedCase, committed.verifiedCase);
    assert.deepEqual(replayed.body.verification, committed.verification);
    assert.equal(db.updates.length, start + 1);
  });
});

test('atomic Verify: simultaneous identical requests converge on same committed result', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId, request} = await prepareVerify(ctx);
    const start = db.updates.length;
    const results = await Promise.all([
      ctx.lifecycle.verifyJob(jobId, request, VERIFY_SHOP),
      ctx.lifecycle.verifyJob(jobId, request, VERIFY_SHOP)
    ]);
    assert.deepEqual(results[0], results[1]);
    const committed = db.rows.get(jobId).payload;
    assert.equal(results[0].verifiedCase.fingerprint, committed.verifiedCase.fingerprint);
    // Both may attempt the same CAS; only one revision can commit.
    assert.ok(db.updates.length === start + 1 || db.updates.length === start + 2);
    assert.equal(committed.revision, db.updates[start].row.payload.revision);
    const before = db.updates.length;
    assert.equal((await fetchJob(jobId, request)).status, 200);
    assert.equal(db.updates.length, before);
  });
});

test('atomic Verify: replay reads durable truth, rejects unavailable or tampered case and later lifecycle', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId, request} = await prepareVerify(ctx);
    const verified = await fetchJob(jobId, request);
    assert.equal(verified.status, 200);
    const committed = copy(db.rows.get(jobId).payload);
    const start = db.updates.length;
    db.failNextRead();
    assert.equal((await fetchJob(jobId, request)).status, 409, 'read failure must not replay from cache');

    const row = db.rows.get(jobId);
    row.payload.verifiedCase.verification.notes = 'tampered';
    assert.equal((await fetchJob(jobId, request)).status, 409, 'cannot silently rebuild a corrupt existing case');
    row.payload = copy(committed);
    row.payload.diagnosis.revision += 1;
    assert.equal((await fetchJob(jobId, request)).status, 409, 'case cannot replay with newer diagnosis revision');
    row.payload = copy(committed);
    row.payload.status = 'ESTIMATED';
    row.payload.revision += 1;
    row.status = 'ESTIMATED';
    assert.equal((await fetchJob(jobId, request)).status, 409, 'stale cached VERIFIED cannot reopen advanced lifecycle');
    assert.equal(db.updates.length, start);
    assert.equal(db.rows.get(jobId).payload.status, 'ESTIMATED');
  });
});

test('atomic Verify: configured development database cannot disguise failed write as memory-only success', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId, request}=await prepareVerify(ctx);
    const before=copy(db.rows.get(jobId).payload);
    db.failNextWrite();
    assert.equal((await fetchJob(jobId,request)).status,409);
    assert.deepEqual(db.rows.get(jobId).payload,before);
    assert.equal((await fetchJob(jobId)).body.status,'TESTING');
  }, statefulSupabase(), false);
});

test('atomic Verify: protective preflight cannot reject a committed replay from stale TESTING cache', async () => {
  await withVerifyHttp(async ({ctx,db,fetchJob}) => {
    const {jobId,request}=await prepareVerify(ctx);
    const cached=await ctx.lifecycle.getJob(jobId,VERIFY_SHOP);
    assert.equal(cached.status,'TESTING');
    assert.equal(cached.tests.length,1);
    // A different instance added another confirmation and committed Verify.
    const row=db.rows.get(jobId);
    const verifiedAt=new Date().toISOString();
    const original={...request,evidenceTestIds:['verify-t1','verify-t2'],diagnosisRevision:row.payload.diagnosis.revision,verifiedAt};
    row.payload={
      ...row.payload,status:'VERIFIED',revision:row.payload.revision+2,verification:original,updatedAt:verifiedAt,
      tests:[...row.payload.tests,{...row.payload.tests[0],id:'verify-t2'}]
    };
    row.payload.verifiedCase=require('../src/core/evidence/verified.case').buildVerifiedCase(row.payload);
    row.status='VERIFIED';
    const committed=copy(row.payload);
    const start=db.updates.length;
    // Same normalized selection as a set, but order and duplicates differ.
    const replay=await fetchJob(jobId,{...request,evidenceTestIds:['verify-t2','verify-t1','verify-t2']});
    assert.equal(replay.status,200);
    assert.deepEqual(replay.body.verification,original);
    assert.deepEqual(replay.body.verifiedCase,committed.verifiedCase);
    assert.equal(db.updates.length,start);
    assert.deepEqual(db.rows.get(jobId).payload,committed);
  });
});

const RETRY_EVIDENCE = { id: 'retry-evidence', name: 'Voltage drop', result: '4.2 V measured',
  passed: false, units: 'V', notes: 'Under stationary load', evidenceRole: 'CONFIRMS', confirmedFault: 'Open circuit' };

test('single evidence HTTP: exact canonical replay preserves original timestamp, revision, roles and tenant scope', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const { jobId } = await prepareVerify(ctx);
    const send = (body, shop = VERIFY_SHOP) => fetchJob(jobId, body, shop, 'tests');
    const first = await send(RETRY_EVIDENCE);
    assert.equal(first.status, 201);
    const committed = copy(db.rows.get(jobId).payload);
    const writes = db.updates.length;
    const replay = await send({ ...RETRY_EVIDENCE, name: ' Voltage   drop ', evidenceRole: 'confirm' });
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.body.test, first.body.test);
    assert.deepEqual(db.rows.get(jobId).payload, committed);
    assert.equal(db.updates.length, writes);
    for (const changes of [{result:'4.3 V measured'}, {passed:true}, {units:'mV'}, {notes:'Other note'},
      {evidenceRole:'SUPPORTS'}, {confirmedFault:'Short circuit'}]) {
      assert.equal((await send({...RETRY_EVIDENCE, ...changes})).status, 409);
    }
    assert.equal((await send(RETRY_EVIDENCE, 'other_shop')).status, 404);
    assert.equal(db.updates.length, writes);
    assert.deepEqual(db.rows.get(jobId).payload, committed);
    assert.equal(committed.diagnosis.stale, true);
    assert.equal(committed.unverifiedDiagnosis.stale, true);
  });
});

test('single evidence HTTP: failed write does not append; committed lost response replays without another write', async () => {
  // S9: storage failures answer 503 (try again), not 409; the replay contract is unchanged.
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId} = await prepareVerify(ctx);
    const before = copy(db.rows.get(jobId).payload);
    const send = () => fetchJob(jobId, RETRY_EVIDENCE, VERIFY_SHOP, 'tests');
    db.failNextWrite();
    assert.equal((await send()).status, 503);
    assert.deepEqual(db.rows.get(jobId).payload, before);
    db.loseNextResponse();
    assert.equal((await send()).status, 503);
    const committed = copy(db.rows.get(jobId).payload);
    assert.equal(committed.revision, before.revision + 1);
    assert.equal(committed.tests.length, before.tests.length + 1);
    const writes = db.updates.length;
    const replay = await send();
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.body.test, committed.tests.at(-1));
    assert.equal(db.updates.length, writes);
    assert.deepEqual(db.rows.get(jobId).payload, committed);
    db.failNextRead();
    assert.equal((await send()).status, 503);
    assert.equal(db.updates.length, writes);
  }, statefulSupabase(), false);
});

test('single evidence simultaneous identical CAS requests converge; conflicting reuse rejects', async () => {
  await withVerifyHttp(async ({ctx, db}) => {
    const {jobId} = await prepareVerify(ctx);
    const before = db.rows.get(jobId).payload.revision;
    const save = body => ctx.lifecycle.addTest(jobId, body, VERIFY_SHOP);
    const [a,b] = await Promise.all([save(RETRY_EVIDENCE), save(RETRY_EVIDENCE)]);
    assert.deepEqual(a,b);
    assert.equal(db.rows.get(jobId).payload.revision, before+1);
    assert.equal(db.rows.get(jobId).payload.tests.filter(t => t.id === RETRY_EVIDENCE.id).length, 1);
    const results = await Promise.allSettled([
      save({...RETRY_EVIDENCE, id:'conflict-race'}),
      save({...RETRY_EVIDENCE, id:'conflict-race', result:'Different observation'})
    ]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.match(results.find(r => r.status === 'rejected').reason.message, /different content/);
    assert.equal(db.rows.get(jobId).payload.revision, before+2);
  });
});

test('single evidence refuses ambiguous legacy ids, malformed identity, and replay after Verify', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId, request} = await prepareVerify(ctx);
    const send = body => fetchJob(jobId, body, VERIFY_SHOP, 'tests');
    for (const id of ['', ' ', 5, {}, 'x'.repeat(161)]) {
      assert.equal((await send({...RETRY_EVIDENCE, id})).status, 409);
    }
    assert.equal((await send({...RETRY_EVIDENCE, evidenceId:'different'})).status, 409);
    const row = db.rows.get(jobId);
    const original = copy(row.payload);
    row.payload.tests.push(copy(row.payload.tests[0]));
    const writes = db.updates.length;
    const refused = await send(RETRY_EVIDENCE);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /ambiguous duplicate evidence ids/);
    assert.equal(db.updates.length, writes);
    row.payload = original;
    assert.equal((await fetchJob(jobId, request)).status, 200);
    assert.equal((await send({...RETRY_EVIDENCE,id:'verify-t1'})).status, 409);
    assert.equal(db.rows.get(jobId).payload.status, 'VERIFIED');
  });
});

test('single evidence without a client id remains a distinct observation on each save', async () => {
  const ctx = loadLifecycle(null);
  try {
    const job = await ctx.lifecycle.createJob(intake, VERIFY_SHOP);
    const {id, ...body} = RETRY_EVIDENCE;
    const a = await ctx.lifecycle.addTest(job.jobId, body, VERIFY_SHOP);
    const b = await ctx.lifecycle.addTest(job.jobId, body, VERIFY_SHOP);
    assert.notEqual(a.id,b.id);
    const stored = await ctx.lifecycle.getJob(job.jobId, VERIFY_SHOP);
    assert.equal(stored.tests.length,2);
  } finally {ctx.restore();}
});

test('customer decisions: configured write failure stays unchanged, lost committed reply replays read-only, fresh read failure closes', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db,false);
  const servicePath = require.resolve('../src/services/customer.estimate.center');
  const oldService = require.cache[servicePath];
  delete require.cache[servicePath];
  try {
    const {createEstimateOnlyLifecycle,createQuickEstimate,recordCustomerDecisionBatch} = require(servicePath);
    const shop = 'decision_shop';
    const job = await createEstimateOnlyLifecycle(intake,shop);
    await createQuickEstimate(job.jobId,{workItems:[{description:'First line',partsCost:50},{description:'Second line',partsCost:100}]},shop);
    const before = copy(db.rows.get(job.jobId).payload);
    const writes = db.updates.length;
    const raw = [{itemId:'LI-001',decision:'AUTHORIZED',note:'Approved quoted price'}];
    const save = (decisions=raw) => recordCustomerDecisionBatch(job.jobId,'QE-001',1,decisions,shop);
    await assert.rejects(save([...raw,{itemId:'LI-999',decision:'DECLINED'}]),/Unknown work-item ID/);
    assert.equal(db.updates.length,writes);
    db.failNextWrite();
    await assert.rejects(save(),err=>err.code==='PERSISTENCE_WRITE_FAILED');
    assert.deepEqual(db.rows.get(job.jobId).payload,before);
    assert.deepEqual(await ctx.lifecycle.getJob(job.jobId,shop),before);
    db.loseNextResponse();
    await assert.rejects(save(),err=>err.code==='PERSISTENCE_WRITE_FAILED');
    const committed = copy(db.rows.get(job.jobId).payload);
    assert.equal(committed.revision,before.revision+1);
    assert.equal(committed.customerEstimateCenter.quickEstimates[0].totals.authorized,50);
    assert.equal(committed.customerEstimateCenter.quickEstimates[0].workItems[0].decisionHistory.length,1);
    const after = db.updates.length;
    const replay = await save();
    assert.deepEqual(replay.estimate,committed.customerEstimateCenter.quickEstimates[0]);
    assert.equal(replay.appliedDecisions[0].changed,false);
    assert.equal(db.updates.length,after);
    assert.deepEqual(db.rows.get(job.jobId).payload,committed);
    db.failNextRead();
    await assert.rejects(save(),err=>err.code==='PERSISTENCE_READ_FAILED');
    assert.equal(db.updates.length,after);
    assert.equal(await recordCustomerDecisionBatch(job.jobId,'QE-001',1,raw,'other_shop'),null);
    assert.equal(db.updates.length,after);
  } finally {
    if (oldService) require.cache[servicePath]=oldService; else delete require.cache[servicePath];
    ctx.restore();
  }
});

test('customer decisions read a newly locked durable revision before replay, even when cache is stale', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db);
  const servicePath = require.resolve('../src/services/customer.estimate.center');
  const oldService = require.cache[servicePath];
  delete require.cache[servicePath];
  try {
    const {createEstimateOnlyLifecycle,createQuickEstimate,recordCustomerDecisionBatch} = require(servicePath);
    const shop = 'decision_shop';
    const job = await createEstimateOnlyLifecycle(intake,shop);
    await createQuickEstimate(job.jobId,{workItems:[{description:'Line',partsCost:50}]},shop);
    const raw = [{itemId:'LI-001',decision:'AUTHORIZED'}];
    await recordCustomerDecisionBatch(job.jobId,'QE-001',1,raw,shop);
    const row = db.rows.get(job.jobId);
    row.payload = {...row.payload,revision:row.payload.revision+1,workOrderCenter:{workOrders:[{sourceEstimate:{estimateId:'QE-001',revision:1}}]}};
    const locked = copy(row.payload);
    const writes = db.updates.length;
    await assert.rejects(recordCustomerDecisionBatch(job.jobId,'QE-001',1,raw,shop),err=>err.code==='WORK_ORDER_LOCKS_SOURCE_AUTHORIZATION');
    assert.equal(db.updates.length,writes);
    assert.deepEqual(db.rows.get(job.jobId).payload,locked);
  } finally {
    if (oldService) require.cache[servicePath]=oldService; else delete require.cache[servicePath];
    ctx.restore();
  }
});

test('S1: evidence and hold share a durable CAS; failed write and lost acknowledgement cannot split them', async () => {
  await withVerifyHttp(async ({ctx, db, fetchJob}) => {
    const {jobId} = await prepareVerify(ctx);
    const before = copy(db.rows.get(jobId).payload);
    const evidence = {id:'new-safety-evidence',name:'Stationary brake inspection',result:'Brake pedal sinks to floor',evidenceRole:'CONFIRMS',confirmedFault:'Brake hydraulic fault'};
    const save = () => fetchJob(jobId, evidence, VERIFY_SHOP, 'tests');
    db.failNextWrite();
    assert.equal((await save()).status,503);
    assert.deepEqual(db.rows.get(jobId).payload,before);
    db.loseNextResponse();
    const lost = await save();
    assert.equal(lost.status,503);
    assert.equal(lost.body.safetyDisposition,'DO_NOT_DRIVE');
    const committed = copy(db.rows.get(jobId).payload);
    assert.equal(committed.revision,before.revision+1);
    assert.equal(committed.tests.length,before.tests.length+1);
    assert.equal(committed.diagnosis.result.driveDisposition,'DO_NOT_DRIVE');
    assert.equal(committed.unverifiedDiagnosis.stale,true);
    const count = db.updates.length;
    const retry = await save();
    assert.equal(retry.status,201);
    assert.equal(retry.body.safetyDisposition,'DO_NOT_DRIVE');
    assert.equal(db.updates.length,count);
    assert.deepEqual(db.rows.get(jobId).payload,committed);
    const foreign = await fetchJob(jobId,evidence,'other_shop','tests');
    assert.equal(foreign.status,404);
    assert.equal(foreign.body.safetyDisposition,undefined);
  },statefulSupabase(),false);
});

test('S1: delayed initial diagnosis or failure cannot overwrite concurrently recorded critical evidence', async () => {
  const ctx = loadLifecycle(null);
  try {
    const job = await ctx.lifecycle.createJob(intake, VERIFY_SHOP);
    const options = {expectedRevision:job.revision};
    await ctx.lifecycle.addTest(job.jobId, {id:'critical',name:'Brake inspection',result:'Brake pedal sinks to floor'}, VERIFY_SHOP);
    const held = await ctx.lifecycle.getJob(job.jobId,VERIFY_SHOP);
    assert.equal(held.diagnosis.result.driveDisposition,'DO_NOT_DRIVE');
    await assert.rejects(ctx.lifecycle.recordDiagnosis(job.jobId,{primaryCause:'Ignition fault',probability:[]},null,VERIFY_SHOP,options),{code:'JOB_REVISION_CONFLICT'});
    await assert.rejects(ctx.lifecycle.recordDiagnosisFailure(job.jobId,'Provider capacity',VERIFY_SHOP,options),{code:'JOB_REVISION_CONFLICT'});
    assert.deepEqual(await ctx.lifecycle.getJob(job.jobId,VERIFY_SHOP),held);
  } finally {ctx.restore();}
});

test('S1 return-visit first durable insert carries the restriction from fresh prior state; no partial child or memory fallback',async()=>{
  const db=statefulSupabase();
  const ctx=loadLifecycle(db,false);
  try {
    const prior=await ctx.lifecycle.createJob(intake,VERIFY_SHOP);
    await ctx.lifecycle.addTest(prior.jobId,{id:'critical-prior',name:'Brake inspection',result:'Brake pedal sinks to floor'},VERIFY_SHOP);
    const stored=copy(db.rows.get(prior.jobId).payload);
    // A stale process cache must not be used to decide the prior restriction.
    global.__jobs[VERIFY_SHOP+'::'+prior.jobId]=copy(prior);
    assert.equal((await ctx.lifecycle.getJob(prior.jobId,VERIFY_SHOP)).diagnosis,null);
    const create=()=>ctx.lifecycle.createReturnVisit(prior.jobId,{},VERIFY_SHOP);
    db.failNextRead();
    await assert.rejects(create(),{code:'PERSISTENCE_READ_FAILED'});
    assert.equal(db.rows.size,1);
    db.failNextInsert();
    await assert.rejects(create(),{code:'PERSISTENCE_WRITE_FAILED'});
    assert.equal(db.rows.size,1);
    assert.equal(Object.keys(global.__jobs).length,1);
    const n=db.updates.length;
    db.loseNextInsertResponse();
    await assert.rejects(create(),{code:'PERSISTENCE_WRITE_FAILED'});
    assert.equal(db.rows.size,2);
    const child=[...db.rows.values()].map(row=>row.payload).find(j=>j.jobId!==prior.jobId);
    assert.equal(child.revision,1);
    assert.equal(child.relationship.priorLifecycleNumber,prior.jobId);
    assert.equal(child.diagnosis.result.driveDisposition,'DO_NOT_DRIVE');
    assert.equal(child.diagnosis.inheritedSafetyHold.sourceJobRevision,stored.revision);
    assert.equal(db.updates.length,n,'child is not patched in a second write');
    assert.deepEqual(db.rows.get(prior.jobId).payload,stored);
    assert.equal(await ctx.lifecycle.getJob(child.jobId,'other_shop',{fresh:true}),null);
  } finally {ctx.restore();}
});


test('B1 estimate job: initial insert is atomic and lost acknowledgement replays durable identity after cache loss', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db, false);
  const servicePath = require.resolve('../src/services/customer.estimate.center');
  const oldService = require.cache[servicePath];
  delete require.cache[servicePath];
  try {
    const { createEstimateOnlyLifecycle } = require(servicePath);
    const body = { ...intake, requestId:'stable-estimate-creation', requestedService:'Customer inspection',
      jobId:'untrusted-client-job-id', shopId:'untrusted-client-shop' };
    const shop = 'creation_shop';
    const create = () => createEstimateOnlyLifecycle(body, shop);
    db.failNextInsert();
    await assert.rejects(create(), error => error.code === 'PERSISTENCE_WRITE_FAILED');
    assert.equal(db.rows.size, 0);
    assert.equal(Object.keys(global.__jobs).length, 0);
    db.loseNextInsertResponse();
    await assert.rejects(create(), error => error.code === 'PERSISTENCE_WRITE_FAILED');
    assert.equal(db.rows.size, 1);
    const committed = copy([...db.rows.values()][0].payload);
    assert.equal(committed.revision, 1);
    assert.equal(committed.intake.estimateOnly, true);
    assert.equal(committed.intake.requestedService, 'Customer inspection');
    assert.equal(committed.shopId, shop);
    assert.notEqual(committed.jobId, body.jobId);
    assert.equal(db.updates.length, 0);
    assert.equal(Object.keys(global.__jobs).length, 0);
    global.__jobs = {};
    assert.deepEqual(await create(), committed);
    assert.equal(db.rows.size, 1);
    assert.equal(db.updates.length, 0);
    db.failNextRead();
    await assert.rejects(create(), error => error.code === 'PERSISTENCE_READ_FAILED');
    assert.equal(db.rows.size, 1);
    const foreign = await createEstimateOnlyLifecycle(body, 'other_shop');
    assert.notEqual(foreign.jobId, committed.jobId);
    assert.equal(foreign.shopId, 'other_shop');
    assert.equal(await ctx.lifecycle.getJob(committed.jobId, 'other_shop', {fresh:true}), null);
    assert.equal(db.rows.size, 2);
    assert.deepEqual(db.rows.get(committed.jobId).payload, committed);
    const parallel = { ...body, requestId: 'parallel-create' };
    const outcomes = await Promise.all([
      createEstimateOnlyLifecycle(parallel, shop),
      createEstimateOnlyLifecycle(parallel, shop)
    ]);
    assert.deepEqual(outcomes[0], outcomes[1]);
    assert.equal(db.rows.size, 3);
    assert.equal(db.updates.length, 0);
    const unkeyed = { ...intake, requestedService: 'Unkeyed control' };
    db.failNextInsert();
    await assert.rejects(createEstimateOnlyLifecycle(unkeyed, shop), error => error.code === 'PERSISTENCE_WRITE_FAILED');
    assert.equal(db.rows.size, 3);
    const ordinary = await createEstimateOnlyLifecycle(unkeyed, shop);
    assert.equal(ordinary.revision, 1);
    assert.equal(ordinary.intake.estimateOnly, true);
    assert.match(ordinary.jobId, /^SKSK-\d{8}-[0-9A-F]{6}$/);
    assert.equal(db.updates.length, 0);
  } finally {
    if (oldService) require.cache[servicePath] = oldService; else delete require.cache[servicePath];
    ctx.restore();
  }
});

test('B1 diagnostic creation: first keyed insert contains sanitized intake and reported hold; lost ack is read-only recovery',async()=>{
  const db=statefulSupabase(),ctx=loadLifecycle(db,false);
  try{
    const payload={...intake,customerStates:['Steady check engine light'],notes:['Brake pedal sinks to the floor'],obdCodes:['P0301'],requestId:'lost-diagnostic-insert'};
    db.failNextInsert();
    await assert.rejects(()=>ctx.lifecycle.createInitialDiagnosisJob(payload,'shop_a'),{code:'PERSISTENCE_WRITE_FAILED'});
    assert.equal(db.rows.size,0);assert.equal(Object.keys(global.__jobs).length,0);
    db.loseNextInsertResponse();
    await assert.rejects(()=>ctx.lifecycle.createInitialDiagnosisJob(payload,'shop_a'),{code:'PERSISTENCE_WRITE_FAILED'});
    assert.equal(db.rows.size,1);assert.equal(Object.keys(global.__jobs).length,0);
    const stored=[...db.rows.values()][0].payload;
    assert.equal(stored.revision,1);
    assert.equal(stored.creationRequest.kind,'INITIAL_DIAGNOSIS');
    assert.equal(stored.intake.obdCodes.length,0);
    assert.equal(stored.intake.dtcEvidence[0].code,'P0301');
    assert.equal(stored.diagnosis.result.driveDisposition,'DO_NOT_DRIVE');
    assert.equal(stored.diagnosis.result.primaryCause,'');
    assert.equal(stored.status,'TESTING');
    assert.equal(stored.verification,null);
    assert.ok(!JSON.stringify(stored).includes('lost-diagnostic-insert'));
    global.__jobs={};
    const retry=await ctx.lifecycle.createInitialDiagnosisJob(payload,'shop_a');
    assert.equal(retry.created,false);
    assert.equal(retry.job.jobId,stored.jobId);
    assert.equal(db.updates.length,0);assert.equal(db.rows.size,1);
    assert.deepEqual(db.rows.get(stored.jobId).payload,stored);
    db.failNextRead();
    await assert.rejects(()=>ctx.lifecycle.createInitialDiagnosisJob(payload,'shop_a'),{code:'PERSISTENCE_READ_FAILED'});
    assert.equal(db.rows.size,1);
  }finally{ctx.restore();}
});

test('B1 diagnostic creation: unique conflict arbitrates competing inserts; key is scoped to trusted shop and full intake',async()=>{
  const db=statefulSupabase(),ctx=loadLifecycle(db);
  try{
    const payload={...intake,symptoms:['rough idle'],requestId:'one-key',shopId:'foreign',jobId:'untrusted'};
    const results=await Promise.all([ctx.lifecycle.createInitialDiagnosisJob(payload,'shop_a'),ctx.lifecycle.createInitialDiagnosisJob(payload,'shop_a')]);
    assert.deepEqual(results.map(r=>r.created).sort(),[false,true]);
    assert.equal(results[0].job.jobId,results[1].job.jobId);
    assert.equal(db.rows.size,1);assert.equal(db.updates.length,0);
    const id=results[0].job.jobId;
    assert.match(id,/^SKSK-D-[0-9A-F]{32}$/);
    assert.equal(results[0].job.shopId,'shop_a');
    const other=await ctx.lifecycle.createInitialDiagnosisJob(payload,'shop_b');
    assert.notEqual(other.job.jobId,id);
    assert.equal(await ctx.lifecycle.getJob(id,'shop_b',{fresh:true}),null);
    await assert.rejects(()=>ctx.lifecycle.createInitialDiagnosisJob({...payload,notes:['different']},'shop_a'),{code:'DIAGNOSIS_CREATION_KEY_REUSED'});
    assert.equal(db.rows.size,2);assert.equal(db.updates.length,0);
  }finally{ctx.restore();}
});

test('B1 return visit: keyed first insert is atomic, a lost acknowledgement replays the durable child, and replay never writes', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db, false);
  try {
    const prior = await ctx.lifecycle.createJob(intake, VERIFY_SHOP);
    await ctx.lifecycle.addTest(prior.jobId, {id:'critical-prior',name:'Brake inspection',result:'Brake pedal sinks to floor'}, VERIFY_SHOP);
    const priorStored = copy(db.rows.get(prior.jobId).payload);
    const body = { requestId:'stable-return-visit', mileage:'101500', customerStates:['Customer returned'], jobId:'untrusted', shopId:'untrusted-shop' };
    const create = () => ctx.lifecycle.createReturnVisitResult(prior.jobId, body, VERIFY_SHOP);
    db.failNextInsert();
    await assert.rejects(create(), {code:'PERSISTENCE_WRITE_FAILED'});
    assert.equal(db.rows.size, 1);
    const n = db.updates.length;
    db.loseNextInsertResponse();
    await assert.rejects(create(), {code:'PERSISTENCE_WRITE_FAILED'});
    assert.equal(db.rows.size, 2);
    const committed = copy([...db.rows.values()].map(row => row.payload).find(j => j.jobId !== prior.jobId));
    assert.match(committed.jobId, /^SKSK-R-[0-9A-F]{32}$/);
    assert.equal(committed.revision, 1);
    assert.equal(committed.shopId, VERIFY_SHOP);
    assert.equal(committed.relationship.priorLifecycleNumber, prior.jobId);
    assert.equal(committed.diagnosis.result.driveDisposition, 'DO_NOT_DRIVE', 'inherited hold is in the first insert');
    assert.equal(committed.creationRequest.kind, 'RETURN_VISIT');
    assert.equal(JSON.stringify(committed).includes('stable-return-visit'), false, 'no raw key stored');
    global.__jobs = {};
    const replay = await create();
    assert.equal(replay.created, false);
    assert.deepEqual(copy(replay.job), committed);
    assert.equal(replay.lineageHeld, true);
    assert.equal(db.rows.size, 2);
    assert.equal(db.updates.length, n, 'neither creation nor replay patches a row');
    assert.deepEqual(db.rows.get(prior.jobId).payload, priorStored, 'parent never rewritten');
    const reordered = await ctx.lifecycle.createReturnVisitResult(prior.jobId,
      { customerStates:['Customer returned'], mileage:101500, idempotencyKey:'stable-return-visit' }, VERIFY_SHOP);
    assert.equal(reordered.created, false, 'alias, member order and odometer spelling replay');
    db.failNextRead();
    await assert.rejects(create(), {code:'PERSISTENCE_READ_FAILED'});
    assert.equal(db.rows.size, 2);
    assert.equal(await ctx.lifecycle.getJob(committed.jobId, 'other_shop', {fresh:true}), null);
    assert.equal(await ctx.lifecycle.createReturnVisitResult(prior.jobId, body, 'other_shop'), null, 'a foreign shop cannot reach the parent');
    const parallel = { ...body, requestId:'parallel-return-visit' };
    const outcomes = await Promise.all([
      ctx.lifecycle.createReturnVisitResult(prior.jobId, parallel, VERIFY_SHOP),
      ctx.lifecycle.createReturnVisitResult(prior.jobId, parallel, VERIFY_SHOP)
    ]);
    assert.deepEqual(outcomes.map(o => o.created).sort(), [false, true]);
    assert.deepEqual(copy(outcomes[0].job), copy(outcomes[1].job));
    assert.equal(db.rows.size, 3);
    assert.equal(db.updates.length, n);
  } finally {ctx.restore();}
});

test('B1 return visit: a reused key with another parent or intake conflicts without identity or writes; malformed keys reject before reads', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db, false);
  try {
    const prior = await ctx.lifecycle.createJob(intake, VERIFY_SHOP);
    const other = await ctx.lifecycle.createJob(intake, VERIFY_SHOP);
    const first = await ctx.lifecycle.createReturnVisitResult(prior.jobId, { requestId:'reuse-me', mileage:5 }, VERIFY_SHOP);
    assert.equal(first.created, true);
    assert.equal(first.lineageHeld, false);
    const size = db.rows.size, n = db.updates.length;
    for (const [parent, input] of [
      [other.jobId, { requestId:'reuse-me', mileage:5 }],
      [prior.jobId, { requestId:'reuse-me', mileage:6 }],
      [prior.jobId, { requestId:'reuse-me', mileage:5, customerStates:['New complaint'] }],
      [prior.jobId, { requestId:'reuse-me', mileage:5, obdCodes:['P0300'] }]
    ]) {
      await assert.rejects(ctx.lifecycle.createReturnVisitResult(parent, input, VERIFY_SHOP),
        error => error.code === 'RETURN_VISIT_KEY_REUSED' && error.statusCode === 409 && !String(error.message).includes(first.job.jobId));
    }
    assert.equal(db.rows.size, size);
    assert.equal(db.updates.length, n);
    for (const input of [{requestId:'a',idempotencyKey:'b'},{requestId:5},{requestId:''},{requestId:'a b'},{idempotencyKey:null},{requestId:'x'.repeat(161)}]) {
      await assert.rejects(ctx.lifecycle.createReturnVisitResult(prior.jobId, input, VERIFY_SHOP),
        error => error.code === 'INVALID_RETURN_VISIT_REQUEST_KEY' && error.statusCode === 400, JSON.stringify(input));
    }
    assert.equal(db.rows.size, size);
    const unkeyedA = await ctx.lifecycle.createReturnVisit(prior.jobId, {}, VERIFY_SHOP);
    const unkeyedB = await ctx.lifecycle.createReturnVisit(prior.jobId, {}, VERIFY_SHOP);
    assert.notEqual(unkeyedA.jobId, unkeyedB.jobId, 'unkeyed callers keep distinct creation');
    assert.match(unkeyedA.jobId, /^SKSK-\d{8}-[0-9A-F]{6}$/);
  } finally {ctx.restore();}
});

test('B1 return visit: replay reports a lineage hold recorded after the child was created, without writing it', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db, false);
  try {
    const prior = await ctx.lifecycle.createJob(intake, VERIFY_SHOP);
    const body = { requestId:'late-hold' };
    const first = await ctx.lifecycle.createReturnVisitResult(prior.jobId, body, VERIFY_SHOP);
    assert.equal(first.lineageHeld, false);
    assert.equal(first.job.diagnosis, null);
    await ctx.lifecycle.addTest(prior.jobId, {id:'late-critical',name:'Brake inspection',result:'Brake pedal sinks to floor'}, VERIFY_SHOP);
    const child = copy(db.rows.get(first.job.jobId).payload);
    const replay = await ctx.lifecycle.createReturnVisitResult(prior.jobId, body, VERIFY_SHOP);
    assert.equal(replay.created, false);
    assert.equal(replay.lineageHeld, true, 'replay is never clearer than the recorded lineage');
    assert.deepEqual(db.rows.get(first.job.jobId).payload, child, 'replay does not mutate the child');
  } finally {ctx.restore();}
});

// ---- PR-B tenant/truth boundary ----

test('PR-B: every save writes the server-resolved shop_id column; an unscoped job stays NULL, never a default shop', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db);
  try {
    const scoped = await ctx.lifecycle.createJob({ ...intake, shopId: 'attacker_shop' }, 'shop_a');
    assert.equal(db.rows.get(scoped.jobId).shop_id, 'shop_a');
    await ctx.lifecycle.patchJob(scoped.jobId, { notes: ['edit'] }, 'shop_a');
    assert.equal(db.rows.get(scoped.jobId).shop_id, 'shop_a');
    assert.equal(db.updates.at(-1).row.shop_id, 'shop_a');
    const unscoped = await ctx.lifecycle.createJob(intake, '');
    assert.equal(db.rows.get(unscoped.jobId).shop_id, null);
    const claimed = await ctx.lifecycle.createJob({ ...intake, shopId: 'shop_a' }, '');
    assert.equal(db.rows.get(claimed.jobId).shop_id, null, 'caller input never assigns ownership');
    assert.equal(claimed.shopId, '');
  } finally { ctx.restore(); }
});

test('PR-B cache ordering: a failed database write never reaches the cache, even where durability is not required', async () => {
  const db = statefulSupabase();
  const ctx = loadLifecycle(db, false);
  try {
    const job = await ctx.lifecycle.createJob(intake, 'shop_a');
    db.failNextWrite();
    await assert.rejects(() => ctx.lifecycle.patchJob(job.jobId, { status: 'TESTING' }, 'shop_a'), err => err.code === 'PERSISTENCE_WRITE_FAILED');
    const reread = await ctx.lifecycle.getJob(job.jobId, 'shop_a');
    assert.equal(reread.status, 'DIAGNOSING');
    assert.equal(reread.revision, 1);
    assert.equal(db.rows.get(job.jobId).payload.status, 'DIAGNOSING');
  } finally { ctx.restore(); }
});

test('PR-B VIN packet binding: a packet for another VIN never attaches; a VIN-less packet is stamped with the job VIN', async () => {
  const ctx = loadLifecycle(null);
  try {
    const result = { primaryCause: 'Cylinder 1 ignition coil failure', probability: [{ cause: 'Cylinder 1 ignition coil failure', likelihood: 60 }] };
    const job = await ctx.lifecycle.createJob({ ...intake, vin: '1FTFW1ET1EFA00001' }, 'shop_a');
    await assert.rejects(
      () => ctx.lifecycle.recordDiagnosis(job.jobId, result, null, 'shop_a', { evidencePacket: { schemaVersion: 2, vehicle: { vin: '1FTFW1ET1EFA00002' } } }),
      err => err.code === 'EVIDENCE_PACKET_VIN_MISMATCH' && err.statusCode === 409
    );
    assert.equal((await ctx.lifecycle.getJob(job.jobId, 'shop_a')).diagnosis, null, 'nothing recorded on mismatch');

    const noVinJob = await ctx.lifecycle.createJob(intake, 'shop_a');
    await assert.rejects(
      () => ctx.lifecycle.recordDiagnosis(noVinJob.jobId, result, null, 'shop_a', { evidencePacket: { schemaVersion: 2, vehicle: { vin: '1FTFW1ET1EFA00001' } } }),
      err => err.code === 'EVIDENCE_PACKET_VIN_MISMATCH'
    );

    const sameForm = await ctx.lifecycle.recordDiagnosis(job.jobId, result, null, 'shop_a', { evidencePacket: { schemaVersion: 2, vehicle: { vin: '1ftfw-1et1e-fa00001' } } });
    assert.equal(sameForm.diagnosis.evidencePacket.vehicle.vin, '1ftfw-1et1e-fa00001');

    const other = await ctx.lifecycle.createJob({ ...intake, vin: '1FTFW1ET1EFA00003' }, 'shop_a');
    const stamped = await ctx.lifecycle.recordDiagnosis(other.jobId, result, null, 'shop_a', { evidencePacket: { schemaVersion: 2, vehicle: { make: 'Ford' } } });
    assert.equal(stamped.diagnosis.evidencePacket.vehicle.vin, '1FTFW1ET1EFA00003');
    assert.equal(stamped.diagnosis.evidencePacket.vehicle.make, 'Ford');
  } finally { ctx.restore(); }
});
