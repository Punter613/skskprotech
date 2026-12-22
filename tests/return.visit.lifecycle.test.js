'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createJob, getJob, createReturnVisit, findReturnVisits } = require('../src/services/job.lifecycle');

function clone(value) { return JSON.parse(JSON.stringify(value)); }

test('return visit creates a fresh linked lifecycle without mutating prior history', async () => {
  global.__jobs = {};
  const prior = await createJob({
    customer: { name: 'Return Customer', phone: '555-0100' },
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento', vin: 'KNDJC736385765089', mileage: 120000 },
    customerStates: ['original complaint']
  });
  const before = clone(await getJob(prior.jobId));

  const visit = await createReturnVisit(prior.jobId, {
    mileage: 121250,
    customerStates: ['follow-up complaint']
  });

  assert.notEqual(visit.jobId, prior.jobId);
  assert.equal(visit.status, 'DIAGNOSING');
  assert.deepEqual(visit.relationship, {
    type: 'RETURN_VISIT',
    priorLifecycleNumber: prior.jobId,
    rootLifecycleNumber: prior.jobId,
    createdFromPriorAt: visit.relationship.createdFromPriorAt
  });
  assert.equal(visit.customer.name, prior.customer.name);
  assert.equal(visit.vehicle.vin, prior.vehicle.vin);
  assert.equal(visit.vehicle.mileage, 121250);
  assert.deepEqual(visit.intake.customerStates, ['follow-up complaint']);
  assert.equal(visit.diagnosis, null);
  assert.equal(visit.estimate, null);
  assert.equal(visit.invoice, null);

  const after = clone(await getJob(prior.jobId));
  assert.deepEqual(after, before);

  const children = await findReturnVisits(prior.jobId);
  assert.deepEqual(children.map(job => job.jobId), [visit.jobId]);
});

test('return visit chains retain the original root lifecycle', async () => {
  global.__jobs = {};
  const root = await createJob({ vehicle: { year: 2008, make: 'Kia', model: 'Sorento' } });
  const second = await createReturnVisit(root.jobId, {});
  const third = await createReturnVisit(second.jobId, {});
  assert.equal(third.relationship.priorLifecycleNumber, second.jobId);
  assert.equal(third.relationship.rootLifecycleNumber, root.jobId);
});

test('Estimate Center exposes immutable return-visit workflow', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'estimate-center.html'), 'utf8');
  assert.match(html, /Create Return Visit/);
  assert.match(html, /return-visit/);
  assert.match(html, /historical job is never rewritten/i);
});

test('return visits traverse pre-existing linked history, fail closed for missing or foreign ancestors, and never inherit commercial data',async()=>{
  global.__jobs={};
  const {addTest,patchJob}=require('../src/services/job.lifecycle');
  const root=await createJob({vehicle:{make:'Chevrolet',model:'Malibu'}},'shop-a');
  await addTest(root.jobId,{id:'critical',name:'Stationary check',result:'Brake pedal sinks to floor'},'shop-a');
  // Simulate a legacy unheld return visit created before safety propagation.
  const legacy=await createJob({vehicle:{make:'Chevrolet',model:'Malibu'}},'shop-a');
  await patchJob(legacy.jobId,{relationship:{type:'RETURN_VISIT',priorLifecycleNumber:root.jobId,rootLifecycleNumber:root.jobId}},'shop-a');
  const next=await createReturnVisit(legacy.jobId,{},'shop-a');
  assert.equal(next.diagnosis.result.driveDisposition,'DO_NOT_DRIVE');
  assert.equal(next.diagnosis.inheritedSafetyHold.sourceLifecycleNumber,root.jobId);
  assert.equal(next.diagnosis.inheritedSafetyHold.priorLifecycleNumber,legacy.jobId);
  assert.equal(await createReturnVisit(root.jobId,{},'shop-b'),null);
  const broken=await createJob({},'shop-b');
  await patchJob(broken.jobId,{relationship:{type:'RETURN_VISIT',priorLifecycleNumber:root.jobId,rootLifecycleNumber:root.jobId}},'shop-b');
  const count=Object.keys(global.__jobs).length;
  await assert.rejects(createReturnVisit(broken.jobId,{},'shop-b'),/safety history could not be resolved/);
  assert.equal(Object.keys(global.__jobs).length,count);
  await patchJob(broken.jobId,{relationship:{type:'RETURN_VISIT',priorLifecycleNumber:broken.jobId,rootLifecycleNumber:broken.jobId}},'shop-b');
  await assert.rejects(createReturnVisit(broken.jobId,{},'shop-b'),/safety history could not be resolved/);
  assert.equal(Object.keys(global.__jobs).length,count);
});
