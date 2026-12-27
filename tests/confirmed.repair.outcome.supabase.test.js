'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { canonicalVin } = require('../src/services/vin.canonical');

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  };
}

function dropCache(modulePath) {
  try { delete require.cache[require.resolve(modulePath)]; } catch (_) { /* not loaded yet */ }
}

// A small in-memory stand-in for the two tables record_job_outcome_event()
// and getJob()/getJobOutcomeEvents() touch, implementing just enough of the
// Supabase chainable query shape that the real code calls. The point is to
// actually exercise src/services/job.outcome.events.js and
// src/services/job.lifecycle.js's Supabase branches - the ones the memory
// tests in confirmed.repair.outcome.test.js never touch at all, which is
// exactly how the supersession-identity mismatch bug shipped unnoticed.
const FIXTURE_SHOP = 'shop-outcome-fixture';

function makeFakeSupabase() {
  const serviceJobs = new Map();
  const outcomeEvents = [];
  const feedbackExamples = new Map();

  let beforeRpc;
  let rpcFailure;
  let feedbackFailure;
  let beforeFeedback;
  const rpcCalls = [];
  function seedJob(jobId, payload) {
    serviceJobs.set(jobId, { status: payload.status, payload: { shopId: FIXTURE_SHOP, ...payload } });
  }
  function mutateStoredJob(jobId, patch) {
    const job = serviceJobs.get(jobId);
    job.payload = { ...job.payload, ...patch };
    job.status = job.payload.status;
  }

  const client = {
    async rpc(fnName, params) {
      rpcCalls.push({ fnName, params: { ...params } });
      if (fnName !== 'record_job_outcome_event_v2') {
        return { data: null, error: { message: `unknown rpc ${fnName}` } };
      }
      if (beforeRpc) { const hook = beforeRpc; beforeRpc = undefined; hook(); }
      if (rpcFailure) { const error = rpcFailure; rpcFailure = undefined; return { data: null, error }; }
      const job = serviceJobs.get(params.p_job_id);
      if (!job || !params.p_shop_id || job.payload.shopId !== params.p_shop_id) {
        return { data: null, error: { code: 'PT404', message: 'JOB_NOT_FOUND' } };
      }
      if (params.p_expected_revision !== (job.payload.revision ?? 0)) {
        return { data: null, error: { code: 'PT409', message: 'JOB_REVISION_CONFLICT' } };
      }

      const completableFrom = new Set(['VERIFIED', 'ESTIMATED', 'INVOICED']);
      const outcomeFrom = new Set(['REPAIR_COMPLETED', 'OUTCOME_CONFIRMED']);
      let nextStatus;
      if (params.p_event_type === 'REPAIR_COMPLETED') {
        if (!completableFrom.has(job.status)) {
          return { data: null, error: { message: `job is ${job.status}, cannot record REPAIR_COMPLETED` } };
        }
        nextStatus = 'REPAIR_COMPLETED';
      } else if (params.p_event_type === 'OUTCOME_RECORDED') {
        if (!outcomeFrom.has(job.status)) {
          return { data: null, error: { message: `job is ${job.status}, cannot record OUTCOME_RECORDED` } };
        }
        nextStatus = 'OUTCOME_CONFIRMED';
      } else {
        return { data: null, error: { message: `invalid event_type ${params.p_event_type}` } };
      }

      const row = {
        id: `evt_${outcomeEvents.length + 1}`,
        job_id: params.p_job_id,
        event_type: params.p_event_type,
        verified_case_fingerprint: params.p_verified_case_fingerprint,
        repair_resolution_fingerprint: params.p_repair_resolution_fingerprint,
        estimate_fingerprint: params.p_estimate_fingerprint,
        invoiced_estimate_fingerprint: params.p_invoiced_estimate_fingerprint,
        performed_repair: params.p_performed_repair,
        completion_event_fingerprint: params.p_completion_event_fingerprint,
        outcome: params.p_outcome,
        supersedes_event_fingerprint: params.p_supersedes_event_fingerprint,
        recorded_by: params.p_recorded_by,
        recorded_at: new Date(1755000000000 + outcomeEvents.length * 1000).toISOString(),
        schema_version: params.p_schema_version,
        fingerprint: params.p_fingerprint
      };
      outcomeEvents.push(row);

      // Mirrors the real RPC: status column AND embedded payload.status
      // move together, in the same "transaction" (here, the same call).
      job.status = nextStatus;
      job.payload = { ...job.payload, status: nextStatus, revision: params.p_expected_revision + 1 };

      return { data: row, error: null };
    },
    from(table) {
      if (table === 'job_outcome_events') {
        return {
          select: () => ({
            in: (_col, ids) => ({ limit: () => {
              const data = outcomeEvents.filter(r => ids.includes(r.job_id)).map(r => ({ ...r, verdict: r.outcome?.result, service_jobs: { shop_id: serviceJobs.get(r.job_id).payload.shopId, owner: serviceJobs.get(r.job_id).payload.shopId } }));
              return { data, count: data.length, error: null };
            } }),
            eq: (_col, jobId) => ({
              order: () => ({ data: outcomeEvents.filter(r => r.job_id === jobId).map(r => ({ ...r, service_jobs: { shop_id: serviceJobs.get(r.job_id).payload.shopId, owner: serviceJobs.get(r.job_id).payload.shopId } })), count: outcomeEvents.filter(r => r.job_id === jobId).length, error: null })
            })
          })
        };
      }
      if (table === 'service_jobs') {
        return {
          select: () => ({
            eq: (col, value) => {
              if (col === 'job_id') {
                return {
                  maybeSingle: () => {
                    const job = serviceJobs.get(value);
                    return { data: job ? { payload: job.payload } : null, error: null };
                  }
                };
              }
              // VIN-bound (vehicle_vin_canon) and Stride H1 vehicle-identity hold
              // lookups: one shop's jobs, narrowed by one column, paged by job_id.
              const read = (row, path) => {
                if (path === 'payload->>shopId') return row.payload?.shopId;
                if (path === 'payload->vehicle->>identifier') return row.payload?.vehicle?.identifier;
                if (path === 'vehicle_year') return Number(row.payload?.vehicle?.year) || null;
                // S-01: VIN-bound hold lookup reads the generated canonical column.
                if (path === 'vehicle_vin_canon') return canonicalVin(row.payload?.vehicle?.vin) || null;
                throw new Error('unexpected filter ' + path);
              };
              const filters = [[col, value]];
              const chain = {
                eq: (c, v) => { filters.push([c, v]); return chain; },
                gt: () => chain,
                order: () => ({
                  limit: () => ({
                    data: [...serviceJobs.values()]
                      .filter(row => filters.every(([c, v]) => read(row, c) === v))
                      .map(row => ({ job_id: row.payload.jobId, payload: row.payload })),
                    error: null
                  })
                })
              };
              return chain;
            }
          })
        };
      }
      if (table === 'feedback_examples') {
        return {
          upsert: async (row) => {
            if (beforeFeedback) { const hook = beforeFeedback; beforeFeedback = undefined; await hook(); }
            if (feedbackFailure) { const failure = feedbackFailure; feedbackFailure = undefined; if (failure.committed) feedbackExamples.set(row.id, row); return { error: failure.error }; }
            feedbackExamples.set(row.id, row);
            return { error: null };
          },
          select: () => ({
            order: () => ({
              order: () => ({
                limit: () => ({ data: [...feedbackExamples.values()], error: null })
              })
            })
          })
        };
      }
      throw new Error(`fake supabase: unhandled table ${table}`);
    }
  };

  return { client, seedJob, mutateStoredJob, rpcCalls, outcomeEvents, feedbackExamples, failNextFeedback(error, committed = false) { feedbackFailure = {error, committed}; }, beforeNextFeedback(fn) { beforeFeedback = fn; }, beforeNextRpc(fn) { beforeRpc = fn; }, failNextRpc(error) { rpcFailure = error; } };
}

