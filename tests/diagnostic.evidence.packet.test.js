'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_OBSERVATIONS,
  MAX_EVIDENCE_EXCERPT,
  buildDiagnosticEvidencePacket,
  compactDiagnosticEvidencePacket
} = require('../src/core/evidence/diagnostic.evidence.packet');

function verifiedDtc(code) {
  return { code, source: 'SCAN_TOOL', verified: true };
}

function build(overrides = {}) {
  return buildDiagnosticEvidencePacket({
    vin: 'KNDJC735785123456',
    mileage: 150000,
    vehicle: {
      year: 2008,
      make: 'Kia', model: 'Sorento',
      engine: '3.8L',
      drivetrain: '4WD',
      componentData: {
        brakes: { padThicknessMm: 0, brakeFluidAgeMonths: '18' },
        tires: { treadDepth32nds: '1.5' },
        electrical: { batteryVoltageV: '12.2' }
      }
    },
    customerObservations: ['repetitive bump on accelerator release', 'clunk at full steering lock'],
    mechanicObservations: ['CV axles replaced', 'upper control arms replaced', 'lower ball joints replaced'],
    dtcEvidence: [verifiedDtc('p0300'), verifiedDtc('P0171')],
    deterministicProfile: null,
    oemReferences: [],
    tsbReferences: [],
    sources: [],
    ...overrides
  });
}

test('canonical packet separates observations, completed work, verified DTCs, provenance, and trusted measurements', () => {
  const packet = build();

  assert.equal(packet.schemaVersion, 2);
  assert.equal(packet.stage, 'DIAGNOSE');
  assert.equal(packet.vehicle.make, 'Kia');
  assert.deepEqual(packet.dtcs, ['P0300', 'P0171']);
  assert.equal(packet.dtcProvenance.policy, 'VERIFIED_SCAN_TOOL_ONLY');
  assert.equal(packet.dtcProvenance.verifiedCount, 2);
  assert.equal(packet.dtcProvenance.excludedCount, 0);
  assert.deepEqual(packet.observations.customer, [
    'repetitive bump on accelerator release',
    'clunk at full steering lock'
  ]);
  assert.ok(packet.observations.completedWork.includes('cv axle'));
  assert.ok(packet.observations.completedWork.includes('upper control arm'));
  assert.ok(packet.observations.completedWork.includes('lower ball joint'));
  assert.equal(packet.measurements.trust, 'TRUSTED_PRE_TAG_INPUT');
  assert.equal(packet.measurements.values.brakes.padThickness, 0, 'real zero must survive');
  assert.equal(packet.measurements.values.brakes.brakeFluid, 18);
  assert.equal(packet.measurements.values.tires.treadDepth, 1.5);
  assert.equal(packet.measurements.values.electrical.batteryVoltage, 12.2);
});

test('unverified, reported, and placeholder DTC values are excluded from model-facing packet', () => {
  const packet = build({
    dtcEvidence: [
      { code: 'P0300', source: 'SCAN_TOOL', verified: true },
      { code: 'P0171', source: 'PLACEHOLDER', verified: false },
      { code: 'U0100', source: 'MANUAL_ENTRY', verified: false },
      { code: 'B1234', source: 'CUSTOMER_REPORTED', verified: false }
    ]
  });

  assert.deepEqual(packet.dtcs, ['P0300']);
  assert.equal(packet.dtcProvenance.verifiedCount, 1);
  assert.equal(packet.dtcProvenance.excludedCount, 3);
  const modelFacing = compactDiagnosticEvidencePacket(packet);
  assert.doesNotMatch(modelFacing, /P0171|U0100|B1234/);
});

test('legacy bare DTC arrays fail closed because they do not prove source provenance', () => {
  const packet = build({ dtcEvidence: [], dtcs: ['P0300', 'P0171'] });
  assert.deepEqual(packet.dtcs, []);
  assert.equal(packet.dtcProvenance.verifiedCount, 0);
  assert.equal(packet.dtcProvenance.excludedCount, 2);
  assert.doesNotMatch(compactDiagnosticEvidencePacket(packet), /P0300|P0171/);
});

