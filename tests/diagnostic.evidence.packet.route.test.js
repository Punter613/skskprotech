'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  };
}

async function withServer(router, run, capture) {
  const app = express();
  app.use(express.json());
  if (capture) app.use((req, res, next) => { res.once('finish', () => { capture.savedSafety = req.deterministicSafetyEvidence; capture.savedProfile = req.diagnosticVehicleProfile; capture.savedPatterns = req.diagnosticPatternEvidence; capture.savedConflict = req.diagnosticSymptomConflict; }); next(); });
  app.use('/api/diagnose', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const diagnosticPayload = JSON.stringify({
  urgency: 'soon',
  safetyRisk: false,
  primaryCause: 'Mount or driveline movement requires confirmation',
  secondaryCauses: [],
  codeExplanations: { P0300: 'Random misfire', P0171: 'Bank 1 lean' },
  probability: [{ cause: 'Mount movement', likelihood: 100 }],
  knownIssues: ['Untrusted model-memory known issue'],
  repairSteps: ['Measure mount movement under controlled load'],
  proTips: ['Compare cold and warm mount movement'],
  recommendedTests: ['Inspect mounts under controlled load'],
  additionalChecks: [],
  estimatedRepairTime: '0.5 hour diagnostic inspection',
  notes: 'Confirm before repair.'
});

function stubs(capture) {
  return [
    stubModule('../src/services/ai/aiClient', {
      aiChat: async payload => {
        capture.payload = payload;
        capture.aiCalls = (capture.aiCalls || 0) + 1;
        if (capture.providerDelayMs) await new Promise(resolve => setTimeout(resolve, capture.providerDelayMs));
        if (capture.quotaError) throw Object.assign(new Error("429 org_PRIVATE quota exhausted"), {status:429,code:"rate_limit_exceeded"});
        if (capture.providerError) throw capture.providerError;
        if (capture.providerError) throw new Error("provider unavailable");
        if (capture.providerTimeout) throw Object.assign(new Error("provider timeout"), {code:"ETIMEDOUT"});
        if (capture.providerText !== undefined) return capture.providerText;
        return { choices: [{ message: { content: diagnosticPayload } }], model: 'test-model' };
      }
    }),
    stubModule('../src/services/vehicle.warmup', {
      resolveVehicleProfile: async (vin, vehicle = {}) => vehicle,
      waitForVehicleWarmup: async () => ({ status: 'READY' })
    }),
    // No live NHTSA calls: the VIN decode fails open to the entered vehicle.
    stubModule('../src/services/vin', { decodeVinNhtsa: async () => {
      capture.decodeCalls = (capture.decodeCalls || 0) + 1;
      if (capture.decodePending) await capture.decodePending;
      return capture.decodedVehicle || null;
    }, clearVinDecodeCache() {}, normalizeVin: v => String(v || '').trim().toUpperCase() }),
    stubModule('../src/services/vehicle.evidence', {
      collectVehicleEvidence: async (_vehicle, context) => { capture.evidenceContext = context; capture.evidenceStarted = true; if (capture.evidenceDelayMs) await new Promise(resolve => setTimeout(resolve, capture.evidenceDelayMs)); return ({
        available: true,
        oem: { references: [] },
        tsbs: { references: [{
          sourceAuthority: 'NHTSA_BULK',
          bulletinNumber: 'KT-TEST-001',
          title: 'Engine performance bulletin',
          relevanceScore: 30,
          matchedSignals: ['DTC:P0300'],
          bodyText: 'P0300 diagnostic evidence from manufacturer communication.'
        }] },
        sources: ['NHTSA_BULK']
      }); },
      selectRelevantTsbs: evidence => evidence.tsbs.references
    }),
    stubModule('../src/services/pipeline.engine', {
      runDiagnosticPipeline: input => {
        capture.pipelineInput = input;
        return {
          type: 'diagnostic_plan', steps: [], profile: capture.riskLookup?.(input.vehicle, input.vin) || null, vinBuildProfile: null,
          localSafetyTriggered: !!capture.localSafetyNotes, safetyNotes: capture.localSafetyNotes || '', matchedPatterns: capture.matchedPatterns || [], assemblyData: null,
          confidence: { percentage: 30, rating: 'LOW' },
          symptomTelemetry: { hasMismatchedSignals: false, categories: {}, overlappingClassesCount: 0 }
        };
      }
    }),
    stubModule('../src/knowledge/vehicle.risk.table', { getVehicleRiskProfile: capture.riskLookup || (() => null) }),
    stubModule('../src/knowledge/failure.patterns', { findKnownPatterns: capture.patternLookup || (() => []) }),
  ];
}

function baseRequest(overrides = {}) {
  return {
    vin: 'KNDJC735785123456',
    mileage: 150000,
    vehicle: {
      year: 2008, make: 'Kia', model: 'Sorento', engine: '3.8L', drivetrain: '4WD',
      componentData: { brakes: { padThicknessMm: 3.1 } }
    },
    customerStates: ['repetitive bump on accelerator release', 'clunk at full steering lock'],
    mechanicNotices: ['CV axles replaced'],
    dtcEvidence: [
      { code: 'P0300', source: 'SCAN_TOOL', verified: true },
      { code: 'P0171', source: 'SCAN_TOOL', verified: true }
    ],
    keywords: ['search-only-secret'],
    ...overrides
  };
}

test('Diagnose sends one canonical bounded evidence packet with only verified DTC evidence', { concurrency: false }, async () => {
  const capture = {};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];

  try {
    const router = require('../src/routes/diagnose');
    await withServer(router, async base => {
      const response = await fetch(`${base}/api/diagnose`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(baseRequest())
      });

      assert.equal(response.status, 200);
      const responseBody = await response.json();
      assert.ok(capture.payload);
      const messages = capture.payload.messages;
      assert.equal(messages.length, 2);
      assert.match(messages[0].content, /DIAGNOSTIC_EVIDENCE_PACKET_V2 as the sole structured case context/);
      assert.match(messages[1].content, /^DIAGNOSTIC_EVIDENCE_PACKET_V2:\n/);
      assert.doesNotMatch(messages[1].content, /VEHICLE EVIDENCE:/);
      assert.doesNotMatch(messages[1].content, /search-only-secret/);

      const packet = JSON.parse(messages[1].content.split('\n').slice(1).join('\n'));
      assert.equal(packet.schemaVersion, 2);
      assert.equal(packet.vehicle.model, 'Sorento');
      assert.deepEqual(packet.dtcs, ['P0300', 'P0171']);
      assert.equal(packet.dtcProvenance.verifiedCount, 2);
      assert.equal(packet.dtcProvenance.excludedCount, 0);
      assert.deepEqual(capture.pipelineInput.codes, ['P0300', 'P0171']);
      assert.ok(packet.observations.completedWork.includes('cv axle'));
      assert.equal(packet.measurements.values.brakes.padThickness, 3.1);
      assert.equal(packet.evidence.tsbs[0].source, 'NHTSA_BULK');
      assert.ok(packet.evidence.tsbs[0].excerpt.includes('P0300 diagnostic evidence'));

      assert.deepEqual(responseBody.result.codeExplanations, {
        P0300: 'Random misfire',
        P0171: 'Bank 1 lean'
      });
      assert.equal(responseBody.result.dtcProvenance.verifiedCount, 2);
      assert.equal(responseBody.result.dtcProvenance.excludedCount, 0);
      assert.deepEqual(responseBody.result.repairSteps, ['Measure mount movement under controlled load']);
      assert.deepEqual(responseBody.result.proTips, ['Compare cold and warm mount movement']);
      assert.equal(responseBody.result.estimatedRepairTime, '0.5 hour diagnostic inspection');
      assert.deepEqual(responseBody.result.knownIssues, [
        'TSB candidate: Engine performance bulletin (Bulletin KT-TEST-001)'
      ]);
      assert.doesNotMatch(JSON.stringify(responseBody.result.knownIssues), /Untrusted model-memory/);
    });
  } finally {
    delete require.cache[routePath];
    restores.reverse().forEach(restore => restore());
  }
});