function freshRequire(modulePath) {
  dropCache(modulePath);
  return require(modulePath);
}

async function withSupabaseBackedApp(fn) {
  const fixture = makeFakeSupabase();
  const { client, seedJob } = fixture;
  const unstubDb = stubModule('../src/db', { supabase: client });

  // Force every module in the chain to re-require '../db' now that it's
  // stubbed, instead of running on whatever (unstubbed, memory-mode)
  // copies earlier test files may have already cached.
  dropCache('../src/services/job.lifecycle');
  dropCache('../src/services/job.outcome.events');
  dropCache('../src/core/learning/feedback.supabase.adapter');
  dropCache('../src/core/learning');
  dropCache('../src/services/outcome.learning.projection');
  dropCache('../src/routes/jobs');
  dropCache('../src/routes/jobs.protected');

  const jobLifecycle = freshRequire('../src/services/job.lifecycle');
  freshRequire('../src/services/job.outcome.events');
  const jobsRouter = freshRequire('../src/routes/jobs.protected');

  const app = express();
  app.use(express.json());
  // Simulate the authenticated server-side context; body fields cannot set it.
  app.use((req, res, next) => { req.shopId = FIXTURE_SHOP; next(); });
  app.use('/api/jobs', jobsRouter);
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ success: false, error: err.message }));

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    await fn({ base, seedJob, jobLifecycle, ...fixture });
  } finally {
    server.close();
    unstubDb();
    dropCache('../src/services/job.lifecycle');
    dropCache('../src/services/job.outcome.events');
    dropCache('../src/core/learning/feedback.supabase.adapter');
    dropCache('../src/core/learning');
    dropCache('../src/services/outcome.learning.projection');
  dropCache('../src/routes/jobs');
    dropCache('../src/routes/jobs.protected');
  }
}

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  return { status: res.status, body: await res.json() };
}

