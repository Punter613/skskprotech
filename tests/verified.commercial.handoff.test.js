'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildVerifiedCase } = require('../src/core/evidence/verified.case');
const { buildVerifiedEstimateSnapshot } = require('../src/core/evidence/verified.estimate.snapshot');
const { buildVerifiedRepairResolution, calculateEstimateTotals } = require('../src/core/evidence/verified.repair.resolution');
const { createJob, patchJob, getJob } = require('../src/services/job.lifecycle');
const { handoffVerifiedEstimate } = require('../src/services/customer.estimate.center');

function resetJobs(){ global.__jobs = {}; }

async function seededVerifiedEstimate({ hours = 2, rate = 100, partsCost = 200, rustMultiplier = 1, overrides = {} } = {}){
  const job = await createJob({ customer:{name:'Acceptance Customer'}, vehicle:{year:2008,make:'Kia',model:'Sorento'}, vin:'KNDJC733985000001' }); // release needs a VIN (owner ruling Dec 23 2026)
  const packet={schemaVersion:1,stage:'DIAGNOSE',vehicle:job.vehicle,observations:{customer:['clunk'],mechanic:[],completedWork:[]},dtcs:[],measurements:{trust:'TRUSTED_PRE_TAG_INPUT',values:{}},deterministic:{vehicleProfile:{rustMultiplier}},evidence:{oem:[],tsbs:[],sources:[],available:false},contradictions:[]};
  const verifiedCase=buildVerifiedCase({jobId:job.jobId,status:'VERIFIED',vehicle:job.vehicle,diagnosis:{result:{primaryCause:'Engine mount failure',probability:[]},evidencePacket:packet,revision:1},tests:[{id:'T1',name:'mount load test',result:'excessive movement',evidenceRole:'CONFIRMS',confirmedFault:'Engine mount failure'}],verification:{confirmed:true,confirmedCause:'Engine mount failure',conclusion:'Physical movement isolated to mount',evidenceTestIds:['T1'],diagnosisRevision:1,verifiedAt:new Date().toISOString()}});
  const repairResolution = buildVerifiedRepairResolution({
    verifiedCase, laborRate: rate, laborRateSource:'MECHANIC_INPUT',
    laborHours: hours, partsCost
  });
  const totals = calculateEstimateTotals({
    estimatedHours: repairResolution.labor.hours, laborRate: repairResolution.labor.hourlyRate,
    partsCost: repairResolution.partsTotal, rustMultiplier
  });
  const estimate=buildVerifiedEstimateSnapshot({...job,verifiedCase},{
    diagnosis:'Verified fault: Engine mount failure',priority:'high',estimatedHours:repairResolution.labor.hours,
    ...totals, rustAdjustment:{applied:rustMultiplier>1,multiplier:rustMultiplier,source:'VERIFIED_CASE'},
    repairResolution, ...overrides
  });
  await patchJob(job.jobId,{status:'TESTING'});
  await patchJob(job.jobId,{status:'VERIFIED',verifiedCase});
  await patchJob(job.jobId,{status:'ESTIMATED',estimate});
  return getJob(job.jobId);
}

test.beforeEach(resetJobs);

test('canonical verified estimate hands off once to customer authorization without losing truth fingerprints', async()=>{
  const job=await seededVerifiedEstimate();
  const first=await handoffVerifiedEstimate(job.jobId);
  const second=await handoffVerifiedEstimate(job.jobId);
  assert.equal(first.created,true); assert.equal(second.created,false);
  assert.equal(first.estimate.basis,'VERIFIED_REPAIR');
  assert.equal(first.estimate.sourceVerifiedEstimateFingerprint,job.estimate.fingerprint);
  assert.equal(first.estimate.verifiedCaseFingerprint,job.verifiedCase.fingerprint);
  assert.equal(first.estimate.workItems[0].decision,'PROPOSED');
  assert.equal(first.estimate.totals.identified,400);
  assert.equal((await getJob(job.jobId)).customerEstimateCenter.quickEstimates.length,1);
});