test('Diagnose excludes placeholder/manual/customer DTCs from pipeline, DTC slots, and provider explanations', { concurrency: false }, async () => {
  const capture = {};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];

  try {
    const router = require('../src/routes/diagnose');
    await withServer(router, async base => {
      const response = await fetch(`${base}/api/diagnose`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(baseRequest({
          dtcEvidence: [
            { code: 'P0300', source: 'SCAN_TOOL', verified: true },
            { code: 'P0171', source: 'PLACEHOLDER', verified: false },
            { code: 'U0100', source: 'MANUAL_ENTRY', verified: false },
            { code: 'B1234', source: 'CUSTOMER_REPORTED', verified: false }
          ]
        }))
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      const modelMessage = capture.payload.messages[1].content;
      const packet = JSON.parse(modelMessage.split('\n').slice(1).join('\n'));

      assert.deepEqual(capture.pipelineInput.codes, ['P0300']);
      assert.deepEqual(packet.dtcs, ['P0300']);
      assert.equal(packet.dtcProvenance.verifiedCount, 1);
      assert.equal(packet.dtcProvenance.excludedCount, 3);
      assert.equal(Object.hasOwn(packet.dtcProvenance, 'records'), false, 'model packet may contain provenance counts but not excluded code identities');
      assert.deepEqual(body.result.codeExplanations, { P0300: 'Random misfire' });
      assert.equal(body.result.dtcProvenance.records.length, 4);
      assert.equal(body.result.dtcProvenance.records.find(x => x.code === 'P0171').source, 'PLACEHOLDER');
      assert.match(body.result.notes, /3 entered DTC records were excluded/i);
    });
  } finally {
    delete require.cache[routePath];
    restores.reverse().forEach(restore => restore());
  }
});

test('legacy bare code arrays are untrusted and cannot silently become diagnostic evidence', { concurrency: false }, async () => {
  const capture = {};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];

  try {
    const router = require('../src/routes/diagnose');
    await withServer(router, async base => {
      const response = await fetch(`${base}/api/diagnose`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(baseRequest({ dtcEvidence: undefined, codes: ['P0300', 'P0171'] }))
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      const packet = JSON.parse(capture.payload.messages[1].content.split('\n').slice(1).join('\n'));
      assert.deepEqual(capture.pipelineInput.codes, []);
      assert.deepEqual(packet.dtcs, []);
      assert.equal(packet.dtcProvenance.excludedCount, 2);
      assert.equal(Object.hasOwn(packet.dtcProvenance, 'records'), false);
      assert.deepEqual(body.result.codeExplanations, {});
      assert.equal(body.result.dtcProvenance.records[0].source, 'LEGACY_UNSPECIFIED');
    });
  } finally {
    delete require.cache[routePath];
    restores.reverse().forEach(restore => restore());
  }
});

test('F150 coolant leak: incompatible engine excluded; matching pattern remains hypothesis through AI and guards', { concurrency: false }, async () => {
  const capture = {
    riskLookup: require('../src/knowledge/vehicle.risk.table').getVehicleRiskProfile,
    patternLookup: require('../src/knowledge/failure.patterns').findKnownPatterns
  };
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require('../src/routes/diagnose'), async base => {
      for (const engine of ['5.0L', '3.5L EcoBoost']) {
        capture.payload = null;
        const response = await fetch(base + '/api/diagnose', {
          method: 'POST', headers: {'content-type':'application/json'},
          body: JSON.stringify(baseRequest({vin:'', vehicle:{year:2012,make:'Ford',model:'F-150',engine}, customerStates:['coolant leak'], mechanicNotices:[], dtcEvidence:[]}))
        });
        assert.equal(response.status, 200);
        const {result} = await response.json();
        assert.ok(capture.payload, 'must reach AI instead of returning a pattern');
        const packet = JSON.parse(capture.payload.messages[1].content.split('\n').slice(1).join('\n'));
        assert.equal(packet.deterministic.vehicleProfile?.vehicleId || null, engine === '5.0L' ? null : 'FORD_3.5_ECOBOOST_V1');
        const hits = packet.deterministic.knownPatternHypotheses;
        assert.equal(hits.length, engine === '5.0L' ? 0 : 1);
        assert.equal(result.safetyRisk, false);
        assert.notEqual(result.urgency, 'immediate');
        assert.deepEqual(result.injectedFieldProtocols, hits);
        if (hits.length) {
          assert.equal(hits[0].source, 'KNOWN_PATTERN_HYPOTHESIS');
          assert.equal(hits[0].patternId, 'ecoboost_turbo_leak');
          assert.equal('likelihood' in hits[0], false);
        }
      }
    });
  } finally {
    delete require.cache[routePath];
    restores.reverse().forEach(restore => restore());
  }
});