async function get(base, path) {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: await res.json() };
}

const { verifiedJobPayload } = require('./fixtures/verified.outcome.job');

test('Supabase path: REPAIR_COMPLETED -> OUTCOME -> corrected OUTCOME -> reload resolves to the correction, not the original', async () => {
  await withSupabaseBackedApp(async ({ base, seedJob }) => {
    const jobId = 'SKSK-SUPABASE-OUTCOME-1';
    seedJob(jobId, verifiedJobPayload(jobId));

    const completed = await post(base, `/api/jobs/${jobId}/repair-completed`, { completedBy: 'brian' });
    assert.equal(completed.status, 201, JSON.stringify(completed.body));
    assert.equal(completed.body.status, 'REPAIR_COMPLETED');

    // Reload immediately after the write - proves DB status column, the
    // embedded payload.status, and what the route reports back all agree.
    const afterCompletion = await get(base, `/api/jobs/${jobId}`);
    assert.equal(afterCompletion.body.status, 'REPAIR_COMPLETED');

    const wrong = await post(base, `/api/jobs/${jobId}/outcome`, { result: 'wrong', symptomResolved: false, recordedBy: 'brian' });
    assert.equal(wrong.status, 201, JSON.stringify(wrong.body));
    assert.equal(wrong.body.status, 'OUTCOME_CONFIRMED');

    const corrected = await post(base, `/api/jobs/${jobId}/outcome`, {
      result: 'correct',
      symptomResolved: true,
      recordedBy: 'brian',
      supersedesEventFingerprint: wrong.body.event.fingerprint
    });
    assert.equal(corrected.status, 201, JSON.stringify(corrected.body));
    assert.equal(corrected.body.event.supersedesEventFingerprint, wrong.body.event.fingerprint);

    const events = await get(base, `/api/jobs/${jobId}/outcome-events`);
    assert.equal(events.body.events.length, 3);
    // Round-tripped through the fake DB's row shape (snake_case columns ->
    // fromRow()) - this is exactly where the old bug lived: supersession
    // read back as a UUID-shaped value instead of the fingerprint that was
    // actually written, which would silently break this exact check.
    const reloadedCorrection = events.body.events.find(e => e.fingerprint === corrected.body.event.fingerprint);
    assert.equal(reloadedCorrection.supersedesEventFingerprint, wrong.body.event.fingerprint);

    const final = await get(base, `/api/jobs/${jobId}`);
    assert.equal(final.body.status, 'OUTCOME_CONFIRMED');
  });
});

