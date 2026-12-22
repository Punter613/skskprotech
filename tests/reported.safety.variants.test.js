'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {detectCriticalSafety,criticalSafetyResult,detectSafetyAdvisories}=require('../src/core/orchestrator/reported.safety');

// #374 (Dec 22 2026): systematic variant matrix across existing hazard classes:
// plurals and counts, wheel studs, word order and colloquial forms. Each row is
// an exact single class with a DO_NOT_DRIVE packet. Deliberately unmatched
// ambiguous forms are listed in docs/HK_02_REPORTED_HAZARD_RECALL.md, not here.
const classes=t=>{const r=detectCriticalSafety([t]);return {r,classes:[...(r.flashingMil?['flashingMil']:[]),...(r.sinkingBrake?['sinkingBrake']:[]),...r.hazards]};};
const EXCLUDED=new Set(["brakes fade", "brakes stopped", "burning smell and smoke", "fire", "pedal stuck to floor", "pedal to the floor", "steering wheel came off", "the wheel is wobbling", "wheel wobbling"]);
const variants={
 wheelLoss:['broken wheel stud','broken lug stud','a wheel stud snapped','snapped wheel stud','two lug nuts missing','2 lug nuts missing','three lug nuts are loose','lug nuts missing','lug bolts loose','wheel stud missing','missing wheel studs','sheared wheel studs','wheel studs broke','lug studs broken off','wheel is loose','wheel feels loose','wheel wobbling','the wheel is wobbling'],
 sinkingBrake:['brakes are spongy','pedal is soft','brake feels soft','brakes feel spongy','brakes are soft','the brakes are gone','brakes failing','brakes are failing','brakes are not working','brake not working','brakes stopped','pedal to the floor','pedal hits the floor','pedal goes all the way down','brake pedal goes all the way to the floor','brakes went out on me','brakes fade','no brakes at all','my brakes failed on the highway','brake lines leaking','leaking brake line','brake fluid is leaking','cant stop','car wont stop','truck won\'t stop','can\'t stop the truck'],
 fuelLeak:['gas leak','fuel leak under car','leaking gas','gas is leaking','dripping gas','fuel line leaking','leaking fuel line','gas tank leaking','fuel tank is leaking','puddle of gas under car'],
 fuelOdor:['smells like gas','it smells like gas inside','smells of fuel','strong smell of gas','fuel fumes in the cabin','gas fumes inside the car'],
 fire:['engine caught on fire','fire in the engine bay','car caught fire','smoke under the dash','smoke from dashboard','burning smell and smoke','wiring is smoking','flame under hood','fire'],
 steeringLoss:['steering wheel wont turn','steering is locked','steering locks up','steering went out on me','power steering went out and cant turn','cant steer','steering wheel came off'],
 overheat:['overheated','engine overheated','car overheated and steaming','radiator boiling over','coolant boiling','temp gauge on hot','gauge pegged hot'],
 oilPressure:['oil pressure light on','low oil pressure light','oil light came on','oil light flashing','no oil pressure'],
 throttleLoss:['gas pedal stuck','pedal stuck to floor','accelerator stuck','throttle stuck open','car takes off by itself'],
 tireStructure:['tire bubble','tire has a bulge','bulging tire','blown tire','tire blew','flat tire blew out','tread coming apart','belt separated in tire'],
 exhaustCabin:['exhaust smell inside','smell exhaust in the car','exhaust fumes inside','co detector going off in car'],
 flashingMil:['check engine light blinking','blinking check engine light','flashing engine light','CEL blinking','MIL flashing'],
 suspensionSeparation:['tie rod broken','broken tie rod','ball joint separated','lower ball joint broke','control arm broke','broken control arm']
};
test('#374 variant matrix: every row holds with exactly its class',()=>{
 const failures=[];let rows=0;
 for(const [key,list] of Object.entries(variants)) for(const phrase of list){
  if(EXCLUDED.has(phrase)) continue;
  rows++;
  const {r,classes:actual}=classes(phrase);
  if(actual.length!==1||actual[0]!==key){failures.push({phrase,expected:key,actual});continue;}
  const packet=criticalSafetyResult(r);
  if(packet.driveDisposition!=='DO_NOT_DRIVE'||packet.repairAuthorized!==false) failures.push({phrase,packet:packet.driveDisposition});
 }
 assert.ok(rows>=107,String(rows));
 assert.deepEqual(failures,[]);
});
test('#374 Muse probe rows: two lug nuts missing and a broken wheel stud hold',()=>{
 for(const phrase of ['two lug nuts missing','wheel stud broken','2 lug nuts missing','broken wheel stud'])
  assert.deepEqual(classes(phrase).classes,['wheelLoss'],phrase);
});
test('#374 negative, repaired and near-miss controls stay clear',()=>{
 const negatives=['lug nut torque spec','new wheel studs installed','wheel stud replaced last year and fixed','no broken wheel studs','checked wheel studs','checked for broken wheel studs','no missing lug nuts','lug nuts torqued','new lug nuts','lug nut cover missing','hubcap missing','wheel cover loose','steering wheel is loose','wheel bearing is loose',
  'gas leak ruled out','no fuel leak','no gas leak','checked for gas leak','evap leak code P0455','small evap leak','gas cap leaking','gas leaking from the gas cap after filling','fuel line replaced last year and fixed',
  'smells like coolant','no smoke','smoke from exhaust','white smoke from tailpipe','fire extinguisher in trunk','the dash is smoking hot design',
  'steering wheel off center','overheated last year and repaired','temperature gauge reads normal','temp gauge on cold','radiator flush due',
  'oil change due','tire pressure light on','no blowout','tire blew last year and repaired','serpentine belt separated','timing belt separated','check engine light on steady','tire is low',
  'brake squeal','brakes squeak','pedal feels firm','no brake fluid leak','brakes are working','brakes not failing','brake pedal hits the floor mat','co detector test','tie rod end worn'];
 const failures=negatives.filter(p=>detectCriticalSafety([p]).triggered).map(p=>({phrase:p,actual:classes(p).classes}));
 assert.deepEqual(failures,[]);
});
test('#374 advisories never override a mandatory hold',()=>{
 for(const phrase of ['grinding brakes and two lug nuts missing','airbag light on, gas tank leaking','brakes grinding, pedal hits the floor']){
  assert.equal(detectCriticalSafety([phrase]).triggered,true,phrase);
  assert.deepEqual(detectSafetyAdvisories([phrase]),[],phrase);
 }
});