function assertSafetyOnly(body, warningPattern) {
  assert.equal(body.success, true);
  assert.equal(body.result.diagnosticStatus, 'SAFETY_TRIAGE_ONLY');
  assert.equal(body.result.safetyTriage, 'DETERMINISTIC');
  assert.equal(body.result.diagnosisGenerated, false);
  assert.equal(body.result.primaryCause, '');
  assert.deepEqual(body.result.probability, []);
  assert.equal(body.result.driveDisposition, 'DO_NOT_DRIVE');
  assert.equal(body.result.safetyRisk, true);
  assert.equal(body.result.urgency, 'immediate');
  assert.match(body.result.safetyWarning, warningPattern);
  assert.match(body.result.safetyWarning, /tow/i);
  assert.deepEqual(body.result.repairSteps, []);
  assert.equal(body.jobId, undefined);
  assert.equal(body.estimate, undefined);
}

const brakeRequest = () => baseRequest({
  vin: '', vehicle: {year: 2015, make: 'Jeep', model: 'Grand Cherokee', engine: '3.6L'},
  customerStates: ['brake pedal sinks to floor at stop lights'], mechanicNotices: [], dtcEvidence: []
});
const brakeDiagnosis = {
  ...JSON.parse(diagnosticPayload),
  urgency: 'monitor',
  safetyRisk: false,
  primaryCause: 'Internal master cylinder bypass (primary/secondary seal leakage)',
  codeExplanations: {},
  probability: [{cause: 'Master cylinder internal bypass', likelihood: 70}, {cause: 'Hydraulic leak at caliper or line', likelihood: 30}],
  repairSteps: ['Inspect brake lines, calipers and wheel cylinders for external fluid leaks'],
  proTips: ['Drive it gently to the shop', 'Check the reservoir level before and after pedal testing'],
  recommendedTests: [
    'With engine off and vehicle stationary, apply steady pedal pressure for 30 seconds and record pedal drop',
    'Road test to verify pedal feel at speed',
    'Inspect master cylinder reservoir level and the rear of the master cylinder for leakage'
  ],
  notes: 'Master cylinder bypass suspected. Safe to drive short distances.'
};

async function postDiagnose(base, body) {
  const response = await fetch(base + '/api/diagnose', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  return {status: response.status, body: await response.json()};
}

test('sinking brake: deterministic safety is locked and the AI diagnosis is withheld', async () => {
  const capture = {providerText: JSON.stringify(brakeDiagnosis)};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      const {status, body} = await postDiagnose(base, brakeRequest());
      assert.equal(status, 200);
      assert.equal(capture.aiCalls || 0, 0, 'HK-05: reported critical case never calls the provider');
      assert.equal(capture.payload, undefined, 'HK-05: no model packet is dispatched under the locked hold');
      const {result} = body;
      assert.equal(result.primaryCause, '');
      assert.equal(result.safetyRisk, true);
      assert.equal(result.urgency, 'immediate');
      assert.match(result.safetyWarning, /sinking brake pedal: DO NOT DRIVE/i);
      assert.equal(result.driveDisposition, 'DO_NOT_DRIVE');
      assert.equal(result.repairAuthorized, false);
      assert.equal(result.safetyTriage, 'DETERMINISTIC');
      assert.equal(result.diagnosisGenerated, false);
      assert.equal(result.diagnosticStatus, 'SAFETY_TRIAGE_ONLY');
      assert.ok(result.notes.startsWith(result.safetyWarning), 'warning leads the notes');
      assert.match(result.recommendedTests[0], /sinking brake pedal/i);
      assert.match(result.recommendedTests.at(-1), /stationary professional inspection/i);
      assert.deepEqual(result.probability, []);
      assert.deepEqual(result.repairSteps, []);
      assert.deepEqual(result.proTips, []);
      assert.equal(result.safetyAuthority, 'DETERMINISTIC_REPORTED_HOLD');
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore => restore()); }
});

test('critical safety: AI cannot downgrade safetyRisk/urgency, remove the warning, or keep road-test/drive advice', async () => {
  const capture = {providerText: JSON.stringify({...brakeDiagnosis, safetyWarning: '', driveDisposition: 'OK_TO_DRIVE', repairAuthorized: true, diagnosticStatus: 'COMPLETE'})};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      const {status, body: {result}} = await postDiagnose(base, brakeRequest());
      assert.equal(status, 200);
      assert.equal(result.safetyRisk, true);
      assert.equal(result.urgency, 'immediate');
      assert.match(result.safetyWarning, /DO NOT DRIVE/);
      assert.equal(result.driveDisposition, 'DO_NOT_DRIVE');
      assert.equal(result.repairAuthorized, false);
      assert.equal(result.diagnosticStatus, 'SAFETY_TRIAGE_ONLY');
      const all = JSON.stringify(result);
      assert.doesNotMatch(all, /Road test to verify/i, 'road-test step removed');
      assert.doesNotMatch(all, /Drive it gently/i);
      assert.doesNotMatch(all, /Safe to drive/i);
      assert.doesNotMatch(all, /OK_TO_DRIVE/);
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore => restore()); }
});

test('flashing MIL with verified P0304 retains server-authored cylinder context but no operating instructions', async () => {
  const capture = {providerText: JSON.stringify({...JSON.parse(diagnosticPayload), codeExplanations: {P0304: 'Cylinder 4 misfire detected'}, primaryCause: 'Cylinder 4 ignition coil or plug fault', notes: 'drive home', proTips: ['drive home'], recommendedTests: ['road test', 'Swap cylinder 4 coil with cylinder 2 and recheck misfire counts at idle in park']})};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      const {status, body: {result}} = await postDiagnose(base, baseRequest({vin: '', vehicle: {year: 2010, make: 'Ford', model: 'F-150', engine: '5.4L'}, customerStates: ['CEL: flashing'], mechanicNotices: [], dtcEvidence: [{code: 'P0304', source: 'SCAN_TOOL', verified: true}]}));
      assert.equal(status, 200);
      assert.equal(result.urgency, 'immediate');
      assert.equal(result.safetyRisk, true);
      assert.match(result.safetyWarning, /stop driving/);
      assert.equal(result.diagnosisGenerated, false);
      assert.equal(result.primaryCause, '');
      assert.deepEqual(result.codeExplanations, {P0304: 'Verified scan-tool cylinder 4 misfire code; underlying cause not confirmed.'});
      assert.deepEqual(result.dtcProvenance.records, [{code:'P0304',source:'SCAN_TOOL',verified:true}]);
      assert.match(result.recommendedTests.at(-1), /stationary professional inspection/i);
      assert.doesNotMatch(JSON.stringify(result), /swap cylinder 4 coil|recheck misfire counts at idle/i);
      assert.doesNotMatch(JSON.stringify(result), /drive home/);
      assert.ok(!result.recommendedTests.includes('road test'));
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore => restore()); }
});

