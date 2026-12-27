'use strict';

// WF-004 Resume Job uses the existing shop-scoped GET /api/jobs/:id. This
// proves, over real HTTP with the production access middleware, that a shop
// key can resume only its own lifecycle and another shop's job id is a 404
// that reveals nothing about the job or its customer. Hermetic: in-memory job
// store, no Supabase client, no providers, loopback only.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const db = require('../src/db');

const ENV_KEYS = ['NODE_ENV', 'SKSK_SKIP_AUTH', 'SKSK_API_KEYS', 'SKSK_API_KEY', 'SKSK_SHOP_KEY_BINDINGS', 'SKSK_REQUIRE_PERSISTENCE', 'RENDER', 'IS_PULL_REQUEST'];

test('resume lookup: own shop reads its job; another shop and anonymous callers are rejected', async () => {
  const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const savedSupabase = db.supabase;
  const savedJobs = global.__jobs;
  db.supabase = null;
  global.__jobs = {};
  process.env.NODE_ENV = 'test';
  delete process.env.SKSK_SKIP_AUTH;
  delete process.env.SKSK_API_KEY;
  delete process.env.SKSK_REQUIRE_PERSISTENCE;
  delete process.env.RENDER;
  delete process.env.IS_PULL_REQUEST;
  process.env.SKSK_API_KEYS = 'resume-alpha-key,resume-beta-key';
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({ 'resume-alpha-key': 'shop_alpha', 'resume-beta-key': 'shop_beta' });

  const { requireApiAccess } = require('../src/middleware/api.access');
  const jobsRouter = require('../src/routes/jobs.protected');
  const { createJob } = require('../src/services/job.lifecycle');
  const app = express();
  app.use(express.json());
  app.use('/api/jobs', requireApiAccess, jobsRouter);
  const { diagnosisLifecycle } = require('../src/middleware/job.lifecycle.middleware');
  let admittedDiagnoses=0;
  app.use('/api/diagnose',requireApiAccess,diagnosisLifecycle);
  app.post('/api/diagnose',(req,res)=>{admittedDiagnoses++;return res.status(503).json({success:false,error:'Synthetic unavailable'});});
  const server = http.createServer(app);
  try {
    const job = await createJob({
      customer: { name: 'Alpha Customer', phone: '555-0199', email: 'alpha@example.test' },
      vehicle: { year: 2014, make: 'Ford', model: 'F-150' }, vin: '1FTFW1ET1EFA00001', symptoms: ['Cranks, no start']
    }, 'shop_alpha');

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/jobs/`;
    const call = async (id, key, extra = {}) => {
      const response = await fetch(base + encodeURIComponent(id), { headers: { Accept: 'application/json', ...(key ? { 'X-SKSK-API-Key': key } : {}), ...extra } });
      return { status: response.status, text: await response.text() };
    };

    const own = await call(job.jobId, 'resume-alpha-key');
    assert.equal(own.status, 200);
    const body = JSON.parse(own.text);
    assert.equal(body.job.jobId, job.jobId);
    assert.equal(body.job.shopId, 'shop_alpha');
    assert.equal(body.status, 'DIAGNOSING');

    const crossShop = await call(job.jobId, 'resume-beta-key');
    assert.equal(crossShop.status, 404, 'another shop cannot resume this lifecycle');
    assert.doesNotMatch(crossShop.text, /Alpha Customer|555-0199|alpha@example|1FTFW1ET1EFA00001|shop_alpha/);

    const overridden = await call(job.jobId, 'resume-beta-key', { 'x-tenant-id': 'shop_alpha' });
    assert.ok([403, 404].includes(overridden.status), 'a tenant header cannot borrow another shop scope');
    assert.doesNotMatch(overridden.text, /Alpha Customer|555-0199/);

    const anonymous = await call(job.jobId, null);
    assert.equal(anonymous.status, 401);
    assert.doesNotMatch(anonymous.text, /Alpha Customer/);

    const wrongKey = await call(job.jobId, 'not-a-shop-key');
    assert.equal(wrongKey.status, 401);

    // DOT-FIN-01: the new held-TESTING billing lane must retain shop scope
    // through the production access middleware on both creation and replay.
    const { recordDiagnosis, getJob } = require('../src/services/job.lifecycle');
    const held = await createJob({ customer: { name: 'Synthetic held shop alpha' }, vin: '1FTFW1ET1EFA00009' }, 'shop_alpha');
    await recordDiagnosis(held.jobId, {
      diagnosticStatus: 'SAFETY_TRIAGE_ONLY', diagnosisGenerated: false,
      driveDisposition: 'DO_NOT_DRIVE', safetyTriage: 'DETERMINISTIC',
      safetyAuthority: 'DETERMINISTIC_REPORTED_HOLD', safetyRisk: true,
      urgency: 'immediate', repairAuthorized: false, primaryCause: ''
    }, null, 'shop_alpha');
    const commercial = async (suffix, payload, key = 'resume-alpha-key') => {
      const response = await fetch(base + suffix, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', 'X-SKSK-API-Key': key },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
      });
      return { status: response.status, body: await response.json() };
    };
    const heldPath = held.jobId + '/unverified-diagnosis';
    const authorizedHold = await commercial(heldPath, {});
    assert.equal(authorizedHold.status, 409);
    assert.equal(authorizedHold.body.safetyDisposition, 'DO_NOT_DRIVE');
    const deniedHold = await commercial(heldPath, {}, 'resume-beta-key');
    assert.equal(deniedHold.status, 404);
    assert.equal(deniedHold.body.safetyDisposition, undefined);
    const batchHold = await commercial(held.jobId + '/tests/batch', {evidence:[]});
    assert.equal(batchHold.status, 200);
    assert.equal(batchHold.body.safetyDisposition, 'DO_NOT_DRIVE');
    const badBatch = await commercial(held.jobId + '/tests/batch', {evidence:[{id:'invalid'}]});
    assert.equal(badBatch.status, 409);
    assert.equal(badBatch.body.safetyDisposition, 'DO_NOT_DRIVE');
    const foreignBatch = await commercial(held.jobId + '/tests/batch', {evidence:[{id:'invalid'}]}, 'resume-beta-key');
    assert.equal(foreignBatch.body.safetyDisposition, undefined);
    const center = 'estimate-center/' + held.jobId;
    assert.equal((await commercial(center + '/quick', {
      basis: 'PRELIMINARY_INSPECTION', workItems: [{ description: 'Stationary inspection', partsCost: 35 }], taxRate: 7.25
    })).status, 201);
    assert.equal((await commercial(center + '/quick/QE-001/1/decisions', {
      decisions: [{ itemId: 'LI-001', decision: 'AUTHORIZED' }]
    })).status, 200);
    const work = await commercial(held.jobId + '/work-orders', { estimateId: 'QE-001', revision: 1, itemIds: ['LI-001'] });
    assert.equal(work.status, 201);
    const state = held.jobId + '/work-orders/' + work.body.workOrder.workOrderId + '/items/WOI-001/state';
    assert.equal((await commercial(state, { state: 'IN_PROGRESS' })).status, 200);
    assert.equal((await commercial(state, { state: 'COMPLETED', completionNote: 'Stationary inspection performed' })).status, 200);
    const invoicePath = held.jobId + '/final-invoice';
    const heldBefore = await getJob(held.jobId, 'shop_alpha');
    assert.equal((await commercial(invoicePath, {}, 'resume-beta-key')).status, 404);
    assert.deepEqual(await getJob(held.jobId, 'shop_alpha'), heldBefore);
    // Owner ruling Dec 23 2026: the final invoice is a release step, refused
    // until an audited clearance of the DO NOT DRIVE hold.
    assert.equal((await commercial(center)).body.finalInvoiceEligible, false);
    const refused = await commercial(invoicePath, {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'SAFETY_HOLD_ACTIVE');
    assert.deepEqual(await getJob(held.jobId, 'shop_alpha'), heldBefore);
    // Stride I1 (D2): a shared shop key cannot manage the code or clear a hold;
    // a signed-in owner/user does, at the service with a verified principal.
    assert.equal((await commercial('clearance-code', { code: 'alpha-clear-1', holder: 'Alpha manager' })).body.code, 'CLEARANCE_USER_REQUIRED');
    {
      const clearance = require('../src/services/hold.clearance');
      const owner = { type: 'supabase_user', id: 'user_alpha-owner', userId: 'alpha-owner', shopId: 'shop_alpha', shopRole: 'owner' };
      await clearance.setClearanceCode('shop_alpha', { code: 'alpha-clear-1', holder: 'Alpha manager' }, owner);
      await clearance.clearSafetyHold(held.jobId, 'shop_alpha', { code: 'alpha-clear-1', attestation: clearance.ATTESTATION,
        evidence: { correctiveAction: 'Stationary inspection and brake repair', verifiedResult: 'Pedal firm, no leak at 1000 psi' } }, owner);
    }
    assert.equal((await commercial(center)).body.finalInvoiceEligible, true);
    const billed = await commercial(invoicePath, {});
    assert.equal(billed.status, 201);
    assert.equal(billed.body.invoice.total, 37.54);
    const heldAfter = await getJob(held.jobId, 'shop_alpha');
    assert.equal(heldAfter.status, 'TESTING');
    assert.deepEqual(heldAfter.diagnosis, heldBefore.diagnosis);
    assert.equal((await commercial(invoicePath, undefined, 'resume-beta-key')).status, 404);
    assert.equal((await commercial(invoicePath, {}, 'resume-beta-key')).status, 404);
    assert.equal((await commercial(center, undefined, 'resume-beta-key')).status, 404);
    const alphaReplay = await commercial(invoicePath, {});
    assert.equal(alphaReplay.status, 200);
    assert.deepEqual(alphaReplay.body.invoice, billed.body.invoice);
    assert.deepEqual(await getJob(held.jobId, 'shop_alpha'), heldAfter);

    // Initial keyed Diagnose recovery uses the server-authenticated shop,
    // not the submitted job or shop identity, even on an error response.
    const createDiagnostic=async(key,extra={})=>{
      const response=await fetch(base.replace('/api/jobs/','/api/diagnose'),{
        method:'POST',headers:{'content-type':'application/json',...(key?{'X-SKSK-API-Key':key}:{})},
        body:JSON.stringify({requestId:'scoped-diagnosis-key',symptoms:['Rough idle'],...extra})
      });
      return {status:response.status,replayed:response.headers.get('idempotent-replayed'),body:await response.json()};
    };
    assert.equal((await createDiagnostic(null)).status,401);
    assert.equal(admittedDiagnoses,0);
    const diagnosticAlpha=await createDiagnostic('resume-alpha-key',{shopId:'shop_beta',jobId:job.jobId});
    assert.equal(diagnosticAlpha.status,503);
    assert.match(diagnosticAlpha.body.jobId,/^SKSK-D-/);
    const alphaId=diagnosticAlpha.body.jobId;
    assert.equal((await getJob(alphaId,'shop_alpha')).status,'DIAG_FAILED');
    assert.equal(await getJob(alphaId,'shop_beta'),null);
    // Stride R1: the same shop's same-key retry replays its terminal failure.
    const replayAlpha=await createDiagnostic('resume-alpha-key');
    assert.equal(replayAlpha.status,503);
    assert.equal(replayAlpha.replayed,'true');
    assert.equal(replayAlpha.body.jobId,alphaId);
    assert.deepEqual(replayAlpha.body,diagnosticAlpha.body);
    const diagnosticBeta=await createDiagnostic('resume-beta-key');
    assert.equal(diagnosticBeta.status,503);
    assert.notEqual(diagnosticBeta.body.jobId,alphaId);
    assert.equal((await call(alphaId,'resume-beta-key')).status,404);
    assert.equal(admittedDiagnoses,2);

  } finally {
    await new Promise(resolve => server.listening ? server.close(resolve) : resolve());
    db.supabase = savedSupabase;
    global.__jobs = savedJobs;
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
