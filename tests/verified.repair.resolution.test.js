'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { buildVerifiedCase, fingerprint } = require('../src/core/evidence/verified.case');
const {
  buildVerifiedRepairResolution,
  assertRepairResolutionIntegrity,
  MAX_PART_LINES,
  verifiedOperations
} = require('../src/core/evidence/verified.repair.resolution');

function makeVerifiedCase(rustMultiplier) {
  const evidencePacket = {
    schemaVersion: 1,
    stage: 'DIAGNOSE',
    vehicle: { year: 2016, make: 'Chevrolet', model: 'Malibu', engine: '2.5L' },
    observations: { customer: ['rough idle'], mechanic: [], completedWork: [] },
    dtcs: ['P0301'],
    measurements: { trust: 'TRUSTED_PRE_TAG_INPUT', values: {} },
    deterministic: { vehicleProfile: { vehicleId: 'CHEVROLET_MALIBU_TEST', ...(rustMultiplier === undefined ? {} : { rustMultiplier }) } },
    evidence: { oem: [], tsbs: [], sources: [], available: false },
    contradictions: []
  };

  return buildVerifiedCase({
    jobId: 'repair-resolution-job',
    status: 'VERIFIED',
    vehicle: evidencePacket.vehicle,
    diagnosis: { result: { primaryCause: 'Ignition coil failure', probability: [] }, evidencePacket, revision: 1 },
    tests: [{
      id: 'T1',
      name: 'coil swap',
      result: 'misfire moved',
      evidenceRole: 'CONFIRMS',
      confirmedFault: 'Ignition coil failure'
    }],
    verification: {
      confirmed: true,
      confirmedCause: 'Ignition coil failure',
      conclusion: 'Fault followed coil',
      notes: 'Confirmed by mechanic',
      evidenceTestIds: ['T1'],
      diagnosisRevision: 1,
      verifiedAt: '2026-08-15T00:00:00.000Z'
    }
  });
}

test('repair resolution is bound to VERIFIED_CASE and mechanic-owned pricing inputs', () => {
  const verifiedCase = makeVerifiedCase();
  const resolution = buildVerifiedRepairResolution({
    verifiedCase,
    laborRate: 65,
    laborRateSource: 'MECHANIC_INPUT',
    laborHours: 1.5,
    modelEstimatedHours: 4,
    parts: [
      { partNumber: 'COIL-1', description: 'Ignition coil', quantity: 1, unitPrice: 72.5 },
      { partNumber: 'BOOT-1', description: 'Coil boot', quantity: 2, unitPrice: 6.25 }
    ]
  });

  assert.equal(resolution.verifiedCaseFingerprint, verifiedCase.fingerprint);
  assert.deepEqual(resolution.repairScope, verifiedCase.repairScope);
  assert.deepEqual(resolution.operations, verifiedOperations(verifiedCase.repairScope));
  assert.equal(resolution.operations.length, 1);
  assert.equal(resolution.labor.operationId, resolution.operations[0].operationId);
  assert.ok(resolution.parts.every(part => part.operationId === resolution.operations[0].operationId));
  assert.equal(resolution.labor.hours, 1.5);
  assert.equal(resolution.labor.hoursSource, 'MECHANIC_INPUT');
  assert.equal(resolution.labor.hourlyRate, 65);
  assert.equal(resolution.labor.rateSource, 'MECHANIC_INPUT');
  assert.equal(resolution.partsTotal, 85);
  assert.equal(resolution.pricingAuthority, 'MECHANIC');
  assert.equal(resolution.diagnosticAuthority, 'VERIFIED_CASE');
  assert.ok(resolution.fingerprint);
  assert.doesNotThrow(() => assertRepairResolutionIntegrity(resolution, verifiedCase));
});

