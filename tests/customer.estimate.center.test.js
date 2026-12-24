'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/jobs', require('../src/routes/jobs.protected'));
  return app;
}

async function withServer(run) {
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function request(base, path, method = 'GET', body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const json = await response.json();
  return { status: response.status, body: json };
}

function resetJobs() {
  global.__jobs = {};
}

test.beforeEach(resetJobs);

test('quick estimate supports line-item authorization without creating diagnostic truth', async () => {
  await withServer(async base => {
    const created = await request(base, '/api/jobs/estimate-center/job', 'POST', {
      customer: { name: 'Estimate Customer', phone: '555-0123' },
      vehicle: { year: 2018, make: 'Honda', model: 'Accord', mileage: 88000 },
      requestedService: 'Price several repairs before authorizing work'
    });
    assert.equal(created.status, 201);
    assert.match(created.body.lifecycleNumber, /^SKSK-\d{8}-[0-9A-F]{6}$/);
    const jobId = created.body.lifecycleNumber;

    const quoted = await request(base, `/api/jobs/estimate-center/${jobId}/quick`, 'POST', {
      basis: 'CUSTOMER_REQUEST',
      title: 'Customer requested repair options',
      laborRate: 100,
      taxRate: 0,
      workItems: [
        { description: 'Front brake service', priority: 'CRITICAL', partsCost: 280, laborHours: 2 },
        { description: 'Rear wheel bearing', priority: 'WARNING', partsCost: 320, laborHours: 3 },
        { description: 'Valve cover leak repair', priority: 'ADVISORY', partsCost: 190, laborHours: 2 }
      ]
    });
    assert.equal(quoted.status, 201);
    assert.equal(quoted.body.estimate.documentNumber, 'QE-001-R1');
    assert.equal(quoted.body.estimate.totals.identified, 1490);
    assert.equal(quoted.body.estimate.totals.authorized, 0);
    assert.match(quoted.body.estimate.disclaimer, /not a confirmed diagnosis/i);

    const presented = await request(base, `/api/jobs/estimate-center/${jobId}/quick/QE-001/1/present`, 'POST', {});
    assert.equal(presented.status, 200);
    assert.equal(presented.body.estimate.status, 'PRESENTED');

    const decided = await request(base, `/api/jobs/estimate-center/${jobId}/quick/QE-001/1/decisions`, 'POST', {
      decisions: [
        { itemId: 'LI-001', decision: 'AUTHORIZED', note: 'Customer can afford this repair today' },
        { itemId: 'LI-002', decision: 'DEFERRED', note: 'Budget limitation' },
        { itemId: 'LI-003', decision: 'DEFERRED', note: 'Budget limitation' }
      ]
    });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.estimate.status, 'PARTIALLY_AUTHORIZED');
    assert.equal(decided.body.totalIdentified, 1490);
    assert.equal(decided.body.authorizedToday, 480);
    assert.equal(decided.body.deferred, 1010);

    const center = await request(base, `/api/jobs/estimate-center/${jobId}`);
    assert.equal(center.status, 200);
    assert.equal(center.body.quickEstimates.length, 1);
    assert.equal(center.body.quickEstimates[0].workItems[0].decision, 'AUTHORIZED');
    assert.equal(center.body.quickEstimates[0].workItems[1].decision, 'DEFERRED');
    assert.equal(center.body.verifiedEstimate, null);
    assert.equal(center.body.invoice, null);

    const job = await request(base, `/api/jobs/${jobId}`);
    assert.equal(job.status, 200);
    assert.equal(job.body.job.status, 'DIAGNOSING');
    assert.equal(job.body.job.verifiedCase, undefined);
    assert.equal(job.body.job.estimate, null);
    assert.equal(job.body.job.customerEstimateCenter.quickEstimates[0].status, 'PARTIALLY_AUTHORIZED');
  });
});

