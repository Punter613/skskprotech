const test = require('node:test');
const assert = require('node:assert/strict');

const { runDiagnosticPipeline } = require('../src/services/pipeline.engine');
const { getVehicleRiskProfile } = require('../src/knowledge/vehicle.risk.table');

function ford54(model) {
  return runDiagnosticPipeline({
    vehicle: { year: 2008, make: 'Ford', model, engine: '5.4L Triton' },
    vin: '',
    symptoms: ['rattle on cold start'],
    codes: []
  });
}

test('Diagnose pipeline resolves common F-150 model spellings and returns explicit adapter context', () => {
  for (const model of ['F-150', 'f150', 'F 150']) {
    const result = ford54(model);
    assert.equal(result.type, 'diagnostic_plan', model);
    assert.equal(result.profile?.vehicleId, 'FORD_F150_3V_TRITON', model);
    assert.equal(result.vinBuildProfile, null, model);
    // PR-A: the adapter assesses no safety, so it must not report a safety result.
    assert.equal(Object.hasOwn(result, 'localSafetyTriggered'), false, model);
    assert.equal(Object.hasOwn(result, 'safetyNotes'), false, model);
    assert.deepEqual(result.matchedPatterns, [], model);
    assert.equal(result.assemblyData, null, model);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'dynamicRisk'), false, model);
    assert.deepEqual(result.confidence, { percentage: null, rating: 'UNKNOWN' }, model);
    assert.deepEqual(result.symptomTelemetry, {
      hasMismatchedSignals: null,
      categories: {},
      overlappingClassesCount: null
    }, model);
  }
});

test('vehicle risk lookup normalizes canonical and punctuated F-150 spellings', () => {
  for (const model of ['F-150', 'f150', 'F 150']) {
    const profile = getVehicleRiskProfile({ year: 2008, make: 'Ford', model, engine: '5.4L Triton' });
    assert.equal(profile?.vehicleId, 'FORD_F150_3V_TRITON', model);
  }
});

test('recognized vehicle does not fabricate dynamic risk when no risk engine computed it', () => {
  const result = ford54('F-150');
  assert.equal(result.profile?.vehicleId, 'FORD_F150_3V_TRITON');
  assert.equal('dynamicRisk' in result, false);
});

test('unknown vehicle remains explicit unknown context rather than missing adapter properties', () => {
  const result = runDiagnosticPipeline({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento', engine: '3.8L' },
    symptoms: ['bump on accelerator release'],
    codes: ['P0300', 'P0171']
  });

  assert.equal(result.profile, null);
  assert.ok(Object.prototype.hasOwnProperty.call(result, 'vinBuildProfile'));
  assert.ok(Object.prototype.hasOwnProperty.call(result, 'assemblyData'));
  assert.ok(Object.prototype.hasOwnProperty.call(result, 'confidence'));
  assert.ok(Object.prototype.hasOwnProperty.call(result, 'symptomTelemetry'));
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'dynamicRisk'), false);
});

test('incompatible or unspecified F150 engine never inherits EcoBoost profile', () => {
  for (const engine of ['5.0L', '6.2L', '', '3.7L', '5.0L EcoBoost']) {
    assert.equal(getVehicleRiskProfile({year:2012,make:'Ford',model:'F-150',engine}), null);
  }
  assert.equal(getVehicleRiskProfile({year:2012,make:'Ford',model:'F-150',engine:'3.5L EcoBoost'}).vehicleId, 'FORD_3.5_ECOBOOST_V1');
});

const { calibrateProbabilityArray } = require('../src/core/metrics.engine');
test('multiple verified codes do not manufacture diagnostic candidates', () => {
  const candidates = [{cause: 'Testable hypothesis', likelihood: 90}];
  assert.deepEqual(calibrateProbabilityArray(candidates, 2, false), candidates);
  assert.deepEqual(calibrateProbabilityArray([], 3, false), []);
  assert.deepEqual(calibrateProbabilityArray(candidates, 2, true), [{cause: 'Testable hypothesis', likelihood: 65}]);
  assert.equal(candidates[0].likelihood, 90);
});


test('confidence normalization distinguishes unknown from genuine numeric zero', () => {
  const { normalizeConfidence } = require('../src/core/evidence/confidence');
  for (const percentage of [null, undefined, '', ' ', false, true, [], {}, NaN, Infinity]) {
    assert.deepEqual(normalizeConfidence({ percentage, rating: 'HIGH' }), { percentage: null, rating: 'UNKNOWN' });
  }
  assert.deepEqual(normalizeConfidence({ percentage: 0 }), { percentage: 0, rating: 'LOW' });
  assert.deepEqual(normalizeConfidence({ percentage: 75, rating: 'MEDIUM' }), { percentage: 75, rating: 'MODERATE' });
});