test('evidence references remain bounded while preserving source, matched signals, and supporting excerpt', () => {
  const longText = `P0300 supporting statement. ${'evidence '.repeat(300)}`;
  const packet = build({
    tsbReferences: [{
      sourceAuthority: 'NHTSA_BULK',
      bulletinNumber: 'KT-TEST-001',
      title: 'Engine performance bulletin',
      relevanceScore: 42,
      matchedSignals: ['DTC:P0300', 'OVERLAP:engine-performance'],
      bodyText: longText
    }]
  });

  const ref = packet.evidence.tsbs[0];
  assert.equal(ref.source, 'NHTSA_BULK');
  assert.equal(ref.bulletinNumber, 'KT-TEST-001');
  assert.equal(ref.relevanceScore, 42);
  assert.ok(ref.matchedSignals.includes('DTC:P0300'));
  assert.ok(ref.excerpt.includes('P0300 supporting statement'));
  assert.ok(ref.excerpt.length <= MAX_EVIDENCE_EXCERPT);
});

test('packet is bounded and excludes live ODI/retrieval-only metadata from model context', () => {
  const packet = build({
    customerObservations: Array.from({ length: 30 }, (_, i) => `customer observation ${i} ${'x'.repeat(900)}`),
    sources: ['LEMON_MANUALS', 'NHTSA_BULK', 'NHTSA_ODI'],
    keywords: ['this-must-never-enter-the-packet']
  });

  assert.equal(packet.observations.customer.length, MAX_OBSERVATIONS);
  assert.ok(packet.observations.customer.every(item => item.length <= 500));
  assert.deepEqual(packet.evidence.sources, ['LEMON_MANUALS', 'NHTSA_BULK']);
  assert.doesNotMatch(compactDiagnosticEvidencePacket(packet), /this-must-never-enter-the-packet/);
});

test('invalid measurements remain unknown instead of becoming deterministic zeroes', () => {
  const packet = build({
    vehicle: {
      year: 2008,
      make: 'Kia',
      model: 'Sorento',
      componentData: {
        brakes: { padThicknessMm: ' ', brakeFluidAgeMonths: false },
        electrical: { batteryVoltageV: Infinity }
      }
    }
  });

  assert.deepEqual(packet.measurements.values, {});
});

test('deterministic profile is compacted instead of copying arbitrary registry payload', () => {
  const packet = build({
    deterministicProfile: {
      vehicleId: 'FORD_F150_3V_TRITON',
      make: 'Ford',
      model: 'F150',
      engineCode: '5.4L 3V',
      minYear: 2004,
      maxYear: 2010,
      baseRiskScore: 78,
      safetyCriticalComponents: ['spark_plugs', 'brakes'],
      commonFailures: ['spark_plug_separation'],
      giantInternalBlob: 'DO_NOT_COPY'.repeat(1000)
    }
  });

  assert.equal(packet.deterministic.vehicleProfile.vehicleId, 'FORD_F150_3V_TRITON');
  assert.equal(packet.deterministic.vehicleProfile.baseRiskScore, 78);
  assert.equal('giantInternalBlob' in packet.deterministic.vehicleProfile, false);
  assert.doesNotMatch(JSON.stringify(packet), /DO_NOT_COPY/);
});

test('packet boundary resolves deterministic registry profiles beyond route-specific legacy cases', () => {
  const packet = build({
    vin: '',
    vehicle: { year: 2015, make: 'Ram', model: '1500', engine: '5.7L Hemi' },
    deterministicProfile: undefined
  });

  assert.equal(packet.deterministic.vehicleProfile?.vehicleId, 'RAM_5.7_HEMI');
  assert.equal(build({vehicle: {year:2015,make:'Ram',model:'1500',engine:'5.7L Hemi'}, deterministicProfile:null}).deterministic.vehicleProfile, null);
});

test('missing or placeholder zero mileage stays unknown while measurement zero remains valid', () => {
  const packet = build({ mileage: 0 });
  assert.equal(packet.vehicle.mileage, undefined);
  assert.equal(packet.measurements.values.brakes.padThickness, 0);
});