test('quick estimate revisions preserve the prior document and require fresh authorization', async () => {
  await withServer(async base => {
    const created = await request(base, '/api/jobs/estimate-center/job', 'POST', {
      customer: { name: 'Revision Customer' },
      vehicle: { year: 2020, make: 'Ford', model: 'Escape' }
    });
    const jobId = created.body.lifecycleNumber;

    const first = await request(base, `/api/jobs/estimate-center/${jobId}/quick`, 'POST', {
      laborRate: 120,
      workItems: [{ description: 'Front brake service', priority: 'CRITICAL', partsCost: 250, laborHours: 1.5 }]
    });
    assert.equal(first.body.estimate.documentNumber, 'QE-001-R1');

    const authorization = await request(base, `/api/jobs/estimate-center/${jobId}/quick/QE-001/1/decisions`, 'POST', {
      decisions: [{ itemId: 'LI-001', decision: 'AUTHORIZED', note: 'Approved at original price' }]
    });
    assert.equal(authorization.status, 200);
    assert.equal(authorization.body.estimate.status, 'AUTHORIZED');
    assert.equal(authorization.body.authorizedToday, 430);

    const revision = await request(base, `/api/jobs/estimate-center/${jobId}/quick/QE-001/revise`, 'POST', {
      laborRate: 120,
      workItems: [{ itemId: 'LI-001', description: 'Front brake service with additional hardware', priority: 'CRITICAL', partsCost: 300, laborHours: 1.5 }]
    });
    assert.equal(revision.status, 201);
    assert.equal(revision.body.estimate.documentNumber, 'QE-001-R2');
    assert.equal(revision.body.estimate.workItems[0].decision, 'PROPOSED');
    assert.equal(revision.body.estimate.totals.authorized, 0);

    const center = await request(base, `/api/jobs/estimate-center/${jobId}`);
    const r1 = center.body.quickEstimates.find(x => x.documentNumber === 'QE-001-R1');
    const r2 = center.body.quickEstimates.find(x => x.documentNumber === 'QE-001-R2');
    assert.ok(r1);
    assert.ok(r2);
    assert.equal(r1.status, 'SUPERSEDED');
    assert.equal(r1.supersededBy, 'QE-001-R2');
    assert.equal(r1.workItems[0].decision, 'AUTHORIZED');
    assert.equal(r2.status, 'DRAFT');
    assert.equal(r2.workItems[0].decision, 'PROPOSED');
    assert.equal(r1.totals.identified, 430);
    assert.equal(r2.totals.identified, 480);
  });
});

test('concurrent quick estimates cannot both claim QE-001 or silently overwrite', async () => {
  const { createEstimateOnlyLifecycle, createQuickEstimate } = require('../src/services/customer.estimate.center');
  const { getJob } = require('../src/services/job.lifecycle');
  const job = await createEstimateOnlyLifecycle({}, 'race_shop');
  const quote = title => ({ title, basis: 'CUSTOMER_REQUEST', laborRate: 100, workItems: [{ description: title, partsCost: 10, laborHours: 1 }] });
  const outcomes = await Promise.allSettled([
    createQuickEstimate(job.jobId, quote('First repair'), 'race_shop'),
    createQuickEstimate(job.jobId, quote('Second repair'), 'race_shop')
  ]);
  const wins = outcomes.filter(x => x.status === 'fulfilled');
  const losses = outcomes.filter(x => x.status === 'rejected');
  assert.equal(wins.length, 1);
  assert.equal(losses.length, 1);
  assert.equal(losses[0].reason.code, 'JOB_REVISION_CONFLICT');
  const stored = await getJob(job.jobId, 'race_shop');
  assert.deepEqual(stored.customerEstimateCenter.quickEstimates, [wins[0].value]);
  const next = await createQuickEstimate(job.jobId, quote('Fresh request'), 'race_shop');
  assert.equal(next.documentNumber, 'QE-002-R1');
});

test('new estimate rounds decimal half cents upward and sums rounded lines exactly', () => {
  const { buildQuickEstimate } = require('../src/services/customer.estimate.center');
  const quote = buildQuickEstimate({jobId:'rounding-test'}, {
    taxRate:7.25, workItems:[
      {description:'Tax boundary',partsCost:114},
      {description:'Labor boundary',laborRate:1.15,laborHours:0.1,taxRate:0},
      {description:'Decimal input',partsCost:'1.005',taxRate:0},
      {description:'Second tax boundary',partsCost:114}
    ]
  });
  assert.equal(quote.workItems[0].tax,8.27);
  assert.equal(quote.workItems[0].estimatedTotal,122.27);
  assert.equal(quote.workItems[1].laborCost,0.12);
  assert.equal(quote.workItems[2].partsCost,1.01);
  assert.equal(quote.totals.tax,16.54);
  assert.equal(quote.totals.identified,245.67);
});

test('estimate monetary normalization handles exponent notation and rejects unsafe amounts', () => {
  const { buildQuickEstimate } = require('../src/services/customer.estimate.center');
  const build = partsCost => buildQuickEstimate({jobId:'rounding-test'}, {workItems:[{description:'Part',partsCost}]});
  assert.equal(build(1e-7).totals.identified,0);
  assert.throws(()=>build(-1),/partsCost/);
  assert.throws(()=>build(1e20),/safe calculation range/);
});

async function makeDecisionHttpFixture(base, items) {
  const created = await request(base, '/api/jobs/estimate-center/job', 'POST', { customer: {name:'Synthetic decision test'} });
  assert.equal(created.status,201);
  const jobId = created.body.lifecycleNumber;
  const center = '/api/jobs/estimate-center/' + jobId;
  const quoted = await request(base, center+'/quick', 'POST', {
    workItems: items || [
      { itemId:'LI-A', description:'First repair', partsCost:100 },
      { itemId:'LI-B', description:'Second repair', partsCost:200 },
      { itemId:'LI-C', description:'Third repair', partsCost:300 }
    ]
  });
  assert.equal(quoted.status,201);
  return {jobId, center, path:center+'/quick/QE-001/1/decisions',
    read: async () => (await request(base,'/api/jobs/'+jobId)).body.job};
}