test('critical safety: any AI failure returns the deterministic safety-only 200, never 500/503', async () => {
  const capture = {};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      const cases = [
        ['429 quota', {quotaError: true}],
        ['generic error', {providerError: true}],
        ['timeout', {providerTimeout: true}],
        ['malformed output', {providerText: 'malformed'}],
        ['invalid candidate', {providerText: JSON.stringify({notes: 'no cause'})}]
      ];
      for (const [label, failure] of cases) {
        for (const [request, pattern] of [[brakeRequest(), /sinking brake pedal/i], [baseRequest({customerStates: ['CEL: flashing'], dtcEvidence: [{code: 'P0304', source: 'MANUAL', verified: false}]}), /stop driving/]]) {
          for (const key of ['quotaError', 'providerError', 'providerTimeout', 'providerText']) delete capture[key];
          Object.assign(capture, failure);
          capture.aiCalls = 0;
          const {status, body} = await postDiagnose(base, request);
          assert.equal(status, 200, label);
          assert.equal(capture.aiCalls, 0, `${label}: HK-05 provider never called under the locked hold`);
          assertSafetyOnly(body, pattern);
          assert.doesNotMatch(JSON.stringify(body), /org_PRIVATE/);
        }
      }
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore => restore()); }
});

test('critical safety: a slow diagnosis is bounded by the deadline and returns safety-only', async () => {
  const capture = {providerDelayMs: 400, providerText: JSON.stringify(brakeDiagnosis)};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const route = require(routePath);
  const originalDeadline = route.criticalDiagnosisLimits.deadlineMs;
  route.criticalDiagnosisLimits.deadlineMs = 50;
  try {
    await withServer(route, async base => {
      const started = Date.now();
      const {status, body} = await postDiagnose(base, brakeRequest());
      assert.equal(status, 200);
      assert.ok(Date.now() - started < 400, 'deadline answers before the slow provider');
      assertSafetyOnly(body, /sinking brake pedal/i);
      await new Promise(resolve => setTimeout(resolve, 450));
    });
  } finally {
    route.criticalDiagnosisLimits.deadlineMs = originalDeadline;
    delete require.cache[routePath]; restores.reverse().forEach(restore => restore());
  }
});

test('initial diagnosis bounds unsupported components and prioritizes verified cylinder tests', async () => {
  const capture = {providerText: JSON.stringify({...JSON.parse(diagnosticPayload), primaryCause:'Failed IAC valve', recommendedTests:['Inspect fast-idle valve'], proTips:['Clean IAC valve']})};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      for (const verified of [false,true]) {
        const response = await fetch(base+'/api/diagnose',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(baseRequest({vin:'',vehicle:{year:2007,make:'Ford',model:'F-150',engine:'5.4L'},customerStates:['rough idle'],mechanicNotices:[],dtcEvidence:[{code:'P0304',source:verified?'SCAN_TOOL':'MANUAL',verified}]}))});
        assert.equal(response.status,200);
        const {result} = await response.json();
        assert.doesNotMatch(result.primaryCause,/IAC/i);
        assert.equal(result.proTips.length,0);
        assert.match(result.recommendedTests[0],verified?/cylinder 4/i:/confirm entered codes/i);
        assert.match(result.recommendedTests.at(-1),/if equipped/i);
      }
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore=>restore()); }
});

test('vehicle-specific test hypotheses are bounded to matching intake and remain advisory', async () => {
  const capture = {};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      for (const [vehicle, symptom, expected] of [
        [{year:2008,make:'Toyota',model:'Camry',engine:'2.4L'},'oil consumption one quart per 1000 miles',/oil-control ring/i],
        [{year:2017,make:'Kia',model:'Sorento',engine:'3.3L'},'extended crank after overnight soak',/fuel pressure retention/i],
        [{year:2008,make:'Toyota',model:'Camry',engine:'3.5L'},'oil consumption',null],
        [{year:2017,make:'Kia',model:'Sorento',engine:'3.3L'},'brake noise',null]
      ]) {
        const response = await fetch(base+'/api/diagnose',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(baseRequest({vin:'',vehicle,customerStates:[symptom],mechanicNotices:[],dtcEvidence:[]}))});
        assert.equal(response.status,200);
        const {result} = await response.json();
        assert.equal(result.primaryCause,JSON.parse(diagnosticPayload).primaryCause);
        if(expected) assert.match(result.recommendedTests.join(' '),expected);
        else assert.doesNotMatch(result.recommendedTests.join(' '),/oil-control ring|fuel pressure retention/i);
      }
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore=>restore()); }
});

 test('quota exhaustion is a sanitized temporary failure, not a fabricated diagnosis', async () => {
  const capture = {quotaError:true};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      const response = await fetch(base+'/api/diagnose',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(baseRequest())});
      assert.equal(response.status,503);
      const body = await response.json();
      assert.equal(body.code,'PROVIDER_CAPACITY');
      assert.equal(body.success,false);
      assert.equal(body.result,undefined);
      assert.doesNotMatch(JSON.stringify(body),/org_PRIVATE/);
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore=>restore()); }
});

for (const [label, error, reason] of [
  ['Gemini timeout', Object.assign(new Error('Gemini request timed out after 30000ms'), {status:408, code:'request_timeout', provider:'gemini'}), 'timeout'],
  ['Groq SDK timeout', Object.assign(new Error('Request timed out.'), {name:'APIConnectionTimeoutError'}), 'timeout'],
  ['Gemini 503 upstream', Object.assign(new Error('model overloaded org_PRIVATE'), {status:503, code:'UNAVAILABLE', provider:'gemini'}), 'upstream'],
  ['Gemini RESOURCE_EXHAUSTED', Object.assign(new Error('quota org_PRIVATE'), {status:429, code:'RESOURCE_EXHAUSTED', provider:'gemini'}), 'quota'],
]) {
  test(`${label} is reported as PROVIDER_CAPACITY (${reason}), sanitized`, async () => {
    const capture = {providerError: error};
    const restores = stubs(capture);
    const routePath = require.resolve('../src/routes/diagnose');
    delete require.cache[routePath];
    try {
      await withServer(require(routePath), async base => {
        const response = await fetch(base+'/api/diagnose',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(baseRequest())});
        assert.equal(response.status,503);
        const body = await response.json();
        assert.equal(body.code,'PROVIDER_CAPACITY');
        assert.equal(body.reason,reason);
        assert.equal(body.result,undefined);
        assert.doesNotMatch(JSON.stringify(body),/org_PRIVATE|timed out after/);
      });
    } finally { delete require.cache[routePath]; restores.reverse().forEach(restore=>restore()); }
  });
}

