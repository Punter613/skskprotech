'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {detectCriticalSafety,criticalSafetyResult}=require('../src/core/orchestrator/reported.safety');

// #372: the 17 plain-spoken phrases the Dec 22 2026 reconciliation probe found
// unmatched at main e099226 (each returned triggered:false), kept permanently,
// plus close variants. Each must hold DO NOT DRIVE with exactly one class.
const classes=text=>{const r=detectCriticalSafety([text]);return {r,classes:[...(r.flashingMil?['flashingMil']:[]),...(r.sinkingBrake?['sinkingBrake']:[]),...r.hazards]};};
const probe17=[
 ['sinkingBrake','brake failure'],['sinkingBrake','total brake failure'],['sinkingBrake','brakes gave out'],
 ['sinkingBrake','lost my brakes'],['sinkingBrake','brakes dont work'],['sinkingBrake','no brake pressure'],
 ['sinkingBrake',"can't stop"],['sinkingBrake','unable to stop'],['sinkingBrake','brake fluid leak'],
 ['sinkingBrake','brake line leaking'],
 ['fuelOdor','gas smell'],['fuelOdor','gasoline smell in cabin'],['fuelOdor','fuel smell in cabin'],
 ['steeringLoss','steering failure'],
 ['fire','flames'],['fire','smoke and flames from engine'],
 ['electricalArcing','sparks under car']
];
const variants=[
 ['sinkingBrake','cant stop the car'],['sinkingBrake','car will not stop'],['sinkingBrake','can not stop'],
 ['sinkingBrake','brakes leaking fluid'],['sinkingBrake',"brakes don't work"],['sinkingBrake','lost all brakes'],
 ['fuelOdor','smell gas in the cabin'],['fuelOdor','strong gas smell inside'],['fuelOdor','raw fuel smell'],
 ['fuelOdor','smell of gasoline inside the car'],['fuelOdor','strong fuel smell while driving'],
 ['steeringLoss','steering stopped working'],['electricalArcing','sparks coming from under the truck']
];
test('#372 front-door phrases hold DO NOT DRIVE with exactly one class',()=>{
 const failures=[];
 for(const [key,phrase] of [...probe17,...variants]){
  const {r,classes:actual}=classes(phrase);
  if(actual.length!==1||actual[0]!==key){failures.push({phrase,expected:key,actual});continue;}
  const packet=criticalSafetyResult(r);
  assert.equal(packet.driveDisposition,'DO_NOT_DRIVE',phrase);
  assert.equal(packet.repairAuthorized,false,phrase);
  assert.equal(packet.diagnosisGenerated,false,phrase);
  assert.match(packet.safetyWarning,/tow/i,phrase);
 }
 assert.equal(probe17.length,17);
 assert.deepEqual(failures,[]);
});
test('#372 fuel odor carries its own warning, never a fuel-leak or diagnosis claim',()=>{
 const packet=criticalSafetyResult(detectCriticalSafety(['gas smell in the cabin']));
 assert.match(packet.safetyWarning,/^Reported fuel odor: DO NOT DRIVE/);
 assert.match(packet.safetyWarning,/towing/);
});
test('#372 negative controls and near misses are not assessed as holds',()=>{
 const negatives=[
  'brake failure warning light is on','brake failure light','no brake failure','brakes work fine','brakes do work',
  'brake fluid level low','brake fluid flush due','no brake fluid leak','brakes gave out last year and repaired',
  "can't stop the squeal",'cannot stop the noise',
  'no gas smell','never smelled gas','gas mileage dropped','checked for fuel smell','fuel smell outside after filling up','gas smell after fill-up','gas cap smell',
  'no flames','no fire or flames','flame decal on hood',
  'steering feels loose','power steering whine','steering failure ruled out',
  'no sparks under the car','spark plug test'
 ];
 const failures=negatives.filter(p=>detectCriticalSafety([p]).triggered).map(p=>({phrase:p,actual:classes(p).classes}));
 assert.deepEqual(failures,[]);
});
test('#372 a denied new phrase does not suppress an independent affirmative hazard',()=>{
 for(const [phrase,expected] of [
  ['no gas smell, brakes gave out',['sinkingBrake']],
  ['brake failure light is off but lost my brakes',['sinkingBrake']],
  ['no flames, fuel smell in cabin',['fuelOdor']]
 ]) assert.deepEqual(classes(phrase).classes.sort(),expected.sort(),phrase);
});