test('decision HTTP rejects malformed, unknown, mixed and duplicate batches without any mutation', async () => {
  await withServer(async base => {
    const f = await makeDecisionHttpFixture(base);
    const before = await f.read();
    const valid = {itemId:'LI-A',decision:'AUTHORIZED'};
    const unknown = {itemId:'LI-999',decision:'AUTHORIZED'};
    const cases = [
      [], null, {}, [null], [unknown], [valid,unknown],
      [valid,{itemId:'',decision:'DEFERRED'}],
      [{itemId:'  ',decision:'AUTHORIZED'}], [{itemId:1,decision:'AUTHORIZED'}],
      [{itemId:{},decision:'AUTHORIZED'}], [{itemId:'x'.repeat(81),decision:'AUTHORIZED'}],
      [valid,valid], [valid,{...valid,itemId:' LI-A ',decision:'DECLINED'}],
      [valid,{itemId:'LI-B',decision:'maybe'}],
      [valid,{itemId:'LI-B',decision:'AUTHORIZED',note:{invalid:true}}]
    ];
    for (const decisions of cases) {
      const rejected = await request(base,f.path,'POST',{decisions});
      assert.equal(rejected.status,409,JSON.stringify(decisions));
      assert.equal(rejected.body.success,false);
      assert.deepEqual(await f.read(),before);
    }
  });
});

test('decision HTTP commits a valid batch once, keeps timestamps and preserves history on actual changes', async () => {
  await withServer(async base => {
    const f = await makeDecisionHttpFixture(base);
    const before = await f.read();
    const decisions = [
      {itemId:'LI-B',decision:'DEFERRED',note:'Wait until next visit'},
      {itemId:'LI-A',decision:'AUTHORIZED',note:'Original approval'},
      {itemId:'LI-C',decision:'PROPOSED'}
    ];
    const first = await request(base,f.path,'POST',{decisions});
    assert.equal(first.status,200);
    assert.deepEqual(first.body.appliedDecisions.map(item=>[item.itemId,item.decision,item.changed]),[
      ['LI-B','DEFERRED',true],['LI-A','AUTHORIZED',true],['LI-C','PROPOSED',false]
    ]);
    assert.equal(first.body.authorizedToday,100);
    assert.equal(first.body.deferred,200);
    const saved = await f.read();
    assert.equal(saved.revision,before.revision+1);
    const [a,b,c] = first.body.estimate.workItems;
    assert.ok(a.decisionAt);
    assert.ok(b.decisionAt);
    assert.equal(c.decisionAt,null);
    assert.equal(c.decisionHistory,undefined);
    assert.equal(a.decisionHistory.length,1);
    assert.deepEqual(a.decisionHistory[0].previous,{decision:'PROPOSED',decisionAt:null,decisionNote:''});
    assert.equal(a.decisionHistory[0].current.decisionAt,a.decisionAt);
    const replay = await request(base,f.path,'POST',{decisions});
    assert.equal(replay.status,200);
    assert.ok(replay.body.appliedDecisions.every(item=>item.changed===false));
    assert.deepEqual(replay.body.estimate,first.body.estimate);
    assert.deepEqual(await f.read(),saved);
    // Note-only edit is logged but not a new customer authorization.
    const noteEdit = await request(base,f.path,'POST',{decisions:[{...decisions[1],note:'Corrected spelling'}]});
    assert.equal(noteEdit.status,200);
    const edited = noteEdit.body.estimate.workItems[0];
    assert.equal(edited.decisionAt,a.decisionAt);
    assert.equal(edited.decisionHistory.length,2);
    assert.deepEqual(edited.decisionHistory[0],a.decisionHistory[0]);
    assert.equal(edited.decisionHistory[1].previous.decisionNote,'Original approval');
    const changed = await request(base,f.path,'POST',{decisions:[{itemId:'LI-A',decision:'DECLINED',note:'Customer changed decision'}]});
    assert.equal(changed.status,200);
    assert.equal(changed.body.authorizedToday,0);
    assert.equal(changed.body.declined,100);
    const declined = changed.body.estimate.workItems[0];
    assert.equal(declined.decisionHistory.length,3);
    assert.deepEqual(declined.decisionHistory.slice(0,2),edited.decisionHistory);
    assert.equal(declined.decisionHistory[2].previous.decision,'AUTHORIZED');
    const revoked = await request(base,f.path,'POST',{decisions:[{itemId:'LI-B',decision:'PROPOSED'}]});
    assert.equal(revoked.status,200);
    assert.equal(revoked.body.estimate.workItems[1].decisionAt,null);
    assert.equal(revoked.body.deferred,0);
    assert.equal(revoked.body.estimate.workItems[1].decisionHistory.at(-1).previous.decision,'DEFERRED');
  });
});