test('internal defects without provider markers stay a generic 500', async () => {
  const capture = {providerError: new TypeError('Cannot read properties of undefined (reading x)')};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      const response = await fetch(base+'/api/diagnose',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(baseRequest())});
      assert.equal(response.status,500);
      const body = await response.json();
      assert.equal(body.code,undefined);
      assert.doesNotMatch(JSON.stringify(body),/Cannot read properties/);
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore=>restore()); }
});

test('classifyProviderFailure leaves a plain 500 without a provider marker unclassified', () => {
  const { classifyProviderFailure } = require('../src/routes/diagnose');
  assert.equal(classifyProviderFailure(Object.assign(new Error('db'), {status:500})), null);
  assert.equal(classifyProviderFailure(Object.assign(new Error('x'), {status:500, provider:'gemini'})), 'upstream');
  assert.equal(classifyProviderFailure(null), null);
});

 test('safety fallback retains completed TAG and local evidence on deadline and provider failure', async () => {
  const profile = {vehicleId: 'TEST_PROFILE'};
  const matchedPatterns = [{patternId: 'test_match'}];
  const capture = {localSafetyNotes: 'Local hydraulic safety finding', riskLookup: () => profile, matchedPatterns, patternLookup: () => [{patternId: 'test_hypothesis', patternName: 'Test hypothesis', primaryCause: 'Unverified cause'}]};
  const restores = stubs(capture);
  const tag = require('../src/core/orchestrator/tag.overlay');
  restores.push(stubModule('../src/core/orchestrator/tag.overlay', {...tag, evaluateTag: async (...args) => { capture.tagStarted = true; if (capture.tagDelayMs) await new Promise(resolve => setTimeout(resolve, capture.tagDelayMs)); return tag.evaluateTag(...args); }}));
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const route = require(routePath);
  const original = route.criticalDiagnosisLimits.deadlineMs;
  route.criticalDiagnosisLimits.deadlineMs = 100;
  try {
    await withServer(route, async base => {
      const request = brakeRequest();
      request.vehicle.componentData = {brakes: {padThicknessMm: 1.5}};
      for (const mode of ['provider-deadline', 'quota', 'evidence-deadline', 'tag-deadline']) {
        capture.providerDelayMs = mode === 'provider-deadline' ? 400 : 0;
        capture.evidenceDelayMs = mode === 'evidence-deadline' ? 400 : 0;
        capture.quotaError = mode === 'quota';
        capture.tagDelayMs = mode === 'tag-deadline' ? 400 : 0;
        capture.tagStarted = false;
        capture.evidenceStarted = false;
        capture.aiCalls = 0;
        const {status, body} = await postDiagnose(base, request);
        assert.equal(status, 200);
        assertSafetyOnly(body, /sinking brake pedal/i);
        assert.equal(body.result.repairAuthorized, false);
        assert.equal(body.result.tagStatus, mode === 'tag-deadline' ? 'NOT_CHECKED' : 'CHECKED');
        if (mode === 'tag-deadline') assert.equal(body.result.tagOverrides, undefined);
        else assert.equal(body.result.tagOverrides[0].value, 1.5);
        assert.match(body.result.notes, /Local hydraulic safety finding/);
        assert.deepEqual(capture.savedProfile, profile);
        assert.deepEqual(capture.savedPatterns, {matchedPatterns, knownPatternHypotheses: [{source: 'KNOWN_PATTERN_HYPOTHESIS', patternId: 'test_hypothesis', patternName: 'Test hypothesis', possibleCause: 'Unverified cause'}]});
        assert.equal(capture.savedConflict, false);
        assert.equal(capture.tagStarted, true);
        // HK-05: the hold returns after deterministic TAG/local evidence, before
        // vehicle evidence retrieval or any provider call.
        assert.equal(capture.evidenceStarted, false);
        assert.equal(capture.aiCalls, 0);
        assert.equal(capture.savedSafety.triggered, true);
        if (mode === 'tag-deadline') assert.doesNotMatch(capture.savedSafety.notes, /brakes\.padThickness/);
        else assert.match(capture.savedSafety.notes, /brakes\.padThickness/);
        assert.match(capture.savedSafety.notes, /Local hydraulic safety finding/);
        await new Promise(resolve => setTimeout(resolve, 450));
      }
    }, capture);
  } finally {
    route.criticalDiagnosisLimits.deadlineMs = original;
    delete require.cache[routePath]; restores.reverse().forEach(restore => restore());
  }
});

for (const window of ['identity', 'profile']) {
  test(`VIN ${window} deadline stops unfinished diagnosis without fabricating evidence`, async () => {
    const capture = { riskLookup: () => ({vehicleId: 'UNREACHED_PROFILE'}) };
    const restores = stubs(capture);
    const identity = require('../src/services/vehicle.identity');
    const warmup = require('../src/services/vehicle.warmup');
    const tag = require('../src/core/orchestrator/tag.overlay');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    restores.push(stubModule('../src/services/vehicle.identity', {...identity, resolveVehicleIdentity: async (...args) => {
      capture.identityStarted = true;
      if (window === 'identity') await pending;
      return identity.resolveVehicleIdentity(...args);
    }}));
    restores.push(stubModule('../src/services/vehicle.warmup', {...warmup, resolveVehicleProfile: async (...args) => {
      capture.profileStarted = true;
      if (window === 'profile') await pending;
      return warmup.resolveVehicleProfile(...args);
    }}));
    restores.push(stubModule('../src/core/orchestrator/tag.overlay', {...tag, evaluateTag: async (...args) => { capture.tagStarted = true; return tag.evaluateTag(...args); }}));
    const routePath = require.resolve('../src/routes/diagnose');
    delete require.cache[routePath];
    const route = require(routePath);
    const original = route.criticalDiagnosisLimits.deadlineMs;
    route.criticalDiagnosisLimits.deadlineMs = 100;
    try {
      await withServer(route, async base => {
        const {status, body} = await postDiagnose(base, brakeRequest());
        assert.equal(status, 200);
        assertSafetyOnly(body, /sinking brake pedal/i);
        assert.equal(body.result.repairAuthorized, false);
        assert.equal(body.result.tagStatus, 'NOT_CHECKED');
        assert.equal(capture.identityStarted, true);
        assert.equal(!!capture.profileStarted, window === 'profile');
        assert.equal(capture.savedProfile, undefined);
        assert.equal(capture.savedPatterns, undefined);
        assert.equal(capture.savedConflict, undefined);
        assert.equal(capture.savedSafety.triggered, true);
        release();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(!!capture.profileStarted, window === 'profile');
        assert.equal(capture.pipelineInput, undefined);
        assert.equal(capture.tagStarted, undefined);
        assert.equal(capture.evidenceStarted, undefined);
        assert.equal(capture.aiCalls, undefined);
      }, capture);
    } finally {
      release();
      route.criticalDiagnosisLimits.deadlineMs = original;
      delete require.cache[routePath];
      restores.reverse().forEach(restore => restore());
    }
  });
}

