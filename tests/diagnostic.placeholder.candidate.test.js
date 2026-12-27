'use strict';

// B15 (EVID-001): placeholder model answers are never presented as a diagnosis.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { isValidDiagnosticCandidate, assertValidDiagnosticResult } = require('../src/core/evidence/diagnostic.candidate');

test('B15: placeholder causes are not valid diagnostic candidates', () => {
  for (const value of ['Unknown', 'unknown.', 'N/A', 'n/a', 'NA', 'TBD', '?', '???', 'None', 'Undetermined', 'Unknown cause', 'Not determined', 'Maybe', 'Pending']) {
    assert.equal(isValidDiagnosticCandidate(value), false, value);
  }
  for (const value of ['Ignition coil failure (cylinder 1)', 'Unknown noise source near front suspension', 'Vacuum leak at intake manifold gasket']) {
    assert.equal(isValidDiagnosticCandidate(value), true, value);
  }
  assert.throws(() => assertValidDiagnosticResult({ primaryCause: 'Unknown', probability: [{ cause: 'Unknown', likelihood: 100 }] }));
  assert.throws(() => assertValidDiagnosticResult({ probability: [{ cause: 'TBD', likelihood: 60 }] }));
});

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => { if (previous) require.cache[resolved] = previous; else delete require.cache[resolved]; };
}

test('B15: a placeholder model answer becomes an explicit insufficient-evidence result, not a generated diagnosis', { concurrency: false }, async () => {
  let calls = 0;
  const placeholder = JSON.stringify({ urgency: 'soon', safetyRisk: false, primaryCause: 'Unknown', secondaryCauses: ['N/A'], codeExplanations: {},
    probability: [{ cause: 'Unknown', likelihood: 60 }, { cause: 'TBD', likelihood: 40 }], knownIssues: [], repairSteps: [], proTips: [],
    recommendedTests: ['N/A'], additionalChecks: [], estimatedRepairTime: 'N/A', notes: '' });
  const restores = [
    stubModule('../src/services/ai/aiClient', { aiChat: async () => { calls += 1; return { choices: [{ message: { content: placeholder } }], _provider: 'test' }; } }),
    stubModule('../src/services/vehicle.warmup', { resolveVehicleProfile: async (vin, vehicle = {}) => vehicle, waitForVehicleWarmup: async () => ({ status: 'TEST_STUB' }) }),
    stubModule('../src/services/vehicle.evidence', { collectVehicleEvidence: async () => ({ available: false, oem: { references: [] }, tsbs: { references: [] }, recalls: [], knownIssues: [], sources: [], errors: [] }), selectRelevantTsbs: () => [] })
  ];
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const quiet = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try {
    const app = express();
    app.use(express.json());
    app.use('/api/diagnose', require('../src/routes/diagnose'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/diagnose`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vehicle: { year: 2016, make: 'Chevrolet', model: 'Malibu' }, customerStates: ['Rough idle'], mechanicNotices: ['No parts replaced yet'] })
      });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(calls, 2, 'one stricter retry, then insufficient evidence');
      assert.equal(body.result.diagnosticStatus, 'INSUFFICIENT_EVIDENCE');
      assert.equal(body.result.diagnosisGenerated, false);
      assert.notEqual(body.result.primaryCause, 'Unknown');
      assert.equal((body.result.probability || []).some(p => /^(unknown|tbd)$/i.test(p.cause)), false);
    } finally { await new Promise(r => server.close(r)); }
  } finally {
    [console.log, console.warn, console.error] = quiet;
    restores.reverse().forEach(fn => fn());
    delete require.cache[routePath];
  }
});

// Stride J2 R1 (owner ruling Brian, Dec 26 2026): ten non-answers found by
// the Dec 26 probe name no part or fault and are not diagnostic candidates.
test('J2 R1: the ten probed non-answers are rejected; real causes that share words stay valid', () => {
  for (const value of ['Insufficient diagnostic data', 'Insufficient data', 'Insufficient evidence', 'Not enough information',
    'More information needed', 'Need more data', 'Cannot be determined without further testing', 'Further diagnosis required',
    'Unable to diagnose', 'No diagnosis possible', 'Insufficient diagnostic data.', 'insufficient data provided', 'Additional testing required']) {
    assert.equal(isValidDiagnosticCandidate(value), false, value);
  }
  for (const value of ['Insufficient fuel pressure from weak pump', 'Insufficient coolant flow from failed water pump', 'Faulty MAF sensor',
    'Limited slip differential clutch wear', 'Data link connector pin 16 open (no power to scan tool)', 'Unable to hold idle due to vacuum leak']) {
    assert.equal(isValidDiagnosticCandidate(value), true, value);
  }
  assert.throws(() => assertValidDiagnosticResult({ primaryCause: 'Insufficient diagnostic data' }));
});

test('J2 R1: a literal "Insufficient diagnostic data" answer becomes INSUFFICIENT_EVIDENCE, not a generated diagnosis (#410 residual)', { concurrency: false }, async () => {
  let calls = 0;
  const placeholder = JSON.stringify({ urgency: 'soon', safetyRisk: false, primaryCause: 'Insufficient diagnostic data', secondaryCauses: ['More information needed'], codeExplanations: {},
    probability: [{ cause: 'Insufficient data', likelihood: 60 }, { cause: 'Need more data', likelihood: 40 }], knownIssues: [], repairSteps: [], proTips: [],
    recommendedTests: ['N/A'], additionalChecks: [], estimatedRepairTime: 'N/A', notes: '' });
  const restores = [
    stubModule('../src/services/ai/aiClient', { aiChat: async () => { calls += 1; return { choices: [{ message: { content: placeholder } }], _provider: 'test' }; } }),
    stubModule('../src/services/vehicle.warmup', { resolveVehicleProfile: async (vin, vehicle = {}) => vehicle, waitForVehicleWarmup: async () => ({ status: 'TEST_STUB' }) }),
    stubModule('../src/services/vehicle.evidence', { collectVehicleEvidence: async () => ({ available: false, oem: { references: [] }, tsbs: { references: [] }, recalls: [], knownIssues: [], sources: [], errors: [] }), selectRelevantTsbs: () => [] })
  ];
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const quiet = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try {
    const app = express();
    app.use(express.json());
    app.use('/api/diagnose', require('../src/routes/diagnose'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/diagnose`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vehicle: { year: 2016, make: 'Chevrolet', model: 'Malibu' }, customerStates: ['Rough idle'], mechanicNotices: ['No parts replaced yet'] })
      });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(calls, 2, 'one stricter retry, then insufficient evidence');
      assert.equal(body.result.diagnosticStatus, 'INSUFFICIENT_EVIDENCE');
      assert.equal(body.result.diagnosisGenerated, false);
      assert.notEqual(body.result.primaryCause, 'Insufficient diagnostic data');
      assert.equal((body.result.probability || []).some(p => /insufficient|need more|information needed/i.test(p.cause)), false);
    } finally { await new Promise(r => server.close(r)); }
  } finally {
    [console.log, console.warn, console.error] = quiet;
    restores.reverse().forEach(fn => fn());
    delete require.cache[routePath];
  }
});