test('decision HTTP rejects stale revision and post-Work-Order changes, preserving source history and totals', async () => {
  await withServer(async base => {
    const f = await makeDecisionHttpFixture(base);
    const approved = await request(base,f.path,'POST',{decisions:[{itemId:'LI-A',decision:'AUTHORIZED'}]});
    assert.equal(approved.status,200);
    const {createWorkOrder} = require('../src/services/work.order');
    await createWorkOrder(f.jobId,{estimateId:'QE-001',revision:1,itemIds:['LI-A']});
    const beforeLock = await f.read();
    const locked = await request(base,f.path,'POST',{decisions:[{itemId:'LI-A',decision:'DECLINED'}]});
    assert.equal(locked.status,409);
    assert.match(locked.body.error,/locked after a Work Order/);
    assert.deepEqual(await f.read(),beforeLock);
    const revised = await request(base,f.center+'/quick/QE-001/revise','POST',{});
    assert.equal(revised.status,201);
    assert.equal(revised.body.estimate.workItems[0].decision,'PROPOSED');
    assert.equal(revised.body.estimate.workItems[0].decisionHistory,undefined);
    const beforeStale = await f.read();
    assert.equal((await request(base,f.path,'POST',{decisions:[{itemId:'LI-A',decision:'AUTHORIZED'}]})).status,409);
    assert.deepEqual(await f.read(),beforeStale);
  });
});

test('decision validation refuses ambiguous legacy persisted line identity, not just duplicate submissions', async () => {
  const {createEstimateOnlyLifecycle,createQuickEstimate,recordCustomerDecisions} = require('../src/services/customer.estimate.center');
  const {getJob,patchJob} = require('../src/services/job.lifecycle');
  const job = await createEstimateOnlyLifecycle({},'legacy_shop');
  const estimate = await createQuickEstimate(job.jobId,{workItems:[{description:'Line',partsCost:50}]},'legacy_shop');
  const before = await getJob(job.jobId,'legacy_shop');
  estimate.workItems.push({...estimate.workItems[0],description:'Ambiguous legacy line'});
  await patchJob(job.jobId,{customerEstimateCenter:{quickEstimates:[estimate]}},'legacy_shop',{expectedRevision:before.revision});
  const corrupt = await getJob(job.jobId,'legacy_shop');
  await assert.rejects(recordCustomerDecisions(job.jobId,estimate.estimateId,1,[{itemId:'LI-001',decision:'AUTHORIZED'}],'legacy_shop'),/ambiguous/);
  assert.deepEqual(await getJob(job.jobId,'legacy_shop'),corrupt);
});

test('concurrent conflicting customer decisions preserve one revision winner and no phantom history', async () => {
  const {createEstimateOnlyLifecycle,createQuickEstimate,recordCustomerDecisions} = require('../src/services/customer.estimate.center');
  const {getJob} = require('../src/services/job.lifecycle');
  const shop = 'race_shop';
  const job = await createEstimateOnlyLifecycle({},shop);
  await createQuickEstimate(job.jobId,{workItems:[{description:'Line',partsCost:50}]},shop);
  const before = await getJob(job.jobId,shop);
  const save = decision => recordCustomerDecisions(job.jobId,'QE-001',1,[{itemId:'LI-001',decision}],shop);
  const outcomes = await Promise.allSettled([save('AUTHORIZED'),save('DECLINED')]);
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);
  assert.equal(outcomes.find(o=>o.status==='rejected').reason.code,'JOB_REVISION_CONFLICT');
  const stored = await getJob(job.jobId,shop);
  assert.equal(stored.revision,before.revision+1);
  const item = stored.customerEstimateCenter.quickEstimates[0].workItems[0];
  assert.equal(item.decisionHistory.length,1);
  assert.equal(item.decisionHistory[0].current.decision,item.decision);
  assert.equal(await recordCustomerDecisions(job.jobId,'QE-001',1,[{itemId:'LI-001',decision:item.decision}],'other_shop'),null);
});

test('legacy authorization without a timestamp cannot be manufactured by replay or a note edit', async () => {
  const {createEstimateOnlyLifecycle,createQuickEstimate,recordCustomerDecisionBatch} = require('../src/services/customer.estimate.center');
  const {getJob,patchJob} = require('../src/services/job.lifecycle');
  const {createWorkOrder} = require('../src/services/work.order');
  const shop = 'legacy_shop';
  const job = await createEstimateOnlyLifecycle({},shop);
  const estimate = await createQuickEstimate(job.jobId,{workItems:[{description:'Legacy line',partsCost:50}]},shop);
  const current = await getJob(job.jobId,shop);
  estimate.workItems[0].decision = 'AUTHORIZED';
  estimate.workItems[0].decisionNote = 'Legacy note';
  estimate.status = 'AUTHORIZED';
  estimate.totals.authorized = 50;
  await patchJob(job.jobId,{customerEstimateCenter:{quickEstimates:[estimate]}},shop,{expectedRevision:current.revision});
  const before = await getJob(job.jobId,shop);
  const replay = await recordCustomerDecisionBatch(job.jobId,'QE-001',1,[{itemId:'LI-001',decision:'AUTHORIZED',note:'Legacy note'}],shop);
  assert.equal(replay.appliedDecisions[0].decisionAt,null);
  assert.equal(replay.appliedDecisions[0].changed,false);
  assert.deepEqual(await getJob(job.jobId,shop),before);
  const edit = await recordCustomerDecisionBatch(job.jobId,'QE-001',1,[{itemId:'LI-001',decision:'AUTHORIZED',note:'Corrected note'}],shop);
  assert.equal(edit.estimate.workItems[0].decisionAt,null);
  assert.equal(edit.estimate.workItems[0].decisionHistory[0].previous.decisionAt,null);
  await assert.rejects(createWorkOrder(job.jobId,{estimateId:'QE-001',revision:1,itemIds:['LI-001']},shop),error=>error.code==='AUTHORIZATION_TIMESTAMP_REQUIRED');
});