test('model labor hours remain explicitly advisory when mechanic hours are absent', () => {
  const verifiedCase = makeVerifiedCase();
  const resolution = buildVerifiedRepairResolution({
    verifiedCase,
    laborRate: 70,
    modelEstimatedHours: 2.25,
    partsCost: 90
  });

  assert.equal(resolution.labor.hours, 2.25);
  assert.equal(resolution.labor.hoursSource, 'MODEL_ADVISORY');
  assert.equal(resolution.partsTotal, 90);
  assert.equal(resolution.parts[0].source, 'MECHANIC_INPUT');
});

const invalidMechanicHours = [null, '', '   ', false, true, [], [1], {}, -1, '-0.1', '0x10', 'NaN', 'Infinity', '1e309', 40.01, 41, '41', 1e20];
test('explicit invalid labor hours reject rather than defaulting or clamping', () => {
  const verifiedCase = makeVerifiedCase();
  for (const laborHours of invalidMechanicHours) {
    assert.throws(() => buildVerifiedRepairResolution({
      verifiedCase, laborRate: 65, laborHours, modelEstimatedHours: 2.5
    }), err => err.code === 'INVALID_ESTIMATE_PRICING', JSON.stringify(laborHours));
  }
});

test('explicit numeric zero labor hours is preserved as mechanic input', () => {
  const verifiedCase = makeVerifiedCase();
  for (const laborHours of [0, '0']) {
    const resolution = buildVerifiedRepairResolution({
      verifiedCase,
      laborRate: 65,
      laborHours,
      modelEstimatedHours: 2.5
    });
    assert.equal(resolution.labor.hours, 0);
    assert.equal(resolution.labor.hoursSource, 'MECHANIC_INPUT');
  }
});

test('labor rate provenance preserves system default source', () => {
  const verifiedCase = makeVerifiedCase();
  const resolution = buildVerifiedRepairResolution({
    verifiedCase,
    laborRate: 65,
    laborRateSource: 'SYSTEM_DEFAULT',
    modelEstimatedHours: 1
  });
  assert.equal(resolution.labor.hourlyRate, 65);
  assert.equal(resolution.labor.rateSource, 'SYSTEM_DEFAULT');
});

test('oversized part lists fail closed instead of truncating totals', () => {
  const verifiedCase = makeVerifiedCase();
  const parts = Array.from({ length: MAX_PART_LINES + 1 }, (_, index) => ({
    description: `Part ${index + 1}`,
    quantity: 1,
    unitPrice: 1
  }));
  assert.throws(
    () => buildVerifiedRepairResolution({ verifiedCase, laborRate: 65, modelEstimatedHours: 1, parts }),
    /at most 40 part lines/i
  );
});

test('altered labor operation identifiers fail closed', () => {
  const verifiedCase = makeVerifiedCase();
  assert.throws(
    () => buildVerifiedRepairResolution({
      verifiedCase,
      laborRate: 65,
      laborHours: 1,
      operationId: 'VERIFY_OP_999_ALTERNATE_REPAIR'
    }),
    /bind to a VERIFIED_CASE repair operation/i
  );
});

test('part lines cannot bind to an operation outside VERIFIED_CASE', () => {
  const verifiedCase = makeVerifiedCase();
  assert.throws(
    () => buildVerifiedRepairResolution({
      verifiedCase,
      laborRate: 65,
      laborHours: 1,
      parts: [{
        operationId: 'VERIFY_OP_999_UNVERIFIED_REPAIR',
        description: 'Unverified repair part',
        quantity: 1,
        unitPrice: 50
      }]
    }),
    /bind to a VERIFIED_CASE repair operation/i
  );
});

test('altered operation set fails integrity validation even with recomputed outer fingerprint', () => {
  const verifiedCase = makeVerifiedCase();
  const resolution = JSON.parse(JSON.stringify(buildVerifiedRepairResolution({
    verifiedCase,
    laborRate: 65,
    laborHours: 1,
    partsCost: 80
  })));
  resolution.operations[0].cause = 'Different repair';
  delete resolution.fingerprint;
  resolution.fingerprint = fingerprint(resolution);
  assert.throws(() => assertRepairResolutionIntegrity(resolution, verifiedCase), /operation set/i);
});