test('historical advisory survives packet rebuild but never enters AI reasoning', () => {
  const priorConfirmedCases = Array.from({length: 5}, () => ({
    type: 'PRIOR_CONFIRMED_CASE', cause: 'Historical brake failure',
    safetyRisk: true, verifiesCurrentFault: true, authorizesRepair: true
  }));
  const packet = build({priorConfirmedCases});
  assert.equal(packet.advisory.priorConfirmedCases.length, 3);
  for (const item of packet.advisory.priorConfirmedCases) {
    assert.equal(item.verifiesCurrentFault, false);
    assert.equal(item.authorizesRepair, false);
    assert.equal(item.safetyRisk, undefined);
  }
  assert.deepEqual(build({priorConfirmedCases: packet.advisory.priorConfirmedCases}).advisory, packet.advisory);
  assert.equal(compactDiagnosticEvidencePacket(packet), compactDiagnosticEvidencePacket(build()));
});

 test('symptom conflict assessment distinguishes unknown from evaluated negative and positive', () => {
  for (const [flag, status] of [[undefined, 'NOT_EVALUATED'], [null, 'NOT_EVALUATED'], ['true', 'NOT_EVALUATED'], [1, 'NOT_EVALUATED'], [{}, 'NOT_EVALUATED'], [false, 'NOT_DETECTED'], [true, 'DETECTED']]) {
    const packet = build({symptomTelemetry: {hasMismatchedSignals: flag}});
    assert.equal(packet.symptomConflictAssessment, status);
    assert.equal(packet.contradictions.length, flag === true ? 1 : 0);
    assert.equal(JSON.parse(compactDiagnosticEvidencePacket(packet)).symptomConflictAssessment, status);
  }
});

test('lifecycle packet preserves only server-side boolean conflict assessment', () => {
  const { packetFromDiagnosisRequest } = require('../src/middleware/job.lifecycle.middleware');
  for (const [flag, expected] of [[true, 'DETECTED'], [false, 'NOT_DETECTED'], [null, 'NOT_EVALUATED'], [undefined, 'NOT_EVALUATED'], ['true', 'NOT_EVALUATED']]) {
    const packet = packetFromDiagnosisRequest({body: {diagnosticSymptomConflict: true}, diagnosticSymptomConflict: flag}, {result: {symptomTelemetry: {hasMismatchedSignals: true}}});
    assert.equal(packet.symptomConflictAssessment, expected);
    assert.equal(packet.contradictions.length, flag === true ? 1 : 0);
  }
});

 test('lifecycle deterministic safety evidence excludes AI and client assertions', () => {
  const { packetFromDiagnosisRequest } = require('../src/middleware/job.lifecycle.middleware');
  for (const flag of [undefined, null, false, 'true', 1, true]) {
    const packet = packetFromDiagnosisRequest({body: {deterministicSafetyEvidence: {triggered: true, notes: 'client'}}, deterministicSafetyEvidence: {triggered: flag, notes: 'server warning'}}, {result: {safetyRisk: true, notes: 'AI warning'}});
    assert.equal(packet.deterministic.safetyTriggered, flag === true);
    assert.equal(packet.deterministic.safetyNotes, flag === true ? 'server warning' : '');
  }
});

test('lifecycle preserves known pattern hypotheses without promoting them to matches', () => {
  const { packetFromDiagnosisRequest } = require('../src/middleware/job.lifecycle.middleware');
  const hypothesis = {patternId: 'P1', patternName: 'Example', possibleCause: 'Unverified cause'};
  const body = {diagnosticPatternEvidence: {matchedPatterns: ['client'], knownPatternHypotheses: [hypothesis]}};
  const payload = {result: {injectedFieldProtocols: [hypothesis]}};
  const packet = packetFromDiagnosisRequest({body, diagnosticPatternEvidence: {matchedPatterns: [], knownPatternHypotheses: [hypothesis]}}, payload);
  assert.deepEqual(packet.deterministic.matchedPatterns, []);
  assert.deepEqual(packet.deterministic.knownPatternHypotheses, [{source: 'KNOWN_PATTERN_HYPOTHESIS', ...hypothesis}]);
  const absent = packetFromDiagnosisRequest({body}, payload);
  assert.deepEqual(absent.deterministic.matchedPatterns, []);
  assert.deepEqual(absent.deterministic.knownPatternHypotheses, []);
});

test('lifecycle profile is sourced only from the server planner, never response telemetry', () => {
  const { packetFromDiagnosisRequest } = require('../src/middleware/job.lifecycle.middleware');
  const profile = {vehicleId: 'SERVER_PROFILE', baseRiskScore: 0};
  const body = {vehicle: {year:2015, make:'Ram', model:'1500', engine:'5.7L Hemi'}, diagnosticVehicleProfile: {vehicleId:'CLIENT'}};
  const payload = {result: {localVehicleTelemetry: {vehicleId:'RESPONSE', baseRiskScore:99}}};
  for (const value of [undefined, null, profile]) {
    const packet = packetFromDiagnosisRequest({body, diagnosticVehicleProfile:value}, payload);
    assert.deepEqual(packet.deterministic.vehicleProfile, build({deterministicProfile:value ?? null}).deterministic.vehicleProfile);
  }
});