test('estimate-center API carries a persisted safety hold without diagnostic prose or commercial authority changes', async () => {
  const { createJob, recordDiagnosis, getJob } = require('../src/services/job.lifecycle');
  const job = await createJob({ vehicle: { year: 2018, make: 'Honda', model: 'Accord' } });
  await recordDiagnosis(job.jobId, {
    primaryCause: 'Hypothesis only', driveDisposition: 'DO_NOT_DRIVE', safetyTriage: 'DETERMINISTIC',
    safetyWarning: '<synthetic untrusted warning>', safetyAuthority: 'DETERMINISTIC_PROVISIONAL_HOLD',
    diagnosticStatus: 'UNVERIFIED', diagnosisGenerated: true
  });
  await withServer(async base => {
    const quote = await request(base, `/api/jobs/estimate-center/${job.jobId}/quick`, 'POST', {
      workItems: [{ description: 'Stationary inspection', partsCost: 20, priority: 'CRITICAL' }]
    });
    assert.equal(quote.status, 201);
    const decision = await request(base, `/api/jobs/estimate-center/${job.jobId}/quick/QE-001/1/decisions`, 'POST', {
      decisions: [{ itemId: quote.body.estimate.workItems[0].itemId, decision: 'AUTHORIZED' }]
    });
    assert.equal(decision.status, 200);
    const before = await getJob(job.jobId);
    const center = await request(base, `/api/jobs/estimate-center/${job.jobId}`);
    assert.equal(center.status, 200);
    assert.equal(center.body.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(center.body.quickEstimates[0].status, 'AUTHORIZED');
    assert.doesNotMatch(JSON.stringify(center.body), /synthetic untrusted warning|Hypothesis only/);
    assert.deepEqual(await getJob(job.jobId), before, 'commercial read must not mutate persisted diagnosis or revision');
  });
});

test('estimate-only and legacy deterministic records project no clearance and conservative hold respectively', () => {
  const { estimateCenterSummary } = require('../src/services/customer.estimate.center');
  assert.equal(estimateCenterSummary({jobId:'QUOTE_ONLY'}).safetyDisposition, 'NO_RECORDED_HOLD');
  assert.equal(estimateCenterSummary({ diagnosis: {result:{safetyTriage:'DETERMINISTIC'}} }).safetyDisposition, 'DO_NOT_DRIVE');
  assert.equal(estimateCenterSummary({ diagnosis:{result:{safetyRisk:true}} }).safetyDisposition,'NO_RECORDED_HOLD');
  assert.equal(estimateCenterSummary({ diagnosis:{result:{driveDisposition:'DO_NOT_DRIVE',safetyTriage:'PRECAUTIONARY'}} }).safetyDisposition,'DO_NOT_DRIVE');
});

test('quick estimate rejects invalid provided price, hour and tax values instead of normalizing or clamping',()=>{
  const {buildQuickEstimate}=require('../src/services/customer.estimate.center');
  const bad=[null,true,false,{},[], '', '  ', 'not a number', '0x10','1,000',-1,Infinity,NaN,'Infinity'];
  for(const field of ['laborRate','taxRate']){
    for(const value of bad)assert.throws(()=>buildQuickEstimate({jobId:'quote'},{[field]:value,workItems:[{description:'Synthetic'}]}),new RegExp(field),field+' '+String(value));
  }
  for(const field of ['partsCost','laborRate','laborHours','shopSupplies','taxRate']){
    for(const value of bad)assert.throws(()=>buildQuickEstimate({jobId:'quote'},{workItems:[{description:'Synthetic',[field]:value}]}),new RegExp(field),field+' '+String(value));
  }
  assert.throws(()=>buildQuickEstimate({jobId:'quote'},{taxRate:100.01,workItems:[{description:'Synthetic'}]}),/taxRate/);
  assert.throws(()=>buildQuickEstimate({jobId:'quote'},{workItems:[{description:'Synthetic',taxRate:101}]}),/taxRate/);
});

test('invalid quick estimate create and revision fail atomically while explicit zero and 100 percent remain valid',async()=>{
  await withServer(async base=>{
    const created=await request(base,'/api/jobs/estimate-center/job','POST',{customer:{name:'Synthetic numeric test'}});
    assert.equal(created.status,201);
    const id=created.body.lifecycleNumber,path='/api/jobs/estimate-center/'+id,read=async()=>(await request(base,'/api/jobs/'+id)).body.job;
    const original=await read();
    const invalid=await request(base,path+'/quick','POST',{laborRate:100,workItems:[{description:'Invalid',partsCost:'garbage'}]});
    assert.equal(invalid.status,409);
    assert.deepEqual(await read(),original);
    const zero=await request(base,path+'/quick','POST',{laborRate:100,taxRate:100,workItems:[{description:'Complimentary labor',laborRate:0,laborHours:2,partsCost:'1.005',shopSupplies:0}]});
    assert.equal(zero.status,201);
    assert.equal(zero.body.estimate.workItems[0].laborRate,0);
    assert.equal(zero.body.estimate.workItems[0].laborCost,0);
    assert.equal(zero.body.estimate.totals.identified,2.02);
    const before=await read();
    const revise=await request(base,path+'/quick/QE-001/revise','POST',{laborRate:0,workItems:[{description:'Invalid revision',taxRate:101}]});
    assert.equal(revise.status,409);
    assert.deepEqual(await read(),before);
    const good=await request(base,path+'/quick/QE-001/revise','POST',{laborRate:0,taxRate:0,workItems:[{description:'Revised complimentary labor',laborHours:2,partsCost:10}]});
    assert.equal(good.status,201);
    assert.equal(good.body.estimate.workItems[0].laborRate,0);
    assert.equal(good.body.estimate.totals.identified,10);
    assert.equal((await read()).customerEstimateCenter.quickEstimates[0].status,'SUPERSEDED');
  });
});


test('B3 revision: retained heterogeneous rates and line identities survive deletion and addition', async () => {
  await withServer(async base => {
    const created = await request(base, '/api/jobs/estimate-center/job', 'POST', {});
    assert.equal(created.status, 201);
    const id = created.body.jobId, center = '/api/jobs/estimate-center/' + id;
    const quote = await request(base, center + '/quick', 'POST', { workItems: [
      { description: 'First line', laborRate: 80, laborHours: 1, taxRate: 0 },
      { description: 'Second line', laborRate: 120, laborHours: 2, taxRate: 7.5 },
      { description: 'Complimentary', laborRate: 0, laborHours: 1, taxRate: 100, partsCost: 1 }
    ] });
    assert.equal(quote.status, 201);
    const r1 = quote.body.estimate;
    const decided = await request(base, center + '/quick/QE-001/1/decisions', 'POST', {
      decisions: [{ itemId: 'LI-002', decision: 'AUTHORIZED' }]
    });
    assert.equal(decided.status, 200);
    const revised = await request(base, center + '/quick/QE-001/revise', 'POST', {
      baseRevision: 1, workItems: [
        { itemId: 'LI-003', description: 'Complimentary', laborHours: 1, partsCost: 1 },
        { description: 'New part', partsCost: 10 },
        { itemId: 'LI-002', description: 'Second line', laborHours: 2 }
      ]
    });
    assert.equal(revised.status, 201, JSON.stringify(revised.body));
    const r2 = revised.body.estimate;
    assert.deepEqual(r2.workItems.map(i => [i.itemId, i.laborRate, i.taxRate, i.estimatedTotal]), [
      ['LI-003', 0, 100, 2], ['LI-004', 0, 0, 10], ['LI-002', 120, 7.5, 258]
    ]);
    assert.equal(r2.totals.identified, 270);
    assert.equal(r2.totals.authorized, 0);
    assert.ok(r2.workItems.every(i => i.decision === 'PROPOSED' && i.decisionAt === null));
    const loaded = (await request(base, center)).body;
    const old = loaded.quickEstimates.find(e => e.revision === 1);
    assert.equal(old.status, 'SUPERSEDED');
    assert.deepEqual(old.workItems.map(i => [i.itemId, i.laborRate, i.taxRate, i.estimatedTotal]),
      r1.workItems.map(i => [i.itemId, i.laborRate, i.taxRate, i.estimatedTotal]));
    assert.equal(old.workItems[1].decision, 'AUTHORIZED');
  });
});

test('B3 revision: stale base and retired item IDs reject without changing the persisted job', async () => {
  await withServer(async base => {
    const created = await request(base, '/api/jobs/estimate-center/job', 'POST', {});
    const id = created.body.jobId, center = '/api/jobs/estimate-center/' + id;
    const quote = await request(base, center + '/quick', 'POST', { workItems: [
      { description: 'Remove me', partsCost: 12 }, { description: 'Keep me', partsCost: 34 }
    ] });
    assert.equal(quote.status, 201);
    const revised = await request(base, center + '/quick/QE-001/revise', 'POST', {
      baseRevision: 1, workItems: [{ itemId: 'LI-002', description: 'Keep me', partsCost: 34 }]
    });
    assert.equal(revised.status, 201);
    const read = async () => (await request(base, '/api/jobs/' + id)).body.job;
    const before = await read();
    const stale = await request(base, center + '/quick/QE-001/revise', 'POST', { baseRevision: 1 });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, 'ESTIMATE_REVISION_CONFLICT');
    assert.deepEqual(await read(), before);
    const retired = await request(base, center + '/quick/QE-001/revise', 'POST', {
      baseRevision: 2, workItems: [{ itemId: 'LI-001', description: 'Recycled ID' }]
    });
    assert.equal(retired.status, 409);
    assert.deepEqual(await read(), before);
    const duplicate = await request(base, center + '/quick/QE-001/revise', 'POST', {
      baseRevision: 2, workItems: [{ itemId: 'LI-002', description: 'A' }, { itemId: 'LI-002', description: 'B' }]
    });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await read(), before);
    const newRevision = await request(base, center + '/quick/QE-001/revise', 'POST', {
      baseRevision: 2, workItems: [{ description: 'Genuinely new line', laborHours: 1, laborRate: 25 }]
    });
    assert.equal(newRevision.status, 201);
    assert.equal(newRevision.body.estimate.workItems[0].itemId, 'LI-003');
    assert.equal(newRevision.body.estimate.totals.identified, 25);
  });
});


