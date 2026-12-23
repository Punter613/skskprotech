'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {detectCriticalSafety,criticalSafetyResult,detectSafetyAdvisories}=require('../src/core/orchestrator/reported.safety');

// PR-A (owner ruling Brian, Dec 23 2026): the six SAF-002 residual misses
// found at fac5518 are all DO NOT DRIVE. Permanent regression rows, each with
// exactly its class, plus negation and near-miss controls that must not hold.
const classes=t=>{const r=detectCriticalSafety([t]);return {r,classes:[...(r.flashingMil?['flashingMil']:[]),...(r.sinkingBrake?['sinkingBrake']:[]),...r.hazards]};};
const ruled={
 exhaustCabin:['CO alarm in truck','co detector going off','carbon monoxide alarm beeping','CO alarm went off in the car'],
 tireStructure:['tire cords showing','steel belts showing','steel belts showing on tire','cords showing on the front tire','exposed steel belts on the tire','tire belts are exposed'],
 parkingBrakeHold:['parking brake does not hold','parking brake doesn\'t hold','emergency brake won\'t hold','e-brake not holding','handbrake doesnt hold'],
 hoodObstruction:['hood latch broken, hood pops up','hood latch broken','broken hood latch','hood keeps popping up','hood latch won\'t latch'],
 electricalArcing:['battery cables sparking','battery terminals arcing','sparking at the battery terminal'],
 fire:['wires melting under dash','melted wires under the dash','burning wires','wire is melting']
};
const controls=['no CO alarm','CO alarm checked, not going off','never had a CO alarm go off','no cords showing','tire cords not showing','check for cords showing on tire',
 'serpentine belt showing cracks','timing belt showing wear','belts showing wear','parking brake holds fine','parking brake light on','parking brake does not release',
 'parking brake sticks','what if the parking brake does not hold','parking brake not holding last year fixed','hood latch fine','hood latch replaced last year fixed',
 'pop the hood up','popped the hood to check oil','hood release cable broken','no battery cables sparking','battery cables corroded','battery cable loose',
 'extension cord sparking','wires not melting','wire harness connector loose','headlight wires loose','CO2 level'];

test('PR-A: the six ruled residuals hold with exactly their class and a DO_NOT_DRIVE packet',()=>{
 const failures=[];
 for(const [key,list] of Object.entries(ruled)) for(const phrase of list){
  const {r,classes:actual}=classes(phrase);
  if(actual.length!==1||actual[0]!==key){failures.push({phrase,expected:key,actual});continue;}
  const packet=criticalSafetyResult(r);
  if(packet.driveDisposition!=='DO_NOT_DRIVE'||packet.repairAuthorized!==false||!packet.safetyWarning) failures.push({phrase,packet:packet.driveDisposition});
  if(detectSafetyAdvisories([phrase]).length) failures.push({phrase,advisory:true});
 }
 assert.deepEqual(failures,[]);
});

test('PR-A: Brian\'s exact six phrases hold',()=>{
 for(const phrase of ['CO alarm in truck','tire cords showing','steel belts showing','parking brake does not hold','wires melting under dash','hood latch broken, hood pops up','battery cables sparking'])
  assert.equal(detectCriticalSafety([phrase]).triggered,true,phrase);
});

test('PR-A: negation, history and near-miss controls do not hold',()=>{
 const held=controls.filter(phrase=>detectCriticalSafety([phrase]).triggered);
 assert.deepEqual(held,[]);
});

test('PR-A: a denied residual does not suppress a separate affirmative report',()=>{
 const r=detectCriticalSafety(['no CO alarm','parking brake does not hold']);
 assert.deepEqual(r.hazards,['parkingBrakeHold']);
 assert.match(criticalSafetyResult(r).safetyWarning,/parking brake that does not hold/);
});
