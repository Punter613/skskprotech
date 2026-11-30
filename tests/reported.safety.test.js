'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {reportedFlashingMil, applyReportedSafety} = require('../src/core/orchestrator/reported.safety');
test('reported flashing MIL triggers without verified codes', () => {
  for (const s of ['P0304, flashing CEL','check engine light is flashing','blinking MIL','check-engine light flashes','CEL: blinking','MIL keeps flashing under load','CEL flashed yesterday']) assert.equal(reportedFlashingMil([s]),true,s);
  for (const s of ['steady CEL','P0304','flashing turn signal','CEL is not flashing','no flashing CEL','CEL flashed last year and was repaired']) assert.equal(reportedFlashingMil([s]),false,s);
});
test('safety floor overrides monitor and removes road-test recommendations', () => {
  const out = applyReportedSafety({urgency:'monitor',safetyRisk:false,recommendedTests:['road test'],notes:'Unconfirmed'},true);
  assert.equal(out.urgency,'immediate'); assert.equal(out.safetyRisk,true);
  assert.match(out.notes,/stop driving/); assert.ok(!out.recommendedTests.includes('road test'));
  const original = {urgency:'monitor'}; assert.equal(applyReportedSafety(original,false),original);
});

test('reported safety removes contradictory and unknown provider fields', () => {
  const out = applyReportedSafety({primaryCause:'drive home',notes:'drive home',proTips:['drive home'],repairSteps:['drive home'],additionalChecks:['drive home'],extra:'drive home',dtcProvenance:{excludedCount:1}},true);
  assert.doesNotMatch(JSON.stringify(out), /drive home/);
  assert.equal(out.dtcProvenance.excludedCount,1);
  assert.match(out.safetyWarning,/stop driving/);
});

test('sinking brake detection distinguishes reported hazard from unrelated observations', () => {
  const {reportedSinkingBrake, criticalSafetyResult} = require('../src/core/orchestrator/reported.safety');
  for (const s of ['brake pedal sinks', 'brake pedal goes to floor', 'brake pedal sank', 'brake pedal slowly falls']) assert.equal(reportedSinkingBrake([s]),true,s);
  for (const s of ['brake pedal does not sink', 'brake pads worn', 'brake fluid level drops', 'brake pedal firm']) assert.equal(reportedSinkingBrake([s]),false,s);
  const out = criticalSafetyResult({flashingMil:true,sinkingBrake:true});
  assert.match(out.safetyWarning,/flashing check-engine/);
  assert.match(out.safetyWarning,/sinking brake pedal/);
  assert.equal(out.driveDisposition,'DO_NOT_DRIVE');
});

test('critical safety merge locks safety fields over AI output and strips drive-required steps', () => {
  const {criticalSafetyResult, mergeCriticalSafetyDiagnosis} = require('../src/core/orchestrator/reported.safety');
  const critical = criticalSafetyResult({flashingMil: false, sinkingBrake: true}, {verifiedCount: 0});
  const out = mergeCriticalSafetyDiagnosis({
    urgency: 'monitor', safetyRisk: false, safetyWarning: '', driveDisposition: 'OK', repairAuthorized: true,
    primaryCause: 'Master cylinder internal bypass', dtcProvenance: {verifiedCount: 99},
    recommendedTests: ['Engine off, hold steady pedal pressure and record pedal drop', 'Road test at 30 mph', 'Test drive and brake hard', 'Monitor pedal while driving'],
    proTips: ['Keep driving until parts arrive', 'Bench-check pedal free play'],
    repairSteps: ['Inspect lines for external leaks'],
    probability: [{cause: 'Master cylinder bypass', likelihood: 80}, {cause: 'Safe to drive', likelihood: 20}],
    notes: 'Bypass likely. It is okay to drive gently. Check reservoir level.',
    safeToDrive: true, driveAdvice: 'drive home', estimatedRepairTime: 'Drive home first. 1.5 hours.'
  }, critical);
  assert.equal('safeToDrive' in out, false);
  assert.equal('driveAdvice' in out, false);
  assert.equal(out.estimatedRepairTime, '1.5 hours.');
  assert.equal(out.urgency, 'immediate');
  assert.equal(out.safetyRisk, true);
  assert.equal(out.safetyWarning, critical.safetyWarning);
  assert.equal(out.driveDisposition, 'DO_NOT_DRIVE');
  assert.equal(out.repairAuthorized, false);
  assert.equal(out.safetyTriage, 'DETERMINISTIC');
  assert.equal(out.diagnosisGenerated, true);
  assert.deepEqual(out.dtcProvenance, {verifiedCount: 0});
  assert.equal(out.primaryCause, 'Master cylinder internal bypass');
  assert.equal(out.recommendedTests[0], critical.recommendedTests[0]);
  assert.equal(out.recommendedTests.at(-1), critical.recommendedTests.at(-1));
  assert.ok(out.recommendedTests.includes('Engine off, hold steady pedal pressure and record pedal drop'));
  for (const text of ['Road test at 30 mph', 'Test drive and brake hard', 'Monitor pedal while driving']) assert.ok(!out.recommendedTests.includes(text), text);
  assert.deepEqual(out.proTips, ['Bench-check pedal free play']);
  assert.deepEqual(out.repairSteps, ['Inspect lines for external leaks']);
  assert.deepEqual(out.probability.map(p => p.cause), ['Master cylinder bypass']);
  assert.ok(out.notes.startsWith(critical.safetyWarning));
  assert.doesNotMatch(out.notes, /okay to drive/i);
  assert.match(out.notes, /Check reservoir level/);
  const fallback = mergeCriticalSafetyDiagnosis({primaryCause: 'Road test required to find cause'}, critical);
  assert.equal(fallback.primaryCause, critical.primaryCause);
});

test('expanded critical observations and explicit negatives', () => {
 const {detectCriticalSafety,criticalSafetyResult}=require('../src/core/orchestrator/reported.safety');
 for(const text of ['engine light flashing','SES flashing','no brakes','brakes went out','pedal goes to floor','car on fire','fuel leaking','steam from hood','zero oil pressure','no oil pressure','low oil pressure','lost oil pressure','loss of oil pressure','lost steering']){
  const detected=detectCriticalSafety([text]);assert.equal(detected.triggered,true,text);
  const result=criticalSafetyResult(detected);assert.equal(result.driveDisposition,'DO_NOT_DRIVE');assert.equal(result.repairAuthorized,false);assert.equal(result.diagnosisGenerated,false);assert.ok(result.safetyWarning);
 }
 for(const text of ['engine light not flashing','brakes working','no fuel leak','no steam from hood','no oil pressure warning','never lost steering','car was on fire last year and repaired','brakes went out last year and repaired','steady CEL','oil change due','not low oil pressure','not zero oil pressure','not lost oil pressure','not no oil pressure','never had low oil pressure','no low oil pressure','never had a fuel leak','never had loss of oil pressure','no fuel leaking','never had a gasoline leak','never had loss of steering']){
  assert.equal(detectCriticalSafety([text]).triggered,false,text);
 }
 assert.deepEqual(detectCriticalSafety(['not low oil pressure, fuel leaking']).hazards,['fuelLeak']);
 assert.deepEqual(detectCriticalSafety(['never had a fuel leak, no oil pressure']).hazards,['oilPressure']);
 const both=criticalSafetyResult(detectCriticalSafety(['fuel leaking','lost steering']));assert.match(both.safetyWarning,/fuel leak/i);assert.match(both.safetyWarning,/steering loss/i);
});