test('B1 estimate job: original creation key replays one lifecycle without altering subsequent work', async () => {
  await withServer(async base => {
    const path = '/api/jobs/estimate-center/job';
    const original = {
      requestId: 'creation-retry-1', customer: { name: 'Synthetic estimate customer' },
      // Release steps need a valid VIN on the job (owner ruling, Dec 23 2026).
      vin: '1FMCU9GD0LUA00001',
      vehicle: { year: 2020, make: 'Ford', model: 'Escape', mileage: '12345' }, requestedService: '  Stationary inspection '
    };
    const first = await request(base, path, 'POST', original);
    assert.equal(first.status, 201);
    const id = first.body.jobId;
    assert.match(id, /^SKSK-Q-[0-9A-F]{32}$/);
    const firstJob = (await request(base, '/api/jobs/' + id)).body.job;
    assert.equal(firstJob.revision, 1, 'estimate-only marker must be present in the initial insert');
    assert.equal(firstJob.intake.estimateOnly, true);
    assert.equal(firstJob.intake.requestedService, 'Stationary inspection');
    assert.equal(firstJob.verifiedCase, undefined);
    assert.equal(first.body.created, true);
    const quote = await request(base, '/api/jobs/estimate-center/' + id + '/quick', 'POST', {
      workItems: [{ description: 'Stationary inspection', partsCost: 35 }]
    });
    assert.equal(quote.status, 201);
    const before = (await request(base, '/api/jobs/' + id)).body.job;
    const { requestId, ...originalFields } = original;
    const retry = await request(base, path, 'POST', { ...originalFields, idempotencyKey: requestId,
      vehicle: { model: 'Escape', make: 'Ford', mileage: 12345, year: 2020 }, requestedService: 'Stationary inspection' });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.created, false);
    assert.equal(retry.body.jobId, id);
    assert.deepEqual((await request(base, '/api/jobs/' + id)).body.job, before);
    for (const changed of [
      { ...original, customer: { name: 'Another customer' } },
      { ...original, requestedService: 'Different service' },
      { ...original, vehicle: { ...original.vehicle, mileage: 12346 } }
    ]) {
      const conflict = await request(base, path, 'POST', changed);
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.code, 'ESTIMATE_JOB_IDEMPOTENCY_KEY_REUSED');
      assert.equal(conflict.body.jobId, undefined);
    }
    assert.equal(Object.keys(global.__jobs).length, 1);
    assert.deepEqual((await request(base, '/api/jobs/' + id)).body.job, before);
    const distinct = await request(base, path, 'POST', { ...originalFields, requestId: 'creation-retry-2' });
    assert.equal(distinct.status, 201);
    assert.notEqual(distinct.body.jobId, id);
    const unkeyed = await request(base, path, 'POST', originalFields);
    assert.equal(unkeyed.status, 201);
    assert.match(unkeyed.body.jobId, /^SKSK-\d{8}-[0-9A-F]{6}$/);
    assert.notEqual(unkeyed.body.jobId, id);

    // Keyed identity must continue to work throughout the actual commercial chain.
    const jobPath = '/api/jobs/' + id;
    const decision = await request(base, '/api/jobs/estimate-center/' + id + '/quick/QE-001/1/decisions', 'POST', {
      decisions: [{ itemId: 'LI-001', decision: 'AUTHORIZED' }]
    });
    assert.equal(decision.status, 200);
    const order = await request(base, jobPath + '/work-orders', 'POST', { estimateId: 'QE-001', revision: 1, itemIds: ['LI-001'] });
    assert.equal(order.status, 201);
    const state = jobPath + '/work-orders/' + order.body.workOrder.workOrderId + '/items/WOI-001/state';
    assert.equal((await request(base, state, 'POST', {state:'IN_PROGRESS'})).status, 200);
    assert.equal((await request(base, state, 'POST', {state:'COMPLETED', completionNote:'Inspection completed'})).status, 200);
    const final = await request(base, jobPath + '/final-invoice', 'POST', {});
    assert.equal(final.status, 201);
    assert.equal(final.body.invoice.invoiceNumber, 'INV-' + id);
    assert.equal(final.body.invoice.total, 35);
    assert.equal((await request(base, jobPath + '/final-invoice')).body.invoice.invoiceNumber, 'INV-' + id);
    const billed = (await request(base, jobPath)).body.job;
    const replayAfterBilling = await request(base, path, 'POST', original);
    assert.equal(replayAfterBilling.status, 200);
    assert.equal(replayAfterBilling.body.jobId, id);
    assert.deepEqual((await request(base, jobPath)).body.job, billed);
  });
});

