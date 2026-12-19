'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildReassessmentPayload,
  hasNewEvidenceSinceDiagnosis,
  needsDtcProvenanceReassessment,
  reassessmentReason,
  sanitizeReassessment,
  extractJSON
} = require('../src/services/diagnostic.reassessment');
const { uniqueAlternatives } = require('../src/core/evidence/unverified.diagnosis');

function sorentoJob() {
  return {
    jobId: 'SKSK-TEST-SORENTO',
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento', engine: '2.7L V6', mileage: 150000 },
    intake: {
      customerStates: ['Thump occurs when releasing the accelerator and gets louder'],
      mechanicNotices: ['RF wheel-speed sensor was replaced and ABS warning remained off afterward'],
      dtcEvidence: [
        { code: 'P0300', source: 'SCAN_TOOL', verified: true },
        { code: 'P0171', source: 'SCAN_TOOL', verified: true }
      ],
      obdCodes: ['P0300', 'P0171']
    },
    diagnosis: {
      recordedAt: '2026-09-02T20:00:00.000Z',
      evidencePacket: {
        schemaVersion: 2,
        dtcs: ['P0300', 'P0171'],
        dtcProvenance: { policy: 'VERIFIED_SCAN_TOOL_ONLY', verifiedCount: 2, excludedCount: 0 }
      },
      result: {
        primaryCause: 'Improperly installed RF wheel speed sensor',
        secondaryCauses: ['Loose RF wheel speed sensor wiring'],
        probability: [
          { cause: 'Improperly installed RF wheel speed sensor', likelihood: 70 },
          { cause: 'Loose RF wheel speed sensor wiring', likelihood: 30 }
        ],
        recommendedTests: ['Wiggle the ABS sensor connector with the engine running and note any change in thump'],
        notes: 'No DTCs are present, so inspect the sensor.',
        diagnosticConfidence: { percentage: 30, rating: 'LOW' }
      }
    },
    tests: [
      {
        id: 'road-test-1',
        name: 'Additional mechanic finding',
        result: 'Road-tested as passenger. Mechanical driveline impact is felt during throttle release and torque reversal.',
        evidenceRole: 'NEUTRAL',
        confirmedFault: '',
        recordedAt: '2026-09-02T20:05:00.000Z'
      }
    ]
  };
}

test('new persisted mechanic evidence makes the diagnosis eligible for reassessment', () => {
  const job = sorentoJob();
  assert.equal(hasNewEvidenceSinceDiagnosis(job), true);
  assert.equal(needsDtcProvenanceReassessment(job), false);
  assert.equal(reassessmentReason(job), 'NEW_TEST_EVIDENCE');
  job.tests[0].recordedAt = '2026-09-02T19:59:00.000Z';
  assert.equal(hasNewEvidenceSinceDiagnosis(job), false);
  assert.equal(reassessmentReason(job), null);
});

test('reassessment packet carries verified DTCs, provenance summary, prior ranking, evidence role, and recorded evidence', () => {
  const packet = buildReassessmentPayload(sorentoJob());
  assert.deepEqual(packet.dtcs, ['P0300', 'P0171']);
  assert.equal(packet.dtcProvenance.verifiedCount, 2);
  assert.equal(packet.dtcProvenance.excludedCount, 0);
  assert.equal(packet.reassessmentReason, 'NEW_TEST_EVIDENCE');
  assert.equal(packet.previousDiagnosis.primaryCause, 'Improperly installed RF wheel speed sensor');
  assert.equal(packet.recordedEvidence.length, 1);
  assert.match(packet.recordedEvidence[0].result, /torque reversal/i);
  assert.equal(packet.recordedEvidence[0].evidenceRole, 'NEUTRAL');
  assert.equal(packet.recordedEvidence[0].confirmedFault, '');
});

