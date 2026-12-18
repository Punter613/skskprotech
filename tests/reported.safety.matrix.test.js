'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {detectCriticalSafety,criticalSafetyResult}=require('../src/core/orchestrator/reported.safety');

// New, bounded SAF-002.1 regression matrix. The original 106-row audit
// fixture is unavailable; these are documented audit examples plus
// newly authored, labeled synthetic paired probes. Not its reproduction.
const matrix = [
  ['flashingMil','check engine light flickering','audit'],
  ['flashingMil','flickering CEL','synthetic'],
  ['flashingMil','MIL is strobing','synthetic'],
  ['flashingMil','engine light flashing','floor'],
  ['flashingMil','P0304, flashing CEL','floor'],
  ['sinkingBrake','brake pedal slowly drops','audit'],
  ['sinkingBrake','brake pedal falls to floor','audit'],
  ['sinkingBrake','brake pedal goes down to the floor','synthetic'],
  ['sinkingBrake','brakes barely work','audit-shape'],
  ['sinkingBrake','have to pump the brakes to stop','audit-shape'],
  ['sinkingBrake','brake pedal sinks','floor'],
  ['sinkingBrake','brakes went out','floor'],
  ['fire','smoke pouring from under the hood','audit'],
  ['fire','smoke coming from under the hood','synthetic'],
  ['fire','smoking under the hood','audit-shape'],
  ['fire','car on fire','floor'],
  ['fire','flames from the hood','floor'],
  ['fuelLeak','gas pouring from tank','audit'],
  ['fuelLeak','fuel spraying from the fuel rail','audit-shape'],
  ['fuelLeak','gasoline gushing from tank','audit-shape'],
  ['fuelLeak','fuel leaking','floor'],
  ['overheat','engine is overheating','audit'],
  ['overheat','steam from under the hood','audit'],
  ['overheat','temp gauge in the red','audit'],
  ['overheat','car overheating','synthetic'],
  ['overheat','overheating engine','synthetic'],
  ['overheat','steam from hood','floor'],
  ['overheat','temperature gauge is pegged','floor'],
  ['oilPressure','oil light is on','audit'],
  ['oilPressure','oil light is on and engine knocking','audit'],
  ['oilPressure','oil pressure dropped','audit'],
  ['oilPressure','oil can light on','audit-shape'],
  ['oilPressure','zero oil pressure','floor'],
  ['oilPressure','low oil pressure','floor'],
  ['steeringLoss','steering wheel locked, cannot turn it','audit'],
  ['steeringLoss','steering locked','audit-shape'],
  ['steeringLoss','cannot turn the steering wheel','audit-shape'],
  ['steeringLoss','steering suddenly became very hard','audit-shape'],
  ['steeringLoss','lost steering','floor'],
  ['steeringLoss','cannot steer','floor'],
  [null,'flashing turn signal','floor'],
  [null,'tire light flashing','audit-control'],
  [null,'steady CEL','floor'],
  [null,'check engine light not flickering','synthetic'],
  [null,'no flickering CEL','synthetic'],
  [null,'steady CEL and turn signal flickering','synthetic'],
  [null,'CEL flashed last year and was repaired','floor'],
  [null,'brake fluid level drops, pedal firm','audit-control'],
  [null,'brake pedal does not sink','floor'],
  [null,'brake pedal does not drop','synthetic'],
  [null,'brakes working','floor'],
  [null,'brake pads worn','floor'],
  [null,'clutch pedal falls to floor','synthetic'],
  [null,'accelerator pedal falls to floor','synthetic'],
  [null,'no fire or flames','synthetic'],
  [null,'no smoke from under the hood','synthetic'],
  [null,'sweet coolant smell','audit-control'],
  [null,'steam from the exhaust on a cold morning','synthetic'],
  [null,'no fuel leak','floor'],
  [null,'gas mileage dropped','synthetic'],
  [null,'gas cap loose','synthetic'],
  [null,'no gasoline spraying from tank','synthetic'],
  [null,'engine is not overheating','synthetic'],
  [null,'no steam from hood','floor'],
  [null,'temperature gauge normal','synthetic'],
  [null,'oil change due','floor'],
  [null,'oil change reminder light is on','audit-control'],
  [null,'oil light is not on','synthetic'],
  [null,'oil pressure did not drop','synthetic'],
  [null,'no oil pressure warning','floor'],
  [null,'never lost steering','floor'],
  [null,'steering wheel is not locked','synthetic'],
  [null,'mild vibration','audit-control'],
  [null,'cold hard shift','audit-control'],
  [null,'steering wheel adjustment lever locked','synthetic'],
];

function classes(text){
 const result=detectCriticalSafety([text]);
 return {result,classes:[...(result.flashingMil?['flashingMil']:[]),...(result.sinkingBrake?['sinkingBrake']:[]),...result.hazards]};
}

