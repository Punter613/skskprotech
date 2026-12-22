'use strict';

// GET /api/jobs/:id (Resume Job) must answer 503 when the job store read
// fails, not 404 "Job not found", and must still serve a cached job.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const dbPath = require.resolve('../src/db');
const lifecyclePath = require.resolve('../src/services/job.lifecycle');
const jobsPath = require.resolve('../src/routes/jobs');

function failingSupabase(state) {
  return {
    from() {
      const q = {
        select() { return q; },
        eq() { return q; },
        async maybeSingle() {
          if (state.fail) return { data: null, error: { message: 'simulated read outage' } };
          return { data: state.row || null, error: null };
        }
      };
      return q;
    }
  };
}

async function withServer(state, fn) {
  const saved = [dbPath, lifecyclePath, jobsPath].map((p) => require.cache[p]);
  const realDb = require(dbPath);
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: { ...realDb, supabase: failingSupabase(state), persistenceRequired: () => true, assertPersistenceConfigured: () => {} }
  };
  delete require.cache[lifecyclePath];
  delete require.cache[jobsPath];
  global.__jobs = {};
  const router = require(jobsPath);
  const app = express();
  app.use((req, _res, next) => { req.shopId = 'shop-a'; next(); });
  app.use('/api/jobs', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base, require(lifecyclePath)); } finally {
    await new Promise((r) => server.close(r));
    [dbPath, lifecyclePath, jobsPath].forEach((p, i) => { if (saved[i]) require.cache[p] = saved[i]; else delete require.cache[p]; });
    global.__jobs = {};
  }
}

test('Resume Job: DB read outage returns 503, not 404', async () => {
  await withServer({ fail: true }, async (base) => {
    const res = await fetch(`${base}/api/jobs/job-outage`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.match(body.error, /temporarily unavailable/);
  });
});

test('Resume Job: a job that truly does not exist is still 404', async () => {
  await withServer({ fail: false, row: null }, async (base) => {
    const res = await fetch(`${base}/api/jobs/job-missing`);
    assert.equal(res.status, 404);
  });
});

test('Resume Job: a stored job loads with 200', async () => {
  const payload = { jobId: 'job-ok', shopId: 'shop-a', status: 'INTAKE', revision: 1 };
  await withServer({ fail: false, row: { payload } }, async (base) => {
    const res = await fetch(`${base}/api/jobs/job-ok`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.job.jobId, 'job-ok');
  });
});

test('Resume Job: another shop\'s job reads as 404', async () => {
  const payload = { jobId: 'job-b', shopId: 'shop-b', status: 'INTAKE', revision: 1 };
  await withServer({ fail: false, row: { payload } }, async (base) => {
    const res = await fetch(`${base}/api/jobs/job-b`);
    assert.equal(res.status, 404);
  });
});

test('getJob without strict keeps the old null-on-error contract for other callers', async () => {
  await withServer({ fail: true }, async (_base, lifecycle) => {
    assert.equal(await lifecycle.getJob('job-x', 'shop-a'), null);
    await assert.rejects(lifecycle.getJob('job-x', 'shop-a', { strict: true }), { code: 'PERSISTENCE_READ_FAILED' });
  });
});