test('main lifecycle UI cannot directly build legacy invoice and routes into authorization center',()=>{
  const lifecycle=fs.readFileSync(path.join(__dirname,'..','public','lifecycle.html'),'utf8');
  const center=fs.readFileSync(path.join(__dirname,'..','public','estimate-center.html'),'utf8');
  assert.doesNotMatch(lifecycle,/post\('\/api\/invoice\/build'/);
  assert.match(lifecycle,/from-verified-estimate/);
  assert.match(lifecycle,/A verified estimate is not permission to perform or bill work/);
  assert.match(center,/URLSearchParams\(window\.location\.search\)\.get\('job'\)/);
});

test('verified rust-adjusted labor and total survive authorization, Work Order, and Final Invoice without repricing', async () => {
  const { recordCustomerDecisions } = require('../src/services/customer.estimate.center');
  const { createWorkOrder, updateWorkItemState } = require('../src/services/work.order');
  const { createFinalInvoice } = require('../src/services/final.work.invoice');
  const job = await seededVerifiedEstimate({ rustMultiplier: 1.25 });
  assert.equal(job.estimate.laborCost, 250);
  assert.equal(job.estimate.total, 450);
  const { estimate } = await handoffVerifiedEstimate(job.jobId);
  const line = estimate.workItems[0];
  assert.equal(line.laborRate, 100);
  assert.equal(line.laborHours, 2);
  assert.equal(line.laborCost, 250);
  assert.equal(line.partsCost, 200);
  assert.equal(line.estimatedTotal, 450);
  assert.equal(line.tax, 0);
  assert.match(line.notes, /rust.*1\.25/i);
  assert.deepEqual(estimate.totals, { parts: 200, labor: 250, shopSupplies: 0, tax: 0,
    identified: 450, authorized: 0, deferred: 0, declined: 0 });
  const authorized = await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision,
    [{ itemId: line.itemId, decision: 'AUTHORIZED' }]);
  assert.equal(authorized.totals.authorized, 450);
  const { workOrder } = await createWorkOrder(job.jobId, { estimateId: estimate.estimateId, revision: estimate.revision });
  assert.equal(workOrder.workItems[0].pricingSnapshot.laborCost, 250);
  assert.equal(workOrder.totals.authorizedPlanned, 450);
  await updateWorkItemState(job.jobId, workOrder.workOrderId, 'WOI-001', { state:'IN_PROGRESS' });
  await updateWorkItemState(job.jobId, workOrder.workOrderId, 'WOI-001', { state:'COMPLETED', completionNote:'Synthetic completion' });
  const { invoice } = await createFinalInvoice(job.jobId);
  assert.equal(invoice.totals.labor, 250);
  assert.equal(invoice.total, 450);
  assert.equal((await getJob(job.jobId)).status, 'INVOICED');
  assert.deepEqual((await getJob(job.jobId)).estimate, job.estimate);
  const replay = await handoffVerifiedEstimate(job.jobId);
  assert.equal(replay.created, false);
  assert.deepEqual(replay.estimate, authorized);
});

test('verified handoff preserves fractional cent-rounded labor and valid explicit zero prices', async () => {
  for (const fixture of [
    { hours: 2.25, rate: 1.01, partsCost: 0.15, rustMultiplier: 1.15, labor: 2.61, total: 2.76 },
    { hours: 0, rate: 0, partsCost: 0, rustMultiplier: 1.25, labor: 0, total: 0 }
  ]) {
    const job = await seededVerifiedEstimate(fixture);
    const { estimate } = await handoffVerifiedEstimate(job.jobId);
    assert.equal(estimate.workItems[0].laborHours, fixture.hours);
    assert.equal(estimate.workItems[0].laborRate, fixture.rate);
    assert.equal(estimate.workItems[0].laborCost, fixture.labor);
    assert.equal(estimate.totals.identified, fixture.total);
    assert.equal(estimate.totals.tax, 0);
  }
});

test('verified handoff refuses semantically inconsistent but fingerprint-valid prices before persistence', async () => {
  for (const overrides of [
    { total: 0 }, { total: undefined }, { total: '400' }, { laborCost: undefined },
    { laborCost: null }, { laborCost: -1 }, { laborCost: 200.001 },
    { partsCost: 199, total: 399 }, { estimatedHours: 3 }, { laborCost: 1e100, total: 1e100 }
  ]) {
    const job = await seededVerifiedEstimate({ overrides });
    const before = await getJob(job.jobId);
    await assert.rejects(handoffVerifiedEstimate(job.jobId), /verified estimate pricing snapshot/i);
    assert.deepEqual(await getJob(job.jobId), before);
  }
});