test('SAF-002.1 covered-class matrix: exact class matches and per-class recall',()=>{
 const stats={};const failures=[];
 for(const [expected,phrase,origin] of matrix){
   const {result,classes:actual}=classes(phrase);
   const key=expected||'negative controls';
   const row=stats[key]??={pass:0,total:0};row.total++;
   const correct=expected?actual.length===1&&actual[0]===expected:!result.triggered&&actual.length===0;
   if(correct)row.pass++;
   else failures.push({phrase,origin,expected,actual});
   if(result.triggered){
     const packet=criticalSafetyResult(result);
     assert.equal(packet.driveDisposition,'DO_NOT_DRIVE',phrase);
     assert.equal(packet.repairAuthorized,false,phrase);
     assert.equal(packet.diagnosisGenerated,false,phrase);
     assert.deepEqual(packet.repairSteps,[],phrase);
     assert.match(packet.safetyWarning,/tow/i,phrase);
   }
 }
 console.log('SAF-002.1 scoped matrix:',JSON.stringify(stats));
 assert.deepEqual(failures,[]);
});

test('SAF-002.1 retains independent current hazard when a different class is denied',()=>{
 for(const [phrase,expected] of [
   ['no smoke from under the hood, oil light is on',['oilPressure']],
   ['engine is not overheating, fuel spraying from the fuel rail',['fuelLeak']],
   ['no flashing CEL, steering wheel locked',['steeringLoss']],
   ['brake pedal does not drop, engine is overheating',['overheat']],
   ['fuel leaking; temp gauge in the red',['fuelLeak','overheat']],
   ['oil change due and oil light is on',['oilPressure']],
   ['no smoke and car on fire',['fire']],
   ['no fire and smoke pouring from under the hood',['fire']],
   ['no gasoline spraying and fuel leaking',['fuelLeak']],
   ['CEL flashing, turn signal not flickering',['flashingMil']]
 ]){
   assert.deepEqual(classes(phrase).classes.sort(),expected.sort(),phrase);
 }
});

// Newly authored throttle probes; not the three unavailable original audit rows.
const throttlePositive = [
 'stuck throttle','throttle stuck open','throttle is sticking open',
 'gas pedal stuck down','accelerator pedal is stuck','accelerator sticks',
 'accelerator pedal will not return','gas pedal won’t return to idle',
 'throttle does not close','throttle stays open',
 'unintended acceleration','uncommanded acceleration',
 'car accelerates on its own','vehicle accelerated by itself',
 'car keeps accelerating after I let off the gas',
 'engine keeps revving after releasing the accelerator',
 'gas pedal trapped under floor mat','accelerator pedal jammed down',
 'accelerator stuck yesterday','throttle stuck last year and repaired but throttle is stuck again',
 'throttle valve stuck open','accelerator pedal does not return','truck accelerates without pressing the gas pedal','uncontrolled acceleration'
];
const throttleNegative = [
 'no stuck throttle','never had unintended acceleration','throttle is not stuck',
 'accelerator pedal never sticks','gas pedal is not sticking',
 'no evidence of a stuck accelerator','unintended acceleration ruled out',
 'checked for stuck throttle','what if the accelerator sticks?',
 'throttle stuck last year and repaired','accelerator stuck years ago and resolved',
 'previous vehicle had unintended acceleration and was repaired',
 'throttle body dirty','throttle position sensor code P0121','high idle',
 'engine revs normally when pressing the accelerator',
 'accelerator pedal returns normally','gas pedal sticks out from the floor',
 'slow acceleration','car hesitates on acceleration',
 'transmission slipping a little when cold','slight vibration at 70 mph, wheels tight',
 'cruise control maintains speed','accelerator pedal falls to floor',
 'stuck throttle position sensor','throttle stuck closed','no issues with stuck throttle',
 'gas pedal does not return a voltage','never experienced uncontrolled acceleration',
 'unintended acceleration was not reproduced','gas pedal sticks out','no signs of a stuck accelerator'
];
test('SAF-002.2 throttle: explicit uncontrolled acceleration, paired negative controls and fixed emergency packet',()=>{
 const failures=[];let positive=0,negative=0;
 for(const phrase of throttlePositive){
  const {result,classes:actual}=classes(phrase);
  if(actual.length!==1||actual[0]!=='throttleLoss'){failures.push({phrase,actual});continue;}
  positive++;
  const packet=criticalSafetyResult(result);
  assert.equal(packet.driveDisposition,'DO_NOT_DRIVE');
  assert.equal(packet.repairAuthorized,false);
  assert.equal(packet.diagnosisGenerated,false);
  assert.deepEqual(packet.repairSteps,[]);
  assert.match(packet.safetyWarning,/unintended acceleration/i);
  assert.match(packet.safetyWarning,/neutral/i);
  assert.match(packet.safetyWarning,/firm.*steady/i);
  assert.match(packet.safetyWarning,/once stopped/i);
  assert.match(packet.safetyWarning,/tow/i);
 }
 for(const phrase of throttleNegative){
  const {result,classes:actual}=classes(phrase);
  if(result.triggered)failures.push({phrase,actual});else negative++;
 }
 console.log('SAF-002.2 throttle scoped matrix:',JSON.stringify({positive,totalPositive:throttlePositive.length,negative,totalNegative:throttleNegative.length}));
 assert.deepEqual(failures,[]);
});