test('Supabase path: outcome ingestion reaches the learning corpus, and a correction supersedes the earlier trusted example', async () => {
  await withSupabaseBackedApp(async ({ base, seedJob }) => {
    const jobId = 'SKSK-SUPABASE-OUTCOME-2';
    seedJob(jobId, verifiedJobPayload(jobId));

    await post(base, `/api/jobs/${jobId}/repair-completed`, { completedBy: 'brian' });
    const wrong = await post(base, `/api/jobs/${jobId}/outcome`, { result: 'wrong', symptomResolved: false, recordedBy: 'brian' });
    assert.equal(wrong.body.learningIngested, true, wrong.body.learningError);

    const corrected = await post(base, `/api/jobs/${jobId}/outcome`, {
      result: 'correct',
      symptomResolved: true,
      recordedBy: 'brian',
      supersedesEventFingerprint: wrong.body.event.fingerprint
    });
    assert.equal(corrected.body.learningIngested, true, corrected.body.learningError);

    const { feedbackLoop } = require('../src/core/learning');
    const dataset = await feedbackLoop.getTrainingDataset();
    const forThisJob = dataset.filter(e => e.requestId === jobId);
    // Both the WRONG and the CORRECT example were recorded (append-only),
    // but only one should still be considered trusted for training - the
    // correction, not the superseded original.
    assert.equal(forThisJob.length, 1);
    assert.equal(forThisJob[0].mechanicAssessment.diagnosisCorrect, 'correct');
  });
});

test('outcome HTTP writes send trusted scope and original revision, then reject stale durable snapshot', async () => {
  await withSupabaseBackedApp(async ({ base, seedJob, beforeNextRpc, mutateStoredJob, rpcCalls, outcomeEvents }) => {
    const jobId = 'DB013-STALE-OUTCOME';
    seedJob(jobId, { ...verifiedJobPayload(jobId), revision: 7 });
    beforeNextRpc(() => mutateStoredJob(jobId, { revision: 8 }));
    const rejected = await post(base, `/api/jobs/${jobId}/repair-completed`, {
      completedBy: 'mechanic', shopId: 'foreign-shop', expectedRevision: 8
    });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, 'JOB_REVISION_CONFLICT');
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].fnName, 'record_job_outcome_event_v2');
    assert.equal(rpcCalls[0].params.p_shop_id, FIXTURE_SHOP);
    assert.equal(rpcCalls[0].params.p_expected_revision, 7);
    assert.equal(outcomeEvents.length, 0);
    const reloaded = await get(base, `/api/jobs/${jobId}`);
    assert.equal(reloaded.body.job.revision, 8);
    const completed = await post(base, `/api/jobs/${jobId}/repair-completed`, { completedBy: 'mechanic' });
    assert.equal(completed.status, 201, JSON.stringify(completed.body));
    assert.equal(rpcCalls[1].params.p_expected_revision, 8);
    assert.equal(outcomeEvents.length, 1);
  });
});