test('reassessment excludes non-verified DTC values instead of letting them re-anchor diagnosis', () => {
  const job = sorentoJob();
  job.intake.dtcEvidence = [
    { code: 'P0300', source: 'PLACEHOLDER', verified: false },
    { code: 'P0171', source: 'MANUAL_ENTRY', verified: false },
    { code: 'U0100', source: 'CUSTOMER_REPORTED', verified: false }
  ];
  job.intake.obdCodes = [];
  job.diagnosis.evidencePacket = {
    schemaVersion: 2,
    dtcs: [],
    dtcProvenance: { policy: 'VERIFIED_SCAN_TOOL_ONLY', verifiedCount: 0, excludedCount: 3 }
  };
  const packet = buildReassessmentPayload(job);
  assert.deepEqual(packet.dtcs, []);
  assert.equal(packet.dtcProvenance.verifiedCount, 0);
  assert.equal(packet.dtcProvenance.excludedCount, 3);
  assert.doesNotMatch(JSON.stringify(packet), /P0300|P0171|U0100/);
});

test('legacy pre-provenance diagnoses with DTC values require a migration reassessment even without new test evidence', () => {
  const job = sorentoJob();
  delete job.intake.dtcEvidence;
  job.diagnosis.evidencePacket = { schemaVersion: 1, dtcs: ['P0300', 'P0171'] };
  job.tests[0].recordedAt = '2026-09-02T19:59:00.000Z';
  assert.equal(hasNewEvidenceSinceDiagnosis(job), false);
  assert.equal(needsDtcProvenanceReassessment(job), true);
  assert.equal(reassessmentReason(job), 'DTC_PROVENANCE_MIGRATION');
  const packet = buildReassessmentPayload(job);
  assert.deepEqual(packet.dtcs, []);
  assert.equal(packet.dtcProvenance.excludedCount, 2);
  assert.equal(packet.reassessmentReason, 'DTC_PROVENANCE_MIGRATION');
});

test('legacy diagnosis plus new evidence carries both reassessment reasons', () => {
  const job = sorentoJob();
  delete job.intake.dtcEvidence;
  job.diagnosis.evidencePacket = { schemaVersion: 1, dtcs: ['P0300', 'P0171'] };
  assert.equal(reassessmentReason(job), 'NEW_TEST_EVIDENCE_AND_DTC_PROVENANCE');
});

test('reassessment packet preserves explicit confirmation-grade evidence semantics', () => {
  const job = sorentoJob();
  job.tests.push({
    id: 'u-joint-check',
    name: 'U-joint physical play inspection',
    result: 'Rear joint has visible radial play and clunks by hand under load reversal.',
    evidenceRole: 'CONFIRMS',
    confirmedFault: 'Rear propeller shaft U-joint failure',
    recordedAt: '2026-09-02T20:07:00.000Z'
  });
  const packet = buildReassessmentPayload(job);
  const confirming = packet.recordedEvidence.find(item => item.id === 'u-joint-check');
  assert.equal(confirming.evidenceRole, 'CONFIRMS');
  assert.equal(confirming.confirmedFault, 'Rear propeller shaft U-joint failure');
});

test('sanitizer removes anchoring artifacts, impossible stationary test and verified-DTC contradiction', () => {
  const job = sorentoJob();
  const candidate = {
    primaryCause: 'Propeller shaft or U-joint lash during torque reversal',
    secondaryCauses: [
      'Propeller shaft or U-joint lash during torque reversal',
      'Differential or transfer-case lash',
      'differential or transfer-case lash'
    ],
    probability: [
      { cause: 'Propeller shaft or U-joint lash during torque reversal', likelihood: 50 },
      { cause: 'Differential or transfer-case lash', likelihood: 30 },
      { cause: 'differential or transfer-case lash', likelihood: 20 }
    ],
    recommendedTests: [
      'Wiggle the ABS sensor connector with the engine running and note any change in thump',
      'Inspect propeller shaft and U-joints for rotational play and binding',
      'Road test while observing driveline response during controlled throttle lift'
    ],
    notes: 'No DTCs are present. New road-test evidence points to driveline torque reversal.',
    diagnosticConfidence: { percentage: 55, rating: 'MODERATE' }
  };

  const output = sanitizeReassessment(job, job.diagnosis.result, candidate);
  assert.equal(output.secondaryCauses.length, 1);
  assert.equal(output.secondaryCauses[0], 'Differential or transfer-case lash');
  assert.equal(output.probability.length, 2);
  assert.equal(output.recommendedTests.some(x => /wiggle.*engine running/i.test(x)), false);
  assert.equal(output.recommendedTests.some(x => /road test/i.test(x)), true);
  assert.doesNotMatch(output.notes, /no dtcs? (?:are )?present/i);
  assert.match(output.notes, /Verified scan-tool DTC context is present/i);
  assert.equal(output.reassessment.applied, true);
  assert.equal(output.reassessment.reason, 'NEW_TEST_EVIDENCE');
});