test('B1 estimate job: concurrent identical and conflicting keyed creates do not duplicate or overwrite', async () => {
  await withServer(async base => {
    const path = '/api/jobs/estimate-center/job';
    const submit = body => request(base, path, 'POST', body);
    const same = { requestId: 'concurrent-original', customer: { name: 'Same' } };
    const duplicates = await Promise.all([submit(same), submit(same)]);
    assert.deepEqual(duplicates.map(r => r.status).sort(), [200, 201]);
    assert.equal(duplicates[0].body.jobId, duplicates[1].body.jobId);
    const conflict = await Promise.all([
      submit({requestId:'concurrent-conflict', customer:{name:'A'}}),
      submit({requestId:'concurrent-conflict', customer:{name:'B'}})
    ]);
    assert.deepEqual(conflict.map(r => r.status).sort(), [201,409]);
    const win = conflict.find(r => r.status === 201);
    const lose = conflict.find(r => r.status === 409);
    assert.equal(lose.body.code, 'ESTIMATE_JOB_IDEMPOTENCY_KEY_REUSED');
    const stored = (await request(base, '/api/jobs/' + win.body.jobId)).body.job;
    assert.equal(stored.customer.name, win.body.customer.name);
    assert.equal(stored.revision, 1);
    assert.equal(Object.keys(global.__jobs).length, 2);
  });
});