test('tampered repair resolution fails integrity validation', () => {
  const verifiedCase = makeVerifiedCase();
  const resolution = JSON.parse(JSON.stringify(buildVerifiedRepairResolution({
    verifiedCase,
    laborRate: 65,
    laborHours: 1,
    partsCost: 80
  })));
  resolution.labor.hours = 9;
  assert.throws(() => assertRepairResolutionIntegrity(resolution, verifiedCase), /integrity/i);
});

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

let lastAiPrompt = '';
let advisoryHours = 4;
stubModule('../src/services/ai/aiClient', {
  aiChat: async payload => {
    lastAiPrompt = (payload?.messages || []).map(message => message.content).join('\n');
    return {
      model: 'test-model',
      _provider: 'test',
      choices: [{ message: { content: JSON.stringify({
        priority: 'medium',
        diagnosis: 'wrong model wording',
        estimatedHours: advisoryHours,
        candidates: [{
          cause: 'wrong cause', component: 'wrong component', modelConfidence: 80,
          evidenceRefs: [], contradictions: [], confirmationTests: [], evidenceClass: 'MODEL_INFERENCE',
          factorySupported: false, mechanicSupported: false, measuredSupported: false,
          confirmationRequired: false, confirmed: true, repairAuthorized: true
        }],
        repairActions: [], repairSteps: [], proTips: [], additionalChecks: [], notes: ''
      }) } }]
    };
  }
});

let estimateWrites = 0;
stubModule('../src/db', { supabase: { from(table) {
  assert.equal(table, 'estimates');
  return { async insert() { estimateWrites++; } };
} } });

const estimateRouter = require('../src/routes/estimate');

async function withServer(run) {
  const app = express();
  app.use(express.json());
  app.use('/estimate', estimateRouter);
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

test('Estimate deterministically consumes resolved mechanic labor and parts while keeping verified scope', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    const response = await fetch(`${base}/estimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        verifiedCase,
        laborRate: 65,
        laborHours: 1.5,
        parts: [
          { description: 'Ignition coil', quantity: 1, unitPrice: 75 },
          { description: 'Boot', quantity: 2, unitPrice: 5 }
        ]
      })
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.estimate.estimatedHours, 1.5);
    assert.equal(body.estimate.laborCost, 97.5);
    assert.equal(body.estimate.partsCost, 85);
    assert.equal(body.estimate.total, 182.5);
    assert.equal(body.estimate.repairResolution.labor.hoursSource, 'MECHANIC_INPUT');
    assert.equal(body.estimate.repairResolution.labor.rateSource, 'MECHANIC_INPUT');
    assert.equal(body.estimate.repairResolution.partsTotal, 85);
    assert.equal(body.estimate.repairResolution.verifiedCaseFingerprint, verifiedCase.fingerprint);
    assert.equal(body.estimate.repairResolution.labor.operationId, body.estimate.repairResolution.operations[0].operationId);
    assert.ok(body.estimate.repairResolution.parts.every(part => part.operationId === body.estimate.repairResolution.operations[0].operationId));
    assert.equal(body.estimate.candidates[0].cause, 'Ignition coil failure');
    assert.equal(body.estimate.probability[0].likelihood, 100);
    assert.equal(body.estimate.evidence.repairResolutionFingerprint, body.estimate.repairResolution.fingerprint);
  });
});

test('Estimate ignores tampered request vehicle and repair text in favor of VERIFIED_CASE', async () => {
  const verifiedCase = makeVerifiedCase();
  lastAiPrompt = '';
  await withServer(async base => {
    const response = await fetch(`${base}/estimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        verifiedCase,
        vehicle: { year: 2025, make: 'Ford', model: 'F-150' },
        vin: 'TAMPEREDVIN',
        repairScope: [{ cause: 'Replace transmission' }],
        verifiedDiagnosis: { confirmedCause: 'Replace transmission' },
        laborHours: 1,
        partsCost: 10,
        laborRate: 65
      })
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.match(lastAiPrompt, /2016 Chevrolet Malibu/);
    assert.doesNotMatch(lastAiPrompt, /2025 Ford F-150|TAMPEREDVIN|Replace transmission/);
    assert.equal(body.estimate.repairResolution.repairScope[0].cause, 'Ignition coil failure');
    assert.equal(body.estimate.candidates[0].cause, 'Ignition coil failure');
  });
});