test('outcome HTTP writes deny a tenant reassigned after cache read; never expose DB details or use legacy fallback', async () => {
  await withSupabaseBackedApp(async ({ base, seedJob, beforeNextRpc, mutateStoredJob, failNextRpc, rpcCalls, outcomeEvents }) => {
    const jobId = 'DB013-TENANT-DRIFT';
    seedJob(jobId, { ...verifiedJobPayload(jobId), revision: 3 });
    beforeNextRpc(() => mutateStoredJob(jobId, { shopId: 'foreign-shop' }));
    const denied = await post(base, `/api/jobs/${jobId}/repair-completed`, {});
    assert.equal(denied.status, 404);
    assert.equal(denied.body.error, 'Job not found');
    assert.equal(outcomeEvents.length, 0);
    assert.equal((await get(base, `/api/jobs/${jobId}`)).status, 404);
    const second = 'DB013-MISSING-V2';
    seedJob(second, { ...verifiedJobPayload(second), revision: 4 });
    failNextRpc({ code: 'PGRST202', message: 'internal schema detail must not escape' });
    const unavailable = await post(base, `/api/jobs/${second}/repair-completed`, {});
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.error, 'Persistent outcome storage is unavailable');
    assert.equal(unavailable.body.code, 'PERSISTENCE_WRITE_FAILED');
    assert.equal(outcomeEvents.length, 0);
    assert.equal(rpcCalls.length, 2);
    assert.ok(rpcCalls.every(call => call.fnName === 'record_job_outcome_event_v2'));
  });
});

test('D27-01: rejected learning correction may not report ingestion or preserve old positive training evidence', async () => {
  await withSupabaseBackedApp(async ({base,seedJob,failNextFeedback,feedbackExamples}) => {
    const jobId='D27-01-REJECTED-PROJECTION';
    const payload=verifiedJobPayload(jobId);
    payload.vehicle={...payload.vehicle,identifier:'SHOPPRIVATE123'};
    seedJob(jobId,payload);
    assert.equal((await post(base,`/api/jobs/${jobId}/repair-completed`,{completedBy:'fixture'})).status,201);
    const original=await post(base,`/api/jobs/${jobId}/outcome`,{result:'CORRECT',symptomResolved:true,recordedBy:'fixture'});
    assert.equal(original.body.learningIngested,true);
    failNextFeedback({message:'fixture projection rejection — simulated private detail'});
    const corrected=await post(base,`/api/jobs/${jobId}/outcome`,{result:'WRONG',symptomResolved:false,recordedBy:'fixture',supersedesEventFingerprint:original.body.event.fingerprint});
    const events=(await get(base,`/api/jobs/${jobId}/outcome-events`)).body.events;
    const { feedbackLoop }=require('../src/core/learning');
    const dataset=(await feedbackLoop.getTrainingDataset()).filter(e=>e.requestId===jobId);
    console.log('D27_01_OBSERVED',JSON.stringify({http:corrected.status,learningIngested:corrected.body.learningIngested,latestOutcome:events.at(-1).outcome.result,storedExamples:feedbackExamples.size,datasetVerdict:dataset[0]?.mechanicAssessment?.diagnosisCorrect||null}));
    assert.equal(corrected.status,201);
    assert.equal(events.at(-1).outcome.result,'WRONG');
    assert.equal(corrected.body.learningIngested,false);
    assert.equal(dataset.length,0);
    assert.equal(corrected.body.learningStatus,'PENDING');
    assert.equal(JSON.stringify(corrected.body).includes('simulated private detail'),false);
    // New adapter/loop instance, same durable store: no process-local retry state.
    const Loop = require('../src/core/learning/mechanic.feedback.loop');
    const Adapter = require('../src/core/learning/feedback.supabase.adapter');
    const restarted = new Loop(new Adapter());
    assert.equal((await restarted.getTrainingDataset()).length,0);
    const scope = { sourceEventFingerprint: corrected.body.event.fingerprint };
    seedJob('foreign-outcome', {...verifiedJobPayload('foreign-outcome'), shopId:'other-shop'});
    assert.equal((await post(base, '/api/jobs/foreign-outcome/outcome-learning/reconcile',scope)).status,404);
    assert.equal((await post(base, '/api/jobs/'+jobId+'/outcome-learning/reconcile',{})).status,400);
    assert.equal((await post(base, '/api/jobs/'+jobId+'/outcome-learning/reconcile', { sourceEventFingerprint: original.body.event.fingerprint })).status,409);
    const retry = await post(base, '/api/jobs/'+jobId+'/outcome-learning/reconcile',scope);
    assert.equal(retry.status,200);
    assert.equal(retry.body.learningStatus,'CURRENT');
    assert.equal((await restarted.getTrainingDataset())[0].mechanicAssessment.diagnosisCorrect,'wrong');
    assert.equal((await post(base, '/api/jobs/'+jobId+'/outcome-learning/reconcile',scope)).status,200);
    assert.equal(feedbackExamples.size,2);
    assert.ok([...feedbackExamples.values()].every(row=>!('identifier' in row.labels.vehicle)));
    assert.equal((await get(base, '/api/jobs/'+jobId+'/outcome-events')).body.events.length,3);
  });
});