test('verified handoff does not rewrite a historical existing authorization document on replay', async () => {
  const { buildQuickEstimate } = require('../src/services/customer.estimate.center');
  const job = await seededVerifiedEstimate({ rustMultiplier: 1.25 });
  const historical = buildQuickEstimate(job, { basis:'VERIFIED_REPAIR', laborRate:100,
    workItems:[{ description:'Historical unadjusted quote',laborHours:2,partsCost:200 }] });
  historical.sourceVerifiedEstimateFingerprint = job.estimate.fingerprint;
  historical.verifiedCaseFingerprint = job.verifiedCase.fingerprint;
  historical.repairResolutionFingerprint = job.estimate.repairResolutionFingerprint;
  await patchJob(job.jobId, { customerEstimateCenter:{quickEstimates:[historical]} });
  const before = await getJob(job.jobId);
  const replay = await handoffVerifiedEstimate(job.jobId);
  assert.equal(replay.created,false);
  assert.deepEqual(replay.estimate,historical);
  assert.deepEqual(await getJob(job.jobId),before);
});

test('ordinary Quick Estimate input cannot supply a trusted price override or customer decision', async () => {
  const { createQuickEstimate } = require('../src/services/customer.estimate.center');
  const job = await seededVerifiedEstimate();
  const quote = await createQuickEstimate(job.jobId,{ laborRate:100,verifiedPricing:{laborCost:1234},
    workItems:[{description:'Preliminary',laborHours:1,partsCost:25,laborCost:999,estimatedTotal:999,decision:'AUTHORIZED'}] });
  assert.equal(quote.workItems[0].laborCost,100);
  assert.equal(quote.workItems[0].estimatedTotal,125);
  assert.equal(quote.workItems[0].decision,'PROPOSED');
});