test('Estimate fails closed when a part line names an unverified operation', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    const response = await fetch(`${base}/estimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        verifiedCase,
        laborHours: 1,
        parts: [{
          operationId: 'VERIFY_OP_999_UNVERIFIED_REPAIR',
          description: 'Transmission assembly',
          quantity: 1,
          unitPrice: 1000
        }]
      })
    });
    const body = await response.json();
    assert.equal(response.status, 409);
    assert.equal(body.success, false);
    assert.equal(body.code, 'VERIFIED_CASE_REQUIRED_OR_INVALID');
    assert.equal(body.estimate, undefined);
  });
});

test('PR-E: an omitted labor rate is refused, never defaulted, before any provider call or write', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    lastAiPrompt = '';
    const writes = estimateWrites;
    const response = await fetch(`${base}/estimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verifiedCase, laborHours: 1, partsCost: 10 })
    });
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.code, 'LABOR_RATE_REQUIRED');
    assert.equal(body.estimate, undefined);
    assert.equal(lastAiPrompt, '');
    assert.equal(estimateWrites, writes);
    const priced = await fetch(`${base}/estimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verifiedCase, laborHours: 1, partsCost: 10, laborRate: 95 })
    });
    const pricedBody = await priced.json();
    assert.equal(priced.status, 200);
    assert.equal(pricedBody.estimate.repairResolution.labor.hourlyRate, 95);
    assert.equal(pricedBody.estimate.repairResolution.labor.rateSource, 'MECHANIC_INPUT');
  });
});

test('Estimate rejects invalid explicit flat prices before provider dispatch', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    for (const field of ['laborRate', 'partsCost']) {
      for (const value of [null, '', ' ', false, true, [], [12], {}, -1, 'NaN', 'Infinity', '0x10', '1e309', 1e20]) {
        lastAiPrompt = '';
        const response = await fetch(`${base}/estimate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ verifiedCase, laborHours: 1, [field]: value })
        });
        const body = await response.json();
        assert.equal(response.status, 400, field + ': ' + JSON.stringify(value));
        assert.equal(body.code, 'INVALID_ESTIMATE_PRICING');
        assert.equal(body.estimate, undefined);
        assert.equal(lastAiPrompt, '', 'invalid price must not consume provider quota');
      }
    }
  });
});