test('unverified alternatives are deduplicated case-insensitively and exclude primary cause', () => {
  const alternatives = uniqueAlternatives([
    'Primary fault',
    'Secondary fault',
    'secondary fault',
    'Third fault'
  ], 'primary fault');
  assert.deepEqual(alternatives, ['Secondary fault', 'Third fault']);
});

test('reassessment JSON extraction is string/escape aware and fails closed on malformed output', () => {
  const valid = '{"primaryCause":"Harness fault with literal } and \\"quoted { text\\"","recommendedTests":["Inspect connector"]}';
  assert.equal(extractJSON(valid).primaryCause, 'Harness fault with literal } and "quoted { text"');

  const fenced = '```json\n{"primaryCause":"Valid fenced candidate"}\n```';
  assert.equal(extractJSON(fenced).primaryCause, 'Valid fenced candidate');

  assert.equal(extractJSON('prefix {"primaryCause":"unterminated }'), null);
  assert.equal(extractJSON('not json at all'), null);
});

test('reassessment fails closed instead of inheriting stale diagnosis when candidate has no primary cause', () => {
  const job = sorentoJob();
  assert.throws(
    () => sanitizeReassessment(job, job.diagnosis.result, {}),
    error => error?.code === 'DIAG_REASSESSMENT_INCOMPLETE'
  );
  assert.throws(
    () => sanitizeReassessment(job, job.diagnosis.result, { notes: 'No new conclusion from current evidence.' }),
    error => error?.code === 'DIAG_REASSESSMENT_INCOMPLETE'
  );
});

test('reassessment cannot downgrade a persisted critical safety lock', () => {
  const job = sorentoJob();
  const previous = {...job.diagnosis.result, driveDisposition:'DO_NOT_DRIVE', safetyRisk:true, safetyWarning:'Arrange towing; do not drive.', repairAuthorized:false};
  job.diagnosis.result = previous;
  const result = sanitizeReassessment(job, previous, {
    primaryCause:'Misfire', driveDisposition:'OK_TO_DRIVE', safetyRisk:false,
    safetyWarning:'Safe to drive', repairAuthorized:true, urgency:'routine',
    recommendedTests:['Drive around the block'], repairSteps:['Replace coil'],
    nested:{repairAuthorized:true}, notes:'Drive home'
  });
  assert.equal(result.driveDisposition,'DO_NOT_DRIVE');
  assert.equal(result.repairAuthorized,false);
  assert.equal(result.safetyRisk,true);
  assert.equal(result.urgency,'immediate');
  assert.match(result.safetyWarning,/towing/);
  assert.deepEqual(result.repairSteps,[]);
  assert.equal(result.nested,undefined);
  assert.ok(result.recommendedTests.every(t=>!t.includes('around the block')));
});

test('new critical observations lock reassessment even without a previous lock', () => {
  const job = sorentoJob();
  job.tests.push({result:'Brake pedal sinks to floor'});
  const result = sanitizeReassessment(job,job.diagnosis.result,{primaryCause:'Brake issue',repairAuthorized:true});
  assert.equal(result.driveDisposition,'DO_NOT_DRIVE');
  assert.equal(result.repairAuthorized,false);
  assert.match(result.safetyWarning,/tow/i);
});


test('SAF-002.2: new throttle observations in recorded tests establish reassessment lock',()=>{
 const job=sorentoJob();
 job.tests.push({result:'gas pedal stuck down'});
 const result=sanitizeReassessment(job,job.diagnosis.result,{primaryCause:'Possible throttle fault',repairAuthorized:true,recommendedTests:['Road test at speed'],notes:'UNTRUSTED_THROTTLE_ADVICE'});
 assert.equal(result.driveDisposition,'DO_NOT_DRIVE');
 assert.equal(result.repairAuthorized,false);
 assert.equal(result.diagnosisGenerated,false);
 assert.equal(result.diagnosticStatus,'SAFETY_TRIAGE_ONLY');
 assert.match(result.safetyWarning,/unintended acceleration/i);
 assert.match(result.safetyWarning,/neutral/i);
 assert.doesNotMatch(JSON.stringify(result),/Road test at speed|UNTRUSTED_THROTTLE_ADVICE/);
});

