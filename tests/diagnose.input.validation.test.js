'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { diagnosisLifecycle } = require('../src/middleware/job.lifecycle.middleware');

function resetJobs() { global.__jobs = {}; }
function jobCount() { return Object.keys(global.__jobs || {}).length; }

async function withServer(run, handler) {
  const app = express();
  app.use(express.json());
  app.use('/api/diagnose', diagnosisLifecycle);
  app.post('/api/diagnose', handler || ((req, res) => res.json({
    success: true,
    result: { primaryCause: 'test candidate', safetyRisk: false, urgency: 'soon' }
  })));
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test.beforeEach(resetJobs);

test('empty diagnosis is rejected before lifecycle job creation', async () => {
  await withServer(async base => {
    const before = jobCount();
    const response = await fetch(`${base}/api/diagnose`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    });
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.code, 'INVALID_DIAGNOSIS_INPUT');
    assert.equal(jobCount(), before);
  });
});

test('bad diagnostic field type is rejected before lifecycle job creation', async () => {
  await withServer(async base => {
    const before = jobCount();
    const response = await fetch(`${base}/api/diagnose`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symptoms: 'string' })
    });
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.match(body.error, /symptoms must be an array/);
    assert.equal(jobCount(), before);
  });
});

test('unsafe VIN and vehicle identifier types are rejected without creating jobs', async () => {
  const cases = [
    { vin: 12345 },
    { vin: { a: 1 } },
    { vehicle: { vin: 12345 } },
    { vehicle: { make: 5, model: 'Sorento' } },
    { vehicle: { make: 'Kia', model: 7 } },
    { vehicle: { make: 'Kia', model: 'Sorento', engine: 38 } },
    { vehicle: { make: 'Kia', model: 'Sorento', year: {} } }
  ];
  await withServer(async base => {
    for (const payload of cases) {
      resetJobs();
      const before = jobCount();
      const response = await fetch(`${base}/api/diagnose`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const body = await response.json();
      assert.equal(response.status, 400, JSON.stringify(payload));
      assert.equal(body.code, 'INVALID_DIAGNOSIS_INPUT');
      assert.equal(jobCount(), before, JSON.stringify(payload));
    }
  });
});

test('minimal valid diagnostic inputs still pass the pre-create guard', async () => {
  const cases = [
    { vin: 'KNDJC736385765089' },
    { symptoms: ['clunk on acceleration'] },
    { dtcEvidence: [{ code: 'P0300', source: 'SCAN_TOOL', verified: true }] },
    { vehicle: { year: 2008, make: 'Kia', model: 'Sorento' } },
    { vehicle: { year: '2008', make: 'Kia', model: 'Sorento' } }
  ];
  await withServer(async base => {
    for (const payload of cases) {
      resetJobs();
      const response = await fetch(`${base}/api/diagnose`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.ok(body.jobId);
      assert.equal(jobCount(), 1);
    }
  });
});


test('keyed first reported hold survives a contradictory downstream success or failure',async()=>{
  for(const failure of [false,true]){
    resetJobs();
    let calls=0;
    await withServer(async base=>{
      const submit=async()=>{const response=await fetch(base+'/api/diagnose',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestId:'held-insert',symptoms:['Brake pedal sinks to the floor']})});return {status:response.status,replayed:response.headers.get('idempotent-replayed'),body:await response.json()};};
      const first=await submit();
      assert.equal(first.status,409);
      assert.equal(first.body.safetyDisposition,'DO_NOT_DRIVE');
      assert.equal(first.body.result,undefined);
      const before=JSON.parse(JSON.stringify(Object.values(global.__jobs)[0]));
      // Stride R1: the hold answer is committed as this attempt's outcome
      // (revision 2); the insert-time hold itself is untouched.
      assert.equal(before.revision,2);
      assert.equal(before.diagnosisAttempt.state,'COMPLETED');
      assert.equal(before.diagnosis.result.driveDisposition,'DO_NOT_DRIVE');
      const retry=await submit();
      assert.equal(retry.status,409);
      assert.equal(retry.replayed,'true');
      assert.deepEqual(retry.body,first.body);
      assert.equal(retry.body.jobId,first.body.jobId);
      assert.equal(retry.body.safetyDisposition,'DO_NOT_DRIVE');
      assert.equal(calls,1);
      assert.deepEqual(Object.values(global.__jobs)[0],before);
    },(req,res)=>{calls++;return failure?res.status(503).json({success:false,error:'Unavailable'}):res.json({success:true,result:{primaryCause:'contradiction',urgency:'soon',safetyRisk:false}});});
  }
});

test('keyed provider failure replays the terminal DIAG_FAILED outcome without another downstream invocation',async()=>{
  let calls=0;
  await withServer(async base=>{
    const submit=async()=>{const response=await fetch(base+'/api/diagnose',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestId:'failure-replay',symptoms:['Rough idle']})});return {status:response.status,replayed:response.headers.get('idempotent-replayed'),body:await response.json()};};
    const first=await submit();
    assert.equal(first.status,503);assert.match(first.body.jobId,/^SKSK-D-/);
    const before=JSON.parse(JSON.stringify(Object.values(global.__jobs)[0]));
    assert.equal(before.status,'DIAG_FAILED');
    // Stride R1: a same-key retry replays the committed terminal failure
    // exactly (no new engine run); a new diagnosis needs a new key.
    const retry=await submit();
    assert.equal(retry.status,503);
    assert.equal(retry.replayed,'true');
    assert.deepEqual(retry.body,first.body);
    assert.equal(retry.body.jobId,first.body.jobId);
    assert.equal(before.diagnosisAttempt.state,'FAILED');
    assert.equal(calls,1);
    assert.deepEqual(Object.values(global.__jobs)[0],before);
  },(req,res)=>{calls++;return res.status(503).json({success:false,error:'Unavailable'});});
});

test('PR-B: two different VINs in one request are refused before any job exists; the same VIN in two forms is accepted', async () => {
  await withServer(async base => {
    const post = body => fetch(`${base}/api/diagnose`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const refused = await post({ vin: '1FTFW1ET1EFA00001', vehicle: { vin: '1FTFW1ET1EFA00002' }, symptoms: ['rough idle'] });
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /different vehicles/);
    assert.equal(jobCount(), 0);
    const same = await post({ vin: '1ftfw1et1efa00001', vehicle: { vin: '1FTFW-1ET1E-FA00001' }, symptoms: ['rough idle'] });
    assert.equal(same.status, 200);
    assert.equal(jobCount(), 1);
  });
});