test('Estimate preserves zero and fractional flat prices as mechanic input', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    for (const [laborRate, partsCost, expected] of [[0, 0, 0], ['87.25', '12.34', 99.59]]) {
      const response = await fetch(`${base}/estimate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ verifiedCase, laborHours: 1, laborRate, partsCost })
      });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.estimate.repairResolution.labor.rateSource, 'MECHANIC_INPUT');
      assert.equal(body.estimate.repairResolution.labor.hourlyRate, Number(laborRate));
      assert.equal(body.estimate.partsCost, Number(partsCost));
      assert.equal(body.estimate.total, expected);
    }
  });
});


const invalidDetailedParts = [
  null, {}, 'not an array', false, [null], [false], [[]], [{}],
  ...['quantity', 'unitPrice'].flatMap(field => [
    undefined, null, '', ' ', true, false, [], [1], {}, -1, '0x10', 'NaN', 'Infinity', '1e309', 1e20
  ].map(value => [{ quantity: 1, unitPrice: 1, [field]: value }])),
  [{ quantity: 100000000, unitPrice: 100000000 }],
  [{ quantity: 1, unitPrice: 50000000000000 }, { quantity: 1, unitPrice: 50000000000000 }],
  Array.from({ length: MAX_PART_LINES + 1 }, () => ({ quantity: 1, unitPrice: 1 }))
];

test('detailed parts reject malformed list, lines, explicit numeric values and unsafe totals', () => {
  const verifiedCase = makeVerifiedCase();
  for (const parts of invalidDetailedParts) {
    assert.throws(() => buildVerifiedRepairResolution({
      verifiedCase, laborRate: 65, laborHours: 1, partsCost: 99, parts
    }), err => err.code === 'INVALID_ESTIMATE_PRICING', JSON.stringify(parts));
  }
});

test('detailed parts preserve zero, fractional quantities and decimal half-cent rounding', () => {
  const verifiedCase = makeVerifiedCase();
  const resolution = buildVerifiedRepairResolution({
    verifiedCase, laborRate: 0, laborHours: 1, partsCost: 99,
    parts: [
      { description: 'No charge', quantity: '2', unitPrice: 0 },
      { description: 'Zero quantity', quantity: 0, unitPrice: '5.25' },
      { description: 'Fractional fluid', quantity: '1.5', unitPrice: '1.005' },
      { description: 'Half cent line', quantity: 0.5, unitPrice: 0.01 }
    ]
  });
  assert.deepEqual(resolution.parts.map(p => [p.quantity, p.unitPrice, p.total]), [
    [2, 0, 0], [0, 5.25, 0], [1.5, 1.01, 1.52], [0.5, 0.01, 0.01]
  ]);
  assert.equal(resolution.partsTotal, 1.53);
  assert.ok(resolution.parts.every(p => p.operationId === resolution.operations[0].operationId));
  assert.doesNotThrow(() => assertRepairResolutionIntegrity(resolution, verifiedCase));
});

test('empty or omitted detailed parts retain aggregate fallback', () => {
  const verifiedCase = makeVerifiedCase();
  for (const parts of [undefined, []]) {
    const resolution = buildVerifiedRepairResolution({ verifiedCase, laborRate: 0, laborHours: 1, partsCost: 12.34, parts });
    assert.equal(resolution.partsTotal, 12.34);
    assert.equal(resolution.parts.length, 1);
  }
});

test('invalid detailed parts return 400 before provider or persistence; operation mismatch still 409', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    for (const [parts, expected] of [
      ...invalidDetailedParts.map(parts => [parts, 400]),
      [[{ quantity: 1, unitPrice: 1, operationId: 'VERIFY_OP_UNVERIFIED' }], 409]
    ]) {
      lastAiPrompt = '';
      const writes = estimateWrites;
      const response = await fetch(`${base}/estimate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ verifiedCase, laborHours: 1, partsCost: 99, parts })
      });
      const body = await response.json();
      assert.equal(response.status, expected, JSON.stringify(parts));
      assert.equal(body.code, expected === 400 ? 'INVALID_ESTIMATE_PRICING' : 'VERIFIED_CASE_REQUIRED_OR_INVALID');
      assert.equal(body.estimate, undefined);
      assert.equal(lastAiPrompt, '', 'invalid parts must not consume provider quota');
      assert.equal(estimateWrites, writes, 'invalid parts must not persist an estimate');
    }
  });
});