test('SAF-001A: reported brake lock excludes all model instructions, paraphrases and nested advice', async () => {
  const phrases = ['Take the vehicle out for a short spin', 'It should be fine for a short trip home', 'Bring the vehicle in under its own power', 'Proceed to the garage at a crawl'];
  const capture = {providerText: JSON.stringify({...brakeDiagnosis,
    recommendedTests: [phrases[0]], notes: phrases[1], additionalChecks: [phrases[2]],
    nested: {items:[{detail:phrases[3]}]}, customInstructions: [phrases[1]],
    probability:[{cause:'Hydraulic leak',likelihood:100,extra:phrases[0]}]
  })};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      const {status,body} = await postDiagnose(base,brakeRequest());
      assert.equal(status,200);
      assert.equal(body.result.driveDisposition,'DO_NOT_DRIVE');
      for(const phrase of phrases) assert.ok(!JSON.stringify(body).includes(phrase),phrase);
      assert.equal(body.result.nested,undefined);
      assert.equal(body.result.customInstructions,undefined);
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore => restore()); }
});

test('SAF-001A: verified DTC explanations cannot carry instructions through flashing MIL lock', async () => {
  const instruction='Test drive after swapping coils to confirm the fix, then drive it home if counts clear';
  const capture={providerText:JSON.stringify({...brakeDiagnosis,codeExplanations:{P0304:instruction}})};
  const restores=stubs(capture);
  const routePath=require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath),async base=>{
      const {status,body}=await postDiagnose(base,baseRequest({vin:'',vehicle:{year:2010,make:'Ford',model:'F-150'},customerStates:['flashing CEL'],mechanicNotices:[],dtcEvidence:[{code:'P0304',source:'SCAN_TOOL',verified:true}]}));
      assert.equal(status,200);
      assert.equal(body.result.driveDisposition,'DO_NOT_DRIVE');
      assert.ok(!JSON.stringify(body).includes(instruction));
      assert.equal(body.result.dtcProvenance.verifiedCount,1);
    });
  } finally {delete require.cache[routePath];restores.reverse().forEach(restore=>restore());}
});


test('SAF-001A: full locked route payload is invariant across valid hostile and failed provider results', async () => {
  const capture = {};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      const request=brakeRequest();
      let expected;
      const marker='UNTRUSTED_PROVIDER_SENTINEL';
      const model={...brakeDiagnosis};
      for(const key of ['primaryCause','notes','estimatedRepairTime','diagnosis','explanation','instructions']) model[key]=marker+' '+key;
      for(const key of ['secondaryCauses','recommendedTests','repairSteps','additionalChecks','proTips','knownIssues','unknownList']) model[key]=[marker+' '+key,{value:marker}];
      model.probability=[{cause:marker,likelihood:100,unknown:{instruction:marker}}];
      for(const key of ['evidence','codeExplanations','localVehicleTelemetry','vehicleIdentity','vehicleConfiguration','unknownObject','traceLog']) model[key]={child:{text:marker}};
      model.repairAuthorized=true;model.driveDisposition='OK_TO_DRIVE';
      for(const providerText of [JSON.stringify(brakeDiagnosis),JSON.stringify(model),'malformed JSON',JSON.stringify({primaryCause:''})]){
        capture.providerText=providerText;capture.aiCalls=0;
        const {status,body}=await postDiagnose(base,request);
        assert.equal(status,200);assert.equal(capture.aiCalls,0);
        assertSafetyOnly(body,/sinking brake pedal/i);
        assert.doesNotMatch(JSON.stringify(body),/UNTRUSTED_PROVIDER_SENTINEL|OK_TO_DRIVE/);
        assert.deepEqual(body.traceLog.logs,['[SAFETY_AUTHORITY] Deterministic safety-only restriction retained.']);
        if(!expected)expected=body.result;
        else assert.deepEqual(body.result,expected);
      }
    });
  } finally {delete require.cache[routePath];restores.reverse().forEach(restore => restore());}
});


test('SAF-002.2: throttle report locks Diagnose before any provider or vehicle evidence dispatch',async()=>{
 const capture={quotaError:true};
 const restores=stubs(capture);
 const routePath=require.resolve('../src/routes/diagnose');
 delete require.cache[routePath];
 try {
  await withServer(require(routePath),async base=>{
   for(const field of ['symptoms','customerStates','mechanicNotices','notes']){
    const request=baseRequest({vin:'',vehicle:{year:2010,make:'Ford',model:'F-150'},symptoms:[],customerStates:[],mechanicNotices:[],notes:[],dtcEvidence:[],[field]:['gas pedal stuck down']});
    const {status,body}=await postDiagnose(base,request);
    assert.equal(status,200,field);
    assertSafetyOnly(body,/unintended acceleration/i);
    assert.equal(body.result.repairAuthorized,false);
    assert.equal(body.result.safetyAuthority,'DETERMINISTIC_REPORTED_HOLD');
    assert.match(body.result.safetyWarning,/neutral/i);
    assert.equal(capture.aiCalls||0,0);
    assert.equal(capture.evidenceStarted,undefined);
    assert.equal(capture.pipelineInput,undefined);
   }
   assert.equal(capture.savedSafety.triggered,true);
  },capture);
 } finally {delete require.cache[routePath];restores.reverse().forEach(restore=>restore());}
});


