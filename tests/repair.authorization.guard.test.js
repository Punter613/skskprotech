'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateRepairAuthorization,
  buildStagedRepairPlan
} = require('../src/core/orchestrator/repair.authorization.guard');

test('does not authorize repair from codes or symptoms alone', () => {
  const result = evaluateRepairAuthorization({
    obdCodes: ['C1203', 'C1204', 'C1205'],
    customerStates: ['clunk when turning']
  });
  assert.equal(result.authorized, false);
  assert.equal(result.status, 'DIAGNOSIS_REQUIRED');
});

test('does not authorize repair from diagnosisVerified without a bounded fault', () => {
  const result = evaluateRepairAuthorization({ diagnosisVerified: true });
  assert.equal(result.authorized, false);
});

test('authorizes a bounded explicitly verified fault', () => {
  const result = evaluateRepairAuthorization({
    diagnosisVerified: true,
    verificationStatus: 'VERIFIED',
    evidenceTestIds: ['physical-1'],
    diagnosticTests: [{id:'physical-1', result:'Sensor physically damaged', evidenceRole:'CONFIRMS', confirmedFault:'right front wheel speed sensor'}],
    verifiedFaults: [{
      component: 'right front wheel speed sensor',
      finding: 'retaining bolt missing and sensor physically damaged'
    }]
  });
  assert.equal(result.authorized, true);
  assert.equal(result.repairScope.length, 1);
});

test('staged repair planning protects safety and downstream parts before affordability', () => {
  const plan = buildStagedRepairPlan([
    { component: 'cosmetic trim', affordabilityPriority: 5 },
    { component: 'brake hose', safetyPriority: 5, damagePropagationRisk: 4 },
    { component: 'dependent sensor', repairDependencyRisk: 4, diagnosticLeverage: 3 }
  ]);
  assert.equal(plan[0].component, 'brake hose');
  assert.equal(plan[0].stage, 1);
  assert.equal(plan.every(item => item.retestRequired), true);
});

test('standalone authorization rejects incomplete, ambiguous or non-confirming evidence', () => {
  const fault = {cause:'Fuel pump failure', component:'Fuel pump failure', finding:'Measured pressure below specification'};
  const physical = {id:'e1',evidenceRole:'CONFIRMS',confirmedFault:'Fuel pump failure',result:'Measured pressure below specification'};
  const canonical = {diagnosisVerified:true,verificationStatus:'VERIFIED',verifiedFaults:[fault],diagnosticTests:[physical],evidenceTestIds:['e1']};
  assert.equal(evaluateRepairAuthorization(canonical).authorized,true);
  for (const changes of [
    {diagnosisVerified:false}, {verificationStatus:'TESTING'}, {verificationStatus:undefined},
    {verifiedFaults:['Fuel pump failure']}, {verifiedFaults:[{component:99,finding:'Measured fault'}]},
    {verifiedFaults:[{...fault,component:'?' }]}, {verifiedFaults:[{...fault,finding:'unknown'}]},
    {verifiedFaults:[{...fault,component:'Fuel filter failure'}]},
    {diagnosticTests:[]}, {evidenceTestIds:[]}, {evidenceTestIds:['missing']},
    {evidenceTestIds:['e1','e1']}, {diagnosticTests:[physical,{...physical}]},
    ...['NEUTRAL','SUPPORTS','REFUTES'].map(evidenceRole=>({diagnosticTests:[{...physical,evidenceRole}]})),
    {diagnosticTests:[{...physical,result:'??'}]}, {diagnosticTests:[{...physical,confirmedFault:'Fuel filter failure'}]},
    {verifiedFaults:[fault,{component:'Starter failure',finding:'Measured fault'}]}
  ]) {
    const result = evaluateRepairAuthorization({...canonical,...changes});
    assert.equal(result.authorized,false,JSON.stringify(changes));
    assert.deepEqual(result.repairScope,[]);
  }
});