test('valid detailed estimate uses line sum rather than aggregate and persists rounded result', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    const writes = estimateWrites;
    const response = await fetch(`${base}/estimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        verifiedCase, laborHours: 1, laborRate: 0, partsCost: 99,
        parts: [{ quantity: '1.5', unitPrice: '1.005' }, { quantity: 0.5, unitPrice: 0.01 }]
      })
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.estimate.partsCost, 1.53);
    assert.equal(body.estimate.total, 1.53);
    assert.equal(body.estimate.repairResolution.partsTotal, 1.53);
    assert.equal(estimateWrites, writes + 1);
  });
});


test('valid mechanic hours retain explicit authority and documented quarter-hour rounding', () => {
  const verifiedCase = makeVerifiedCase();
  for (const [laborHours, expected] of [[0, 0], ['0', 0], [' 1.125 ', 1.25], [1.124, 1], ['2.5e0', 2.5], [40, 40]]) {
    const resolution = buildVerifiedRepairResolution({ verifiedCase, laborRate: 65, laborHours, modelEstimatedHours: null });
    assert.equal(resolution.labor.hours, expected);
    assert.equal(resolution.labor.hoursSource, 'MECHANIC_INPUT');
    assert.doesNotThrow(() => assertRepairResolutionIntegrity(resolution, verifiedCase));
  }
});

test('invalid explicit labor hours return 400 before provider dispatch or persistence', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    for (const laborHours of invalidMechanicHours) {
      lastAiPrompt = '';
      const writes = estimateWrites;
      const response = await fetch(`${base}/estimate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ verifiedCase, laborHours, laborRate: 80, partsCost: 10 })
      });
      const body = await response.json();
      assert.equal(response.status, 400, JSON.stringify(laborHours));
      assert.equal(body.code, 'INVALID_ESTIMATE_PRICING');
      assert.equal(body.estimate, undefined);
      assert.equal(lastAiPrompt, '', 'invalid hours must not consume provider quota');
      assert.equal(estimateWrites, writes, 'invalid hours must not persist an estimate');
    }
  });
});

test('estimate preserves omission, explicit zero, rounded hours and upper bound with matching provenance', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    for (const [laborHours, expected, source] of [
      [undefined, 4, 'MODEL_ADVISORY'], ['0', 0, 'MECHANIC_INPUT'], [' 1.125 ', 1.25, 'MECHANIC_INPUT'], [40, 40, 'MECHANIC_INPUT']
    ]) {
      const writes = estimateWrites;
      const response = await fetch(`${base}/estimate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ verifiedCase, laborHours, laborRate: 80, partsCost: 10 })
      });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.estimate.estimatedHours, expected);
      assert.equal(body.estimate.repairResolution.labor.hours, expected);
      assert.equal(body.estimate.repairResolution.labor.hoursSource, source);
      assert.equal(body.estimate.laborCost, expected * 80);
      assert.equal(body.estimate.total, expected * 80 + 10);
      assert.ok(lastAiPrompt.includes('Mechanic-entered labor hours: ' + (laborHours === undefined ? 'not supplied' : expected) + ' ('));
      assert.equal(estimateWrites, writes + 1);
    }
  });
});

test('malformed parsed model hours cannot silently set price; valid mechanic hours still win', async () => {
  const verifiedCase = makeVerifiedCase();
  try {
    await withServer(async base => {
      for (const invalid of [null, [], [2], '2', '0x10', false, -1, 41]) {
        advisoryHours = invalid;
        const writes = estimateWrites;
        const response = await fetch(`${base}/estimate`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ verifiedCase, laborRate: 80, partsCost: 10 })
        });
        const body = await response.json();
        assert.equal(response.status, 409, JSON.stringify(invalid));
        assert.equal(body.code, 'VERIFIED_CASE_REQUIRED_OR_INVALID');
        assert.equal(body.estimate, undefined);
        assert.equal(estimateWrites, writes);
        const explicit = await fetch(`${base}/estimate`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ verifiedCase, laborRate: 80, laborHours: 0, partsCost: 10 })
        });
        const valid = await explicit.json();
        assert.equal(explicit.status, 200);
        assert.equal(valid.estimate.repairResolution.labor.hoursSource, 'MECHANIC_INPUT');
        assert.equal(valid.estimate.total, 10);
        assert.equal(estimateWrites, writes + 1);
      }
    });
  } finally { advisoryHours = 4; }
});


test('new verified resolution rounds flat labor rate and aggregate parts half-up to cents', () => {
  const verifiedCase = makeVerifiedCase();
  const resolution = buildVerifiedRepairResolution({
    verifiedCase, laborRate: '1.005', laborHours: 1, partsCost: '1.015'
  });
  assert.equal(resolution.labor.hourlyRate, 1.01);
  assert.equal(resolution.parts[0].unitPrice, 1.02);
  assert.equal(resolution.partsTotal, 1.02);
  assert.doesNotThrow(() => assertRepairResolutionIntegrity(resolution, verifiedCase));
});

test('verified estimate rounds labor after rust multiplier and adds exact cent components', async () => {
  await withServer(async base => {
    for (const [rust, input, expected] of [
      [undefined, {laborHours: 0.25, laborRate: 4.02, partsCost: 0.01}, [4.02, 1.01, 0.01, 1.02]],
      [undefined, {laborHours: 1, laborRate: '1.005', partsCost: '1.015'}, [1.01, 1.01, 1.02, 2.03]],
      [1.005, {laborHours: 1, laborRate: 1, parts: [{quantity: 1, unitPrice: 0.01}], partsCost: 100}, [1, 1.01, 0.01, 1.02]],
      [1.25, {laborHours: 0, laborRate: 100, partsCost: 0}, [100, 0, 0, 0]]
    ]) {
      const writes = estimateWrites;
      const response = await fetch(`${base}/estimate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({verifiedCase: makeVerifiedCase(rust), ...input})
      });
      const body = await response.json();
      assert.equal(response.status, 200);
      const e = body.estimate;
      assert.deepEqual([e.repairResolution.labor.hourlyRate, e.laborCost, e.partsCost, e.total], expected);
      assert.equal(e.partsCost, e.repairResolution.partsTotal);
      assert.equal(estimateWrites, writes + 1);
    }
  });
});