test('#208 matched no-code, manual and verified intake retain the existing ranking and retrieval boundary', { concurrency: false }, async () => {
  const capture = {};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    const router = require('../src/routes/diagnose');
    await withServer(router, async base => {
      const variants = [
        { records: [], expected: [], excluded: 0 },
        { records: [{code:'P0171',source:'MANUAL_ENTRY',verified:false}], expected: [], excluded: 1 },
        { records: [{code:'P0171',source:'CUSTOMER_REPORTED',verified:true}], expected: [], excluded: 1 },
        { records: [{code:'P0171',source:'PLACEHOLDER',verified:true}], expected: [], excluded: 1 },
        { records: [{code:'P0171',source:'SCAN_TOOL',verified:true}], expected: ['P0171'], excluded: 0 }
      ];
      for (const v of variants) {
        const response = await fetch(base+'/api/diagnose', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(baseRequest({dtcEvidence:v.records}))});
        assert.equal(response.status, 200);
        const {result} = await response.json();
        const packet = JSON.parse(capture.payload.messages[1].content.split('\n').slice(1).join('\n'));
        assert.deepEqual(packet.dtcs,v.expected);
        assert.deepEqual(capture.pipelineInput.codes,v.expected);
        assert.deepEqual(capture.evidenceContext.obdCodes,v.expected);
        assert.equal(packet.dtcProvenance.excludedCount,v.excluded);
        assert.equal(result.dtcProvenance.excludedCount,v.excluded);
        assert.equal(result.dtcProvenance.verifiedCount,v.expected.length);
        assert.deepEqual(Object.keys(result.codeExplanations),v.expected);
        assert.equal(result.repairAuthorized,false);
        assert.equal(result.diagnosticStatus,'UNVERIFIED');
        if(v.excluded)assert.ok(result.recommendedTests.some(t=>/Confirm entered codes using a scan tool/i.test(t)));
      }
    });
  } finally {
    delete require.cache[routePath];
    restores.reverse().forEach(restore=>restore());
  }
});

