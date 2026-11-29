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