test('known unsafe labor, combined totals and cent precision reject before provider or persistence', async () => {
  await withServer(async base => {
    for (const [rust, input] of [
      [undefined, {laborHours: 2, laborRate: 50000000000000, partsCost: 0}],
      [undefined, {laborHours: 1, laborRate: 50000000000000, partsCost: 50000000000000}],
      [undefined, {laborHours: 1, laborRate: 50000000000000.01, partsCost: 40000000000000}],
      [1e308, {laborHours: 1, laborRate: 100, partsCost: 0}],
      [1.25, {laborHours: 1, laborRate: 80000000000000, parts: [{quantity: 1, unitPrice: 0.01}]}]
    ]) {
      const writes = estimateWrites;
      lastAiPrompt = '';
      const response = await fetch(`${base}/estimate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({verifiedCase: makeVerifiedCase(rust), ...input})
      });
      const body = await response.json();
      assert.equal(response.status, 400, JSON.stringify(input));
      assert.equal(body.code, 'INVALID_ESTIMATE_PRICING');
      assert.equal(body.estimate, undefined);
      assert.equal(lastAiPrompt, '');
      assert.equal(estimateWrites, writes);
    }
  });
});

test('unsafe combined totals discovered after advisory hours fail without persistence', async () => {
  await withServer(async base => {
    lastAiPrompt = '';
    const writes = estimateWrites;
    const response = await fetch(`${base}/estimate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verifiedCase: makeVerifiedCase(), laborRate: 50000000000000, partsCost: 0 })
    });
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.code, 'INVALID_ESTIMATE_PRICING');
    assert.equal(body.estimate, undefined);
    assert.notEqual(lastAiPrompt, '', 'advisory hours are not known until provider returns');
    assert.equal(estimateWrites, writes);
  });
});