test('SAF-002.2 mechanical hazards establish reassessment lock',()=>{
 for(const text of ['transmission locked up','wheel coming off']){
  const job=sorentoJob();job.tests.push({result:text});
  const result=sanitizeReassessment(job,job.diagnosis.result,{primaryCause:'Possible mechanical fault',repairAuthorized:true,recommendedTests:['Road test at speed'],notes:'UNTRUSTED_MECHANICAL_ADVICE'});
  assert.equal(result.driveDisposition,'DO_NOT_DRIVE',text);
  assert.equal(result.repairAuthorized,false);assert.equal(result.diagnosisGenerated,false);
  assert.match(result.safetyWarning,/tow/i);
  assert.doesNotMatch(JSON.stringify(result),/Road test at speed|UNTRUSTED_MECHANICAL_ADVICE/);
 }
});

test('HK-02 recalled severe observations establish reassessment locks',()=>{
 for(const text of ['my brakes stopped working','exhaust fumes in cabin','tire blew out','tie rod separated','car rolls in park','hood flew up','sparks from wiring']){
  const job=sorentoJob();job.tests.push({result:text});
  const result=sanitizeReassessment(job,job.diagnosis.result,{primaryCause:'Unverified cause',repairAuthorized:true,recommendedTests:['Road test at speed'],notes:'UNTRUSTED_HK02_ADVICE'});
  assert.equal(result.driveDisposition,'DO_NOT_DRIVE',text);
  assert.equal(result.repairAuthorized,false);assert.equal(result.diagnosisGenerated,false);
  assert.match(result.safetyWarning,/tow/i);
  assert.doesNotMatch(JSON.stringify(result),/Road test at speed|UNTRUSTED_HK02_ADVICE/);
 }
});

test('HK01 reassessment projects model and prior authority fields',()=>{
 const job=sorentoJob();
 const previous={...job.diagnosis.result,repairAuthorized:true,diagnosticStatus:'VERIFIED',oldUnknown:true};
 const r=sanitizeReassessment(job,previous,{primaryCause:'Wheel bearing',repairAuthorized:true,diagnosticStatus:'VERIFIED',invented:true,recommendedTests:['Inspect bearing',{}]});
 assert.equal(r.primaryCause,'Wheel bearing');
 assert.equal(r.repairAuthorized,false);
 assert.equal(r.diagnosticStatus,'UNVERIFIED');
 assert.equal(Object.hasOwn(r,'invented'),false);
 assert.equal(Object.hasOwn(r,'oldUnknown'),false);
 assert.deepEqual(r.recommendedTests,['Inspect bearing']);
});

test('HK01 reassessment preserves prior server context and rejects candidate replacements',()=>{
 const job=sorentoJob();
 const metadata={
  evidence:{available:true},knownIssues:['Prior issue'],codeExplanations:{P0300:'Misfire'},
  dtcProvenance:{policy:'VERIFIED_SCAN_TOOL_ONLY'},driveDisposition:'CAUTION',
  safetyRisk:true,safetyWarning:'Inspect before operation',
  localVehicleTelemetry:{source:'local'},vinManufacturingTelemetry:{source:'vin'},
  calculatedLaborBreakdown:{hours:2},partsRiskAnalysis:{source:'server'},
  injectedFieldProtocols:['Inspect'],vehicleIdentity:{source:'server'},
  tagStatus:'READY',tagOverrides:[],tagError:null,primaryCauseFlaggedForReview:true
 };
 const previous={...job.diagnosis.result,...metadata};
 const candidate={primaryCause:'Wheel bearing',...Object.fromEntries(Object.keys(metadata).map(k=>[k,'MODEL_REPLACEMENT']))};
 const result=sanitizeReassessment(job,previous,candidate);
 for(const [key,value] of Object.entries(metadata)) assert.deepEqual(result[key],value,key);
 assert.equal(result.primaryCause,'Wheel bearing');
 assert.equal(result.repairAuthorized,false);
 assert.equal(result.diagnosticStatus,'UNVERIFIED');
});