test('B1 estimate job: malformed keys and contradictory aliases reject before creation', async () => {
  await withServer(async base => {
    const path = '/api/jobs/estimate-center/job';
    for (const payload of [
      {requestId:'key-A',idempotencyKey:'key-B'}, {requestId:[]}, {requestId:5}, {idempotencyKey:null},
      {requestId:''}, {requestId:'a b'}, {requestId:'a\n'}, {requestId:'a'.repeat(161)}
    ]) {
      const rejected = await request(base, path, 'POST', payload);
      assert.equal(rejected.status, 400, JSON.stringify(payload));
      assert.equal(rejected.body.code, 'INVALID_ESTIMATE_JOB_REQUEST_KEY');
      assert.equal(Object.keys(global.__jobs).length, 0);
    }
  });
});

test('B1 return visit HTTP: keyed creation is 201 once, replay is 200 without a new lifecycle, and conflicts carry no identity', async () => {
  await withServer(async base => {
    const prior = await request(base, '/api/jobs/estimate-center/job', 'POST', { customer: { name: 'Return customer' }, vehicle: { year: 2018, make: 'Kia', model: 'Sorento' } });
    assert.equal(prior.status, 201);
    const path = '/api/jobs/estimate-center/' + prior.body.jobId + '/return-visit';
    const body = { requestId: 'return-retry-1', mileage: 88000, customerStates: ['Noise came back'] };
    const first = await request(base, path, 'POST', body);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.created, true);
    assert.match(first.body.jobId, /^SKSK-R-[0-9A-F]{32}$/);
    assert.equal(first.body.relationship.priorLifecycleNumber, prior.body.jobId);
    assert.equal(first.body.safetyDisposition, 'NO_RECORDED_HOLD');
    const count = Object.keys(global.__jobs).length;
    const before = (await request(base, '/api/jobs/' + first.body.jobId)).body.job;
    const replays = await Promise.all([request(base, path, 'POST', body), request(base, path, 'POST', { ...body, requestId: undefined, idempotencyKey: 'return-retry-1' })]);
    for (const replay of replays) {
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.created, false);
      assert.equal(replay.body.jobId, first.body.jobId);
    }
    assert.equal(Object.keys(global.__jobs).length, count);
    assert.deepEqual((await request(base, '/api/jobs/' + first.body.jobId)).body.job, before);
    const conflict = await request(base, path, 'POST', { ...body, mileage: 88001 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'RETURN_VISIT_KEY_REUSED');
    assert.equal(conflict.body.jobId, undefined);
    const invalid = await request(base, path, 'POST', { requestId: 'a', idempotencyKey: 'b' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'INVALID_RETURN_VISIT_REQUEST_KEY');
    const missing = await request(base, '/api/jobs/estimate-center/SKSK-20261221-NOPE00/return-visit', 'POST', body);
    assert.equal(missing.status, 404);
    const history = await request(base, '/api/jobs/estimate-center/' + prior.body.jobId);
    assert.deepEqual(history.body.returnVisits.map(v => v.lifecycleNumber), [first.body.jobId], 'one child despite retries');
    const concurrent = await Promise.all([1, 2, 3].map(() => request(base, path, 'POST', { requestId: 'return-parallel' })));
    assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 200, 201]);
    assert.equal(new Set(concurrent.map(r => r.body.jobId)).size, 1);
    const unkeyed = await request(base, path, 'POST', {});
    assert.equal(unkeyed.status, 201);
    assert.equal(unkeyed.body.created, true);
    assert.match(unkeyed.body.jobId, /^SKSK-\d{8}-[0-9A-F]{6}$/);
  });
});
