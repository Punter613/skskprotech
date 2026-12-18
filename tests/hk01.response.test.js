'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => { if (previous) require.cache[resolved] = previous; else delete require.cache[resolved]; };
}

async function withServer(router, run) {
  const app = express(); app.use(express.json()); app.use('/api/diagnose', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

const MODEL_SAYS_FINE = JSON.stringify({
  urgency: 'monitor', safetyRisk: false, primaryCause: 'Brake noise requires confirmation',
  secondaryCauses: [], codeExplanations: {}, probability: [{ cause: 'Pad wear', likelihood: 100 }],
  knownIssues: [], repairSteps: ['Measure pad thickness'], proTips: [], recommendedTests: ['Measure pad thickness'],
  additionalChecks: [], estimatedRepairTime: '0.5 hour', notes: 'Confirm before repair.'
});

function stubs(capture, { patternHit = null, providerError = null, providerDelayMs = 0, providerText = MODEL_SAYS_FINE, localSafety = false } = {}) {
  const realWarmup = require('../src/services/vehicle.warmup');
  return [
    stubModule('../src/services/ai/aiClient', { aiChat: async payload => {
      capture.payload = payload; capture.calls = (capture.calls || 0) + 1;
      if (providerDelayMs) await new Promise(resolve => setTimeout(resolve, providerDelayMs));
      if (providerError) throw providerError;
      return { choices: [{ message: { content: Array.isArray(providerText) ? providerText[Math.min(capture.calls - 1,providerText.length - 1)] : providerText } }], model: 'test-model' };
    }}),
    stubModule('../src/services/vehicle.warmup', {
      resolveVehicleProfile: realWarmup.resolveVehicleProfile,
      waitForVehicleWarmup: async () => ({ status: 'READY' })
    }),
    stubModule('../src/services/vehicle.evidence', {
      collectVehicleEvidence: async () => ({ available: false, oem: { references: [] }, tsbs: { references: [] }, sources: [] }),
      selectRelevantTsbs: () => []
    }),
    stubModule('../src/services/pipeline.engine', { runDiagnosticPipeline: () => ({
      type: 'diagnostic_plan', steps: [], profile: null, vinBuildProfile: null, localSafetyTriggered: localSafety,
      safetyNotes: localSafety ? 'Local hydraulic safety finding' : '', matchedPatterns: [], assemblyData: null, confidence: { percentage: 30, rating: 'LOW' },
      symptomTelemetry: { hasMismatchedSignals: false, categories: {}, overlappingClassesCount: 0 }
    })}),
    stubModule('../src/knowledge/vehicle.risk.table', { getVehicleRiskProfile: () => null }),
    stubModule('../src/knowledge/failure.patterns', { findKnownPatterns: () => (patternHit ? [patternHit] : []) }),
    stubModule('../src/knowledge/procedure.data', { getLocalProcedure: () => null })
  ];
}

async function post(body, opts) {
  const capture = {}, restores = stubs(capture, opts), routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    const router = require('../src/routes/diagnose'); let out;
    if (opts?.deadlineMs) router.criticalDiagnosisLimits.deadlineMs = opts.deadlineMs;
    await withServer(router, async base => {
      const response = await fetch(`${base}/api/diagnose`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      });
      out = { status: response.status, body: await response.json(), capture };
    });
    return out;
  } finally {
    delete require.cache[routePath]; restores.reverse().forEach(restore => restore());
  }
}

const base = (vehicleExtra = {}, bodyExtra = {}) => ({
  vin: 'SHORT', mileage: 90000,
  vehicle: { year: 2015, make: 'Honda', model: 'Civic', ...vehicleExtra },
  customerStates: ['squealing when braking'], mechanicNotices: [], dtcEvidence: [], ...bodyExtra
});

function packetFrom(capture) {
  const msg = capture.payload.messages[1].content;
  return JSON.parse(msg.split('\n').slice(1).join('\n'));
}


test('HK-01 baseline: model must not authorize repair or verify diagnosis', async () => {
 const model = {...JSON.parse(MODEL_SAYS_FINE), repairAuthorized:true, diagnosticStatus:'VERIFIED', verified:true, clearedToDrive:true};
 const {status,body,capture}=await post(base(),{providerText:JSON.stringify(model)});
 assert.equal(status,200);
 assert.ok(capture.calls>0);
 const r=body.result;
 console.log('HK01 OBSERVED',JSON.stringify({repairAuthorized:r.repairAuthorized,diagnosticStatus:r.diagnosticStatus,verified:r.verified,clearedToDrive:r.clearedToDrive}));
 assert.notEqual(r.repairAuthorized,true);
 assert.notEqual(r.diagnosticStatus,'VERIFIED');
 assert.notEqual(r.verified,true);
 assert.notEqual(r.clearedToDrive,true);
});

test('HK01 arbitrary fields rejected while legitimate content survives', async () => {
 const model={...JSON.parse(MODEL_SAYS_FINE),inventedField:{authority:true},diagnosticConfidence:{percentage:100,rating:'VERIFIED'},probability:[{cause:'Pad wear',likelihood:80,inventedNested:true}],recommendedTests:['Measure pad thickness',{invented:true}]};
 const {status,body}=await post(base(),{providerText:JSON.stringify(model)});
 assert.equal(status,200);
 const r=body.result;
 assert.equal(Object.hasOwn(r,'inventedField'),false);
 assert.deepEqual(r.probability,[{cause:'Pad wear',likelihood:80}]);
 assert.equal(r.primaryCause,model.primaryCause);
 assert.ok(r.recommendedTests.includes('Measure pad thickness'));
 assert.ok(r.recommendedTests.every(v=>typeof v==='string'));
 assert.equal(r.diagnosticConfidence.percentage,30);
 assert.equal(r.repairAuthorized,false);
});