test('B15: placeholder entries are dropped from a real diagnosis lists and probabilities', { concurrency: false }, async () => {
  const answer = JSON.stringify({ urgency: 'soon', safetyRisk: false, primaryCause: 'Vacuum leak at intake manifold gasket',
    secondaryCauses: ['N/A', 'Cracked PCV hose', 'Unknown'], codeExplanations: {},
    probability: [{ cause: 'Vacuum leak at intake manifold gasket', likelihood: 60 }, { cause: 'TBD', likelihood: 25 }, { cause: 'Cracked PCV hose', likelihood: 15 }],
    knownIssues: [], repairSteps: [], proTips: ['?'], recommendedTests: ['N/A', 'Smoke test the intake for leaks'], additionalChecks: ['none'], estimatedRepairTime: '1 hour', notes: '' });
  const restores = [
    stubModule('../src/services/ai/aiClient', { aiChat: async () => ({ choices: [{ message: { content: answer } }], _provider: 'test' }) }),
    stubModule('../src/services/vehicle.warmup', { resolveVehicleProfile: async (vin, vehicle = {}) => vehicle, waitForVehicleWarmup: async () => ({ status: 'TEST_STUB' }) }),
    stubModule('../src/services/vehicle.evidence', { collectVehicleEvidence: async () => ({ available: false, oem: { references: [] }, tsbs: { references: [] }, recalls: [], knownIssues: [], sources: [], errors: [] }), selectRelevantTsbs: () => [] })
  ];
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const quiet = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try {
    const app = express();
    app.use(express.json());
    app.use('/api/diagnose', require('../src/routes/diagnose'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/diagnose`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vehicle: { year: 2016, make: 'Chevrolet', model: 'Malibu' }, customerStates: ['Rough idle'], mechanicNotices: ['No parts replaced yet'] })
      });
      const { result } = await res.json();
      assert.equal(res.status, 200);
      assert.equal(result.diagnosticStatus, 'UNVERIFIED');
      assert.equal(result.primaryCause, 'Vacuum leak at intake manifold gasket');
      assert.deepEqual(result.secondaryCauses, ['Cracked PCV hose']);
      assert.deepEqual(result.probability.map(p => p.cause), ['Vacuum leak at intake manifold gasket', 'Cracked PCV hose']);
      assert.ok(result.recommendedTests.includes('Smoke test the intake for leaks'));
      assert.equal(result.recommendedTests.includes('N/A'), false);
      assert.equal((result.proTips || []).includes('?'), false);
      assert.equal((result.additionalChecks || []).includes('none'), false);
    } finally { await new Promise(r => server.close(r)); }
  } finally {
    [console.log, console.warn, console.error] = quiet;
    restores.reverse().forEach(fn => fn());
    delete require.cache[routePath];
  }
});