test('#423: manual Sorento normal and model-safety fallback expose the same configuration boundary', async () => {
  const capture = {};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const request = baseRequest({vin: '', vehicle: {year: 2008, make: 'Kia', model: 'Sorento', engine: '2.7L V6'},
    customerStates: ['clunk on accelerator release'], mechanicNotices: [], dtcEvidence: []});
  try {
    await withServer(require(routePath), async base => {
      const normal = await postDiagnose(base, request);
      assert.equal(normal.status, 200);
      const config = normal.body.result.vehicleConfiguration;
      assert.equal(config.policy, 'PROVE_COMPONENT_EXISTS_OR_QUALIFY_IF_EQUIPPED');
      assert.equal(config.vinStatus, 'MANUAL_UNVERIFIED');
      assert.equal(config.engineStatus, 'MANUAL_UNVERIFIED');
      assert.equal(config.drivetrainStatus, 'UNKNOWN');
      assert.match(config.warnings.join(' '), /manual intake/i);
      capture.providerText = JSON.stringify({...JSON.parse(diagnosticPayload), safetyRisk: true,
        vehicleConfiguration: { vinStatus: 'VIN_VERIFIED', engineStatus: 'VIN_VERIFIED', warnings: ['UNTRUSTED_CONFIG_SENTINEL'] },
        notes: 'UNTRUSTED_CONFIG_SENTINEL', repairAuthorized: true});
      const held = await postDiagnose(base, request);
      assert.equal(held.status, 200);
      assert.equal(held.body.result.safetyAuthority, 'MODEL_SIGNAL_PRECAUTIONARY_HOLD');
      assert.equal(held.body.result.safetyTriage, 'PRECAUTIONARY');
      assert.equal(held.body.result.driveDisposition, 'DO_NOT_DRIVE');
      assert.equal(held.body.result.diagnosisGenerated, false);
      assert.equal(held.body.result.repairAuthorized, false);
      assert.equal(held.body.result.primaryCause, '');
      assert.deepEqual(held.body.result.probability, []);
      assert.deepEqual(held.body.result.repairSteps, []);
      assert.match(held.body.result.safetyWarning, /not been independently verified/i);
      assert.doesNotMatch(JSON.stringify(held.body), /UNTRUSTED_CONFIG_SENTINEL/);
      assert.deepEqual(held.body.result.vehicleConfiguration, config, 'hold retains server-owned boundary, not model fields');
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore => restore()); }
});

test('#423: immediate safety lock retains manual or unknown configuration without waiting for VIN decode', async () => {
  const capture = {decodedVehicle: {year: 2008, make: 'Kia', model: 'Sorento', engine: '3.8L', driveType: '4WD'}};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    await withServer(require(routePath), async base => {
      for (const [vin, vehicle, expected] of [
        ['', {year:2008,make:'Kia',model:'Sorento',engine:'2.7L V6'}, ['MANUAL_UNVERIFIED','MANUAL_UNVERIFIED','UNKNOWN']],
        ['KNDJC735785123456', {engine:'3.8L',driveType:'4WD'}, ['UNKNOWN','MANUAL_UNVERIFIED','MANUAL_UNVERIFIED']],
        ['', {}, ['MANUAL_UNVERIFIED','UNKNOWN','UNKNOWN']],
        ['', {engine:{toString:'UNTRUSTED_CONFIG_SENTINEL'},drive:{toString:'UNTRUSTED_CONFIG_SENTINEL'}}, ['MANUAL_UNVERIFIED','UNKNOWN','UNKNOWN']]
      ]) {
        const {status,body} = await postDiagnose(base, baseRequest({vin,vehicle,customerStates:['gas pedal stuck down'],mechanicNotices:[],dtcEvidence:[]}));
        assert.equal(status, 200);
        assertSafetyOnly(body, /unintended acceleration/i);
        const cfg = body.result.vehicleConfiguration;
        assert.equal(cfg.policy, 'PROVE_COMPONENT_EXISTS_OR_QUALIFY_IF_EQUIPPED');
        assert.deepEqual([cfg.vinStatus,cfg.engineStatus,cfg.drivetrainStatus],expected);
        assert.match(cfg.warnings.join(' '), /manual intake/);
        assert.equal(cfg.guardedCandidateCount,0);
        assert.doesNotMatch(JSON.stringify(body), /UNTRUSTED_CONFIG_SENTINEL|KNDJC735785123456/);
      }
      assert.equal(capture.decodeCalls || 0,0);
      assert.equal(capture.aiCalls || 0,0);
      assert.equal(capture.evidenceStarted,undefined);
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore => restore()); }
});

test('#423: full and partial VIN resolution qualify only the completed decoder fields on normal and hold paths', async () => {
  const capture = {};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const request = baseRequest({vehicle:{year:2008,make:'Kia',model:'Sorento',engine:'2.7L V6',drivetrain:'FWD'},
    customerStates:['clunk on accelerator release'],mechanicNotices:[],dtcEvidence:[]});
  try {
    await withServer(require(routePath), async base => {
      for (const [decoded, expected] of [
        [{year:2008,make:'Kia',model:'Sorento',engine:'3.8L',engineCylinders:'6',driveType:'4WD'}, ['VIN_VERIFIED','VIN_VERIFIED','VIN_VERIFIED']],
        [{year:2008,make:'Kia',model:'Sorento'}, ['VIN_VERIFIED','MANUAL_UNVERIFIED','MANUAL_UNVERIFIED']],
        [{year:2008,make:'Kia',model:'Sorento',engine:'3.8L',engineCylinders:'6'}, ['VIN_VERIFIED','VIN_VERIFIED','MANUAL_UNVERIFIED']],
        [null, ['UNKNOWN','MANUAL_UNVERIFIED','MANUAL_UNVERIFIED']]
      ]) {
        capture.decodedVehicle = decoded;
        capture.providerText = diagnosticPayload;
        const normal = await postDiagnose(base, request);
        assert.equal(normal.status,200);
        const nc = normal.body.result.vehicleConfiguration;
        assert.deepEqual([nc.vinStatus,nc.engineStatus,nc.drivetrainStatus],expected);
        capture.providerText = JSON.stringify({...JSON.parse(diagnosticPayload),safetyRisk:true});
        const held = await postDiagnose(base,request);
        assert.equal(held.status,200);
        const cfg = held.body.result.vehicleConfiguration;
        assert.deepEqual([cfg.vinStatus,cfg.engineStatus,cfg.drivetrainStatus],expected);
        assert.deepEqual(cfg.contradictions,nc.contradictions);
        assert.deepEqual(cfg.warnings,nc.warnings);
        if (expected[1] === 'MANUAL_UNVERIFIED') assert.match(cfg.warnings.join(' '), /engine entry is manual\/unverified/i);
        if (expected[2] === 'MANUAL_UNVERIFIED' && decoded) assert.match(cfg.warnings.join(' '), /drivetrain entry is manual\/unverified/i);
        if (expected[2] === 'VIN_VERIFIED') assert.ok(cfg.contradictions.some(item=>item.code==='VIN_DRIVETRAIN_MISMATCH'));
        assert.equal(cfg.guardedCandidateCount, 0);
        assert.equal(held.body.result.driveDisposition,'DO_NOT_DRIVE');
        assert.equal(held.body.result.repairAuthorized,false);
        assert.equal(held.body.result.diagnosisGenerated,false);
      }
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore => restore()); }
});

test('#423: provider outage preserves completed configuration on deterministic measurement hold, not a candidate on ordinary failure', async () => {
  const capture = {quotaError:true,localSafetyNotes:'Deterministic hydraulic safety finding'};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const request = baseRequest({vin:'',vehicle:{year:2008,make:'Kia',model:'Sorento',engine:'2.7L V6'},
    customerStates:['clunk on accelerator release'],mechanicNotices:[],dtcEvidence:[]});
  try {
    await withServer(require(routePath), async base => {
      const held = await postDiagnose(base,request);
      assert.equal(held.status,200);
      assertSafetyOnly(held.body,/critical deterministic safety finding/i);
      assert.equal(held.body.result.safetyAuthority,'DETERMINISTIC_PROVISIONAL_HOLD');
      assert.match(held.body.result.notes,/hydraulic safety finding/);
      assert.deepEqual([held.body.result.vehicleConfiguration.vinStatus,held.body.result.vehicleConfiguration.engineStatus,held.body.result.vehicleConfiguration.drivetrainStatus],['MANUAL_UNVERIFIED','MANUAL_UNVERIFIED','UNKNOWN']);
      assert.equal(capture.aiCalls,1);
      capture.localSafetyNotes = '';
      const measured = await postDiagnose(base,{...request,vehicle:{...request.vehicle,componentData:{brakes:{padThicknessMm:1.5}}}});
      assert.equal(measured.status,200);
      assertSafetyOnly(measured.body,/critical deterministic safety finding/i);
      assert.equal(measured.body.result.tagStatus,'CHECKED');
      assert.equal(measured.body.result.tagOverrides[0].value,1.5);
      assert.deepEqual(measured.body.result.vehicleConfiguration,held.body.result.vehicleConfiguration);
      assert.equal(capture.aiCalls,2);
      const failed = await postDiagnose(base,request);
      assert.equal(failed.status,503);
      assert.equal(failed.body.success,false);
      assert.equal(failed.body.diagnosisGenerated,false);
      assert.equal(failed.body.repairAuthorized,false);
      assert.equal(failed.body.result,undefined);
      assert.doesNotMatch(JSON.stringify(failed.body),/org_PRIVATE/);
    });
  } finally { delete require.cache[routePath]; restores.reverse().forEach(restore => restore()); }
});

test('#423: deadline before VIN decode completes retains only intake snapshot; late decode cannot revise response', async () => {
  let release;
  const capture = {decodedVehicle:{year:2008, make:'Kia',model:'Sorento',engine:'3.8L',driveType:'4WD'}, decodePending:new Promise(resolve => {release=resolve;})};
  const restores = stubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const route = require(routePath);
  route.criticalDiagnosisLimits.deadlineMs = 100;
  try {
    await withServer(route, async base => {
      const held = await postDiagnose(base,brakeRequestWithVin());
      assert.equal(held.status,200);
      assertSafetyOnly(held.body,/sinking brake pedal/i);
      const cfg = held.body.result.vehicleConfiguration;
      assert.deepEqual([cfg.vinStatus,cfg.engineStatus,cfg.drivetrainStatus],['UNKNOWN','MANUAL_UNVERIFIED','UNKNOWN']);
      assert.equal(capture.decodeCalls,1);
      release();
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(capture.aiCalls,undefined);
      assert.equal(capture.pipelineInput,undefined);
    });
  } finally {release(); delete require.cache[routePath]; restores.reverse().forEach(restore => restore());}
  function brakeRequestWithVin() { return {...brakeRequest(),vin:'KNDJC735785123456'}; }
});