test('D27-01: lost committed projection response is pending, retry is idempotent; rejected positive correction does not resurrect old negative', async () => {
  await withSupabaseBackedApp(async ({base,seedJob,failNextFeedback,feedbackExamples}) => {
    const id='D27-01-LOST-RESPONSE';
    seedJob(id,verifiedJobPayload(id));
    const path='/api/jobs/'+id;
    assert.equal((await post(base,path+'/repair-completed',{completedBy:'fixture'})).status,201);
    failNextFeedback({message:'lost response'},true);
    const wrong=await post(base,path+'/outcome',{result:'WRONG',symptomResolved:false});
    assert.equal(wrong.status,201);
    assert.equal(wrong.body.learningStatus,'PENDING');
    assert.equal(feedbackExamples.size,1);
    const retry=await post(base,path+'/outcome-learning/reconcile',{sourceEventFingerprint:wrong.body.event.fingerprint});
    assert.equal(retry.status,200);
    assert.equal(feedbackExamples.size,1);
    failNextFeedback({message:'rejected'});
    const correct=await post(base,path+'/outcome',{result:'CORRECT',symptomResolved:true,supersedesEventFingerprint:wrong.body.event.fingerprint});
    assert.equal(correct.status,201);
    assert.equal(correct.body.learningStatus,'PENDING');
    const {feedbackLoop}=require('../src/core/learning');
    assert.equal((await feedbackLoop.getTrainingDataset()).length,0);
    assert.equal((await post(base,path+'/outcome-learning/reconcile',{sourceEventFingerprint:correct.body.event.fingerprint})).status,200);
    assert.equal((await feedbackLoop.getTrainingDataset())[0].mechanicAssessment.diagnosisCorrect,'correct');
    assert.equal(feedbackExamples.size,2);
  });
});

test('D27-01: late older projection cannot overtake a newer correction', async () => {
  await withSupabaseBackedApp(async ({base,seedJob,beforeNextFeedback,feedbackExamples,outcomeEvents}) => {
    const id='D27-01-CONCURRENT'; const path='/api/jobs/'+id;
    seedJob(id,verifiedJobPayload(id));
    assert.equal((await post(base,path+'/repair-completed',{completedBy:'fixture'})).status,201);
    let enter, release;
    const entered=new Promise(resolve=>{enter=resolve;});
    const deferred=new Promise(resolve=>{release=resolve;});
    beforeNextFeedback(async()=>{enter(); await deferred;});
    const original=post(base,path+'/outcome',{result:'CORRECT',symptomResolved:true});
    try {
      await entered;
      const fingerprint=outcomeEvents.at(-1).fingerprint;
      const corrected=await post(base,path+'/outcome',{result:'WRONG',symptomResolved:false,supersedesEventFingerprint:fingerprint});
      assert.equal(corrected.status,201);
      assert.equal(corrected.body.learningStatus,'CURRENT');
    } finally { release(); }
    const old=await original;
    assert.equal(old.status,201);
    assert.equal(old.body.learningIngested,false);
    assert.equal(old.body.learningStatus,'SUPERSEDED');
    assert.equal(feedbackExamples.size,2);
    const {feedbackLoop}=require('../src/core/learning');
    assert.equal((await feedbackLoop.getTrainingDataset())[0].mechanicAssessment.diagnosisCorrect,'wrong');
  });
});
