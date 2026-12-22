'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {detectCriticalSafety,criticalSafetyResult,detectSafetyAdvisories}=require('../src/core/orchestrator/reported.safety');

// #375 owner ruling (Brian, Dec 22 2026, Hammer and Muse concurring on the
// holds): brake fade and burning smell + smoke HOLD; a wobble without a
// severity word is an advisory; bare "fire", "brakes stopped" and "pedal to the
// floor" get a clarification prompt that never holds.
const classes=t=>{const r=detectCriticalSafety([t]);return {r,classes:[...(r.flashingMil?['flashingMil']:[]),...(r.sinkingBrake?['sinkingBrake']:[]),...r.hazards]};};
test('#375 brake fade and burning smell with smoke hold DO NOT DRIVE',()=>{
 for(const [key,phrase] of [
  ['sinkingBrake','brakes fade'],['sinkingBrake','brake fade on hills'],['sinkingBrake','brakes fading going downhill'],['sinkingBrake','brakes started to fade'],
  ['sinkingBrake','brake pedal to the floor'],
  ['fire','burning smell and smoke'],['fire','smoke and a burning smell'],['fire','smells like something burning and smoke from the hood']
 ]){
  const {r,classes:actual}=classes(phrase);
  assert.deepEqual(actual,[key],phrase);
  assert.equal(criticalSafetyResult(r).driveDisposition,'DO_NOT_DRIVE',phrase);
 }
});
test('#375 wobble advisory and clarification prompts never hold',()=>{
 for(const [key,phrase] of [
  ['wheelWobble','wheel wobbling'],['wheelWobble','the wheel is wobbling'],['wheelWobble','tire wobbles at 60'],['wheelWobble','wobbly wheel'],
  ['clarifyFire','fire'],['clarifyFire','there was a fire'],
  ['clarifyBrakesStopped','brakes stopped'],['clarifyBrakesStopped','my brakes stopped'],
  ['clarifyPedalFloor','pedal to the floor']
 ]){
  assert.equal(detectCriticalSafety([phrase]).triggered,false,phrase);
  const advisories=detectSafetyAdvisories([phrase]);
  assert.deepEqual(advisories.map(a=>a.class),[key],phrase);
  if(key.startsWith('clarify')){
   assert.match(advisories[0].message,/tell us/,phrase);
   assert.match(advisories[0].message,/not a driving hold, and it does not mean the vehicle is safe/,phrase);
  }
 }
 assert.equal(detectCriticalSafety(['wheel wobbles violently']).triggered,true,'a severe wobble still holds');
});
test('#375 negative controls: no hold and no advisory',()=>{
 const negatives=['no brake fade','brake fade ruled out','paint fade','headlight fade','burning smell from new brakes','no wheel wobble','fire extinguisher in trunk','misfire','fire up the engine','brakes stopped squealing','gas pedal to the floor','i put the gas pedal to the floor','the car stopped'];
 const failures=negatives.filter(p=>detectCriticalSafety([p]).triggered||detectSafetyAdvisories([p]).length).map(p=>({phrase:p,hold:classes(p).classes,advisories:detectSafetyAdvisories([p]).map(a=>a.class)}));
 assert.deepEqual(failures,[]);
});
test('#375 a hold suppresses wobble and clarification prompts',()=>{
 for(const phrase of ['wheel wobbling and two lug nuts missing','brakes stopped, brake fade on hills','fire, car on fire']){
  assert.equal(detectCriticalSafety([phrase]).triggered,true,phrase);
  assert.deepEqual(detectSafetyAdvisories([phrase]),[],phrase);
 }
});

// #376: Muse's #375 probe found word-order gaps for a severe wobble or shake.
test('#376 a severity word before the noun, or a severe shake, holds as wheelLoss',()=>{
 for(const phrase of ['severe wheel wobble','bad wheel wobble','violent wheel wobble','bad front wheel shake','wheel shaking badly','wheel wobbling badly']){
  const {r,classes:actual}=classes(phrase);
  assert.deepEqual(actual,['wheelLoss'],phrase);
  assert.equal(criticalSafetyResult(r).driveDisposition,'DO_NOT_DRIVE',phrase);
 }
});
test('#376 a shake or wobble without severity stays an advisory; controls stay clear',()=>{
 for(const phrase of ['front wheel wobbling at speed','wheel shaking','wheel shakes at 60']){
  assert.equal(detectCriticalSafety([phrase]).triggered,false,phrase);
  assert.deepEqual(detectSafetyAdvisories([phrase]).map(a=>a.class),['wheelWobble'],phrase);
 }
 for(const phrase of ['steering wheel shakes','no bad wheel wobble','wheel shaking badly last year and repaired','bad wheel bearing','severe wheel bearing noise'])
  assert.equal(detectCriticalSafety([phrase]).triggered,false,phrase);
});

// #376 owner ruling (Brian, Dec 22 2026): a shaking steering wheel warns.
test('#376 steering-wheel shake is a steeringShake advisory, never a hold',()=>{
 for(const phrase of ['steering wheel shaking badly','steering wheel shakes','steering wheel wobbles','steering wheel vibrates at 70','shaky steering wheel','death wobble','steering wheel shimmy when braking']){
  assert.equal(detectCriticalSafety([phrase]).triggered,false,phrase);
  const advisories=detectSafetyAdvisories([phrase]);
  assert.deepEqual(advisories.map(a=>a.class),['steeringShake'],phrase);
  assert.match(advisories[0].message,/safety assessment required/,phrase);
 }
 for(const phrase of ['steering wheel off center','steering wheel cover']) assert.deepEqual(detectSafetyAdvisories([phrase]),[],phrase);
});
test('#376 "no steering" still holds, but a denied steering complaint no longer reads as steering loss',()=>{
 for(const phrase of ['no steering','no steering at all','lost steering']) assert.deepEqual(classes(phrase).classes,['steeringLoss'],phrase);
 for(const phrase of ['no steering wheel shake','no steering issues','no steering noise']) assert.equal(detectCriticalSafety([phrase]).triggered,false,phrase);
});