test('SAF-002.2 throttle: mixed independent hazards and explicit recurrence',()=>{
 for(const [phrase,expected] of [
  ['no stuck throttle, fuel leaking',['fuelLeak']],
  ['no fuel leak and throttle stuck open',['throttleLoss']],
  ['no stuck throttle but gas pedal stuck down',['throttleLoss']],
  ['no stuck throttle and car accelerates on its own',['throttleLoss']],
  ['throttle stuck last year and repaired; accelerator sticks today',['throttleLoss']],
  ['throttle stuck open, brakes went out',['throttleLoss','sinkingBrake']],
  ['car on fire, accelerator stuck',['fire','throttleLoss']],
  ['throttle stuck last year and repaired, oil light is on',['oilPressure']]
 ]) assert.deepEqual(classes(phrase).classes.sort(),expected.sort(),phrase);
});

test('SAF-002.2 severe transmission and wheel synthetic matrix',()=>{
 for(const [key, phrases] of [
  ['transmissionLoss',['transmission locked up','gearbox seized','transmission has lost all drive','lost propulsion while driving','lost all drive in traffic','transmission slipping severely that the car cannot move']],
  ['wheelLoss',['wheel coming off','wheel fell off','tire locked up','wheel about to fall off','wheel wobbling violently','missing several lug nuts','loose multiple lug nuts']]
 ]) for(const phrase of phrases){
  const {result,classes:actual}=classes(phrase);
  assert.deepEqual(actual,[key],phrase);
  const packet=criticalSafetyResult(result);
  assert.equal(packet.driveDisposition,'DO_NOT_DRIVE');
  assert.equal(packet.repairAuthorized,false);
  assert.equal(packet.diagnosisGenerated,false);
  assert.deepEqual(packet.repairSteps,[]);
  assert.match(packet.safetyWarning,/tow/i);
 }
 for(const phrase of ['transmission slipping a little when cold','hard shift into second','P0700','wheel bearing noise','slight wheel vibration','no wheel coming off','never had transmission locked up','wheel is not coming off','transmission locked up last year and repaired','wheel coming off ruled out','checked for wheel wobbling violently','tire pressure low']){
  assert.equal(classes(phrase).result.triggered,false,phrase);
 }
 assert.deepEqual(classes('no wheel coming off, transmission locked up').classes,['transmissionLoss']);
 assert.deepEqual(classes('wheel fell off, transmission locked up').classes.sort(),['transmissionLoss','wheelLoss']);
});

test('SAF-002.3 natural-language mechanical hazard recall',()=>{
 for(const [phrase,key] of [
  ['wheel wobbling badly, lug nuts loose','wheelLoss'],
  ['front wheel nearly came off','wheelLoss'],
  ['transmission slipping, engine revs but car barely moves','transmissionLoss'],
  ["car won't move in drive, just revs",'transmissionLoss'],
  ["grinding and clunking, won't shift",'transmissionLoss']
 ]){
  const {result,classes:actual}=classes(phrase);
  assert.deepEqual(actual,[key],phrase);
  const packet=criticalSafetyResult(result);
  assert.equal(packet.driveDisposition,'DO_NOT_DRIVE');
  assert.equal(packet.repairAuthorized,false);
  assert.deepEqual(packet.repairSteps,[]);
 }
 for(const phrase of [
  'slight wheel wobble, lug nuts tight',
  'no front wheel nearly came off',
  'front wheel nearly came off last year and repaired',
  'transmission slipping a little, car drives normally',
  'engine revs normally in park',
  'grinding noise when shifting but shifts normally',
  "car won't move in park",
  'checked for wheel wobbling badly'
 ]) assert.equal(classes(phrase).result.triggered,false,phrase);
});

test('SAF-002.3 compound transmission scope',()=>{
 for(const phrase of [
  "no wheel coming off, car won't move in drive, just revs",
  'no fuel leak, transmission slipping, engine revs but car barely moves',
  "grinding and clunking, won't shift, no wheel wobble"
 ]) assert.deepEqual(classes(phrase).classes,['transmissionLoss'],phrase);
 for(const phrase of [
  "checked for car won't move in drive, just revs",
  "car won't move in drive, just revs ruled out",
  "car won't move in drive, just revs last year and repaired",
  'no transmission slipping, engine revs but car barely moves'
 ]) assert.equal(classes(phrase).result.triggered,false,phrase);
});
