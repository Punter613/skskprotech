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
  const job = await createJob({ customer:{name:'Acceptance Customer'}, vehicle:{year:2008,make:'Kia',model:'Sorento'} });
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