async function withCommercialHttp(job, run) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/jobs', require('../src/routes/jobs.protected'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/jobs';
  const center = '/estimate-center/' + job.jobId;
  const request = async (path, body) => {
    const res = await fetch(base + path, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };
  try { await run(request, center); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('B3 verified title revision preserves canonical rust-adjusted cents through real HTTP and billing', async () => {
  const job = await seededVerifiedEstimate({ rustMultiplier: 1.25 });
  await withCommercialHttp(job, async (request, center) => {
    const first = await request(center + '/from-verified-estimate', {});
    assert.equal(first.status, 201);
    const r1 = first.body.estimate;
    const decided = await request(center + '/quick/QE-001/1/decisions', {
      decisions: [{ itemId: 'LI-001', decision: 'DEFERRED', note: 'Review quote' }]
    });
    assert.equal(decided.status, 200);
    const revised = await request(center + '/quick/QE-001/revise', { baseRevision: 1, title: 'Reissued verified repair quote' });
    assert.equal(revised.status, 201, JSON.stringify(revised.body));
    const r2 = revised.body.estimate;
    assert.equal(r2.basis, 'VERIFIED_REPAIR');
    assert.equal(r2.revision, 2);
    for (const key of ['sourceVerifiedEstimateFingerprint','verifiedCaseFingerprint','repairResolutionFingerprint','disclaimer']) {
      assert.equal(r2[key], r1[key]);
    }
    assert.deepEqual(r2.workItems, r1.workItems);
    assert.equal(r2.totals.identified, 450);
    assert.equal(r2.totals.labor, 250);
    assert.equal(r2.totals.authorized, 0);
    assert.equal(r2.totals.tax, 0);
    const stored = (await request(center)).body.quickEstimates;
    const old = stored.find(e => e.revision === 1);
    assert.equal(old.status, 'SUPERSEDED');
    assert.equal(old.workItems[0].decision, 'DEFERRED');
    assert.equal(old.totals.identified, 450);
    const replay = await request(center + '/from-verified-estimate', {});
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body.estimate, r2);
    const auth = await request(center + '/quick/QE-001/2/decisions', {
      decisions: [{ itemId: 'LI-001', decision: 'AUTHORIZED' }]
    });
    assert.equal(auth.status, 200);
    const wo = await request('/' + job.jobId + '/work-orders', { estimateId: 'QE-001', revision: 2 });
    assert.equal(wo.status, 201);
    assert.equal(wo.body.workOrder.workItems[0].pricingSnapshot.laborCost, 250);
    assert.equal(wo.body.workOrder.totals.authorizedPlanned, 450);
    const before = await getJob(job.jobId);
    assert.equal((await request(center + '/quick/QE-001/revise', { baseRevision: 2, title: 'Duplicate scope' })).status, 409);
    assert.deepEqual(await getJob(job.jobId), before);
    const state = '/' + job.jobId + '/work-orders/WO-001/items/WOI-001/state';
    assert.equal((await request(state, { state: 'IN_PROGRESS' })).status, 200);
    assert.equal((await request(state, { state: 'COMPLETED', completionNote: 'Synthetic completed repair' })).status, 200);
    const invoice = await request('/' + job.jobId + '/final-invoice', {});
    assert.equal(invoice.status, 201, JSON.stringify(invoice.body));
    assert.equal(invoice.body.invoice.total, 450);
    assert.equal(invoice.body.invoice.totals.labor, 250);
    assert.deepEqual((await getJob(job.jobId)).estimate, job.estimate);
  });
});

test('B3 verified revision cannot reprice, replace scope, change basis, or invent tax', async () => {
  const job = await seededVerifiedEstimate({ rustMultiplier: 1.25 });
  await withCommercialHttp(job, async (request, center) => {
    const first = await request(center + '/from-verified-estimate', {});
    assert.equal(first.status, 201);
    const before = await getJob(job.jobId);
    for (const body of [
      { taxRate: 8 }, { laborRate: 200 }, { basis: 'CUSTOMER_REQUEST' },
      { workItems: [{ itemId: 'LI-001', description: 'Changed scope', laborHours: 2, laborRate: 100, partsCost: 200 }] },
      { workItems: [] }, { workItems: null }, { laborCost: 999 }, { sourceVerifiedEstimateFingerprint: 'fabricated' }
    ]) {
      const result = await request(center + '/quick/QE-001/revise', { baseRevision: 1, ...body });
      assert.equal(result.status, 409, JSON.stringify(body));
      assert.deepEqual(await getJob(job.jobId), before);
    }
    const ordinary = await request(center + '/quick', { basis: 'CUSTOMER_REQUEST', workItems: [{ description:'Additional customer work', partsCost: 10 }] });
    assert.equal(ordinary.status, 201);
    const after = await getJob(job.jobId);
    assert.equal((await request(center + '/quick', { basis: 'VERIFIED_REPAIR', workItems: [{ description: 'Unverified' }] })).status, 409);
    assert.equal((await request(center + '/quick/QE-002/revise', { baseRevision: 1, basis: 'VERIFIED_REPAIR' })).status, 409);
    assert.deepEqual(await getJob(job.jobId), after);
  });
});

test('B3 verified revision rejects inconsistent historical pricing, lost lineage, and superseded canonical source', async () => {
  for (const missingLineage of [false, true]) {
    const job = await seededVerifiedEstimate({ rustMultiplier: 1.25 });
    const { estimate } = await handoffVerifiedEstimate(job.jobId);
    const altered = JSON.parse(JSON.stringify(estimate));
    altered.workItems[0].laborCost = 200;
    altered.workItems[0].estimatedTotal = 400;
    altered.totals.labor = 200;
    altered.totals.identified = 400;
    let revisions = [altered];
    if (missingLineage) {
      const old = { ...estimate, status: 'SUPERSEDED' };
      altered.revision = 2;
      altered.documentNumber = 'QE-001-R2';
      altered.basis = 'CUSTOMER_REQUEST';
      delete altered.sourceVerifiedEstimateFingerprint;
      delete altered.verifiedCaseFingerprint;
      delete altered.repairResolutionFingerprint;
      revisions = [old, altered];
    }
    await patchJob(job.jobId, { customerEstimateCenter: { quickEstimates: revisions } });
    const before = await getJob(job.jobId);
    await withCommercialHttp(job, async (request, center) => {
      const result = await request(center + '/quick/QE-001/revise', { baseRevision: altered.revision, title: 'No silent reconciliation' });
      assert.equal(result.status, 409);
      assert.deepEqual(await getJob(job.jobId), before);
    });
  }
  const job = await seededVerifiedEstimate({ rustMultiplier: 1.25 });
  await handoffVerifiedEstimate(job.jobId);
  const replacement = buildVerifiedEstimateSnapshot(job, { ...job.estimate, diagnosis: 'New verified estimate source' });
  assert.notEqual(replacement.fingerprint, job.estimate.fingerprint);
  await patchJob(job.jobId, { estimate: replacement });
  const before = await getJob(job.jobId);
  await withCommercialHttp(job, async (request, center) => {
    const result = await request(center + '/quick/QE-001/revise', { baseRevision: 1, title: 'Stale source' });
    assert.equal(result.status, 409);
    assert.deepEqual(await getJob(job.jobId), before);
    const current = await request(center + '/from-verified-estimate', {});
    assert.equal(current.status, 201);
    assert.equal(current.body.estimate.sourceVerifiedEstimateFingerprint, replacement.fingerprint);
    assert.equal(current.body.estimate.totals.identified, 450);
  });
});
