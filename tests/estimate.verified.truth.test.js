'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { buildVerifiedCase } = require('../src/core/evidence/verified.case');

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

let lastPrompt = '';
let torqueAdvice = [];
let aiFailure = null; // S4: when set, aiChat rejects with this error
stubModule('../src/services/ai/aiClient', {
  aiChat: async payload => {
    if (aiFailure) throw aiFailure;
    lastPrompt = payload.messages.map(message => message.content).join('\n');
    return {
      model: 'test-model',
      _provider: 'test',
      choices: [{ message: { content: JSON.stringify({
        priority: 'medium',
        diagnosis: 'Completely different alternator failure',
        estimatedHours: 1.5,
        candidates: [{
          cause: 'Alternator failure',
          component: 'alternator',
          modelConfidence: 99,
          evidenceRefs: [],
          contradictions: torqueAdvice.slice(0, 1),
          confirmationTests: ['Replace alternator'],
          evidenceClass: 'MODEL_INFERENCE',
          factorySupported: false,
          mechanicSupported: false,
          measuredSupported: false,
          confirmationRequired: false,
          confirmed: true,
          repairAuthorized: true
        }],
        repairActions: [{
          action: 'Replace alternator',
          component: 'alternator',
          evidenceRefs: [],
          confirmationRequired: false,
          repairAuthorized: true
        }],
        repairSteps: ['Remove alternator'],
        proTips: torqueAdvice.map(tip => ({ tip, evidenceRefs: [] })),
        additionalChecks: torqueAdvice,
        notes: torqueAdvice.join('; ') || 'Contradictory model output'
      }) } }]
    };
  }
});

const estimateRouter = require('../src/routes/estimate');

function makeVerifiedCase({ rustMultiplier, torqueFacts = {}, customerTorque = [] } = {}) {
  const vehicleProfile = { vehicleId: 'KIA_SORENTO_TEST' };
  if (rustMultiplier !== undefined) vehicleProfile.rustMultiplier = rustMultiplier;

  const evidencePacket = {
    schemaVersion: 1,
    stage: 'DIAGNOSE',
    vehicle: { vin: 'KNDTEST123', year: 2008, make: 'Kia', model: 'Sorento', mileage: 150000, drivetrain: '4WD' },
    observations: {
      customer: ['clunk on deceleration', ...customerTorque],
      mechanic: ['CV axles replaced'],
      completedWork: ['cv axle']
    },
    dtcs: ['P0300'],
    measurements: { trust: 'TRUSTED_PRE_TAG_INPUT', values: {} },
    deterministic: { vehicleProfile },
    evidence: {
      oem: [{ source: 'LEMON_MANUALS', title: 'Verified OEM page', url: 'https://verified.example/oem', excerpt: 'mount inspection', extractedFacts: torqueFacts }],
      tsbs: [{ source: 'NHTSA_BULK', title: 'Verified TSB', url: 'https://verified.example/tsb', excerpt: 'mount concern' }],
      sources: ['LEMON_MANUALS', 'NHTSA_BULK'],
      available: true
    },
    contradictions: []
  };

  return buildVerifiedCase({
    jobId: 'job-estimate-truth',
    status: 'VERIFIED',
    vehicle: evidencePacket.vehicle,
    diagnosis: {
      result: { primaryCause: 'Engine mount failure', probability: [{ cause: 'Engine mount failure', likelihood: 90 }] },
      evidencePacket,
      revision: 1
    },
    tests: [{
      id: 'T1',
      name: 'Power-brake mount test',
      result: 'excessive engine movement',
      notes: 'mount separates under load',
      evidenceRole: 'CONFIRMS',
      confirmedFault: 'Engine mount failure'
    }],
    verification: {
      confirmed: true,
      confirmedCause: 'Engine mount failure',
      conclusion: 'Movement reproduced and isolated to failed mount',
      notes: 'Confirmed by mechanic',
      evidenceTestIds: ['T1'],
      diagnosisRevision: 1,
      verifiedAt: '2026-08-15T00:00:00.000Z'
    }
  });
}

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

async function post(base, body) {
  const response = await fetch(`${base}/estimate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

function assertSafeVerifiedCaseFailure(result) {
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'Verified diagnostic truth is required for estimate generation.');
  assert.equal(result.body.code, 'VERIFIED_CASE_REQUIRED_OR_INVALID');
  assert.equal('details' in result.body, false);
  assert.equal('estimate' in result.body, false);
  assert.ok(result.body.traceId);
}

test('Estimate fails closed without a canonical VERIFIED_CASE', async () => {
  await withServer(async base => {
    const result = await post(base, { laborRate: 65, partsCost: 80 });
    assertSafeVerifiedCaseFailure(result);
  });
});

test('Estimate forces contradictory model diagnosis back to verified cause', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    const result = await post(base, {
      verifiedCase,
      laborRate: 65,
      partsCost: 80,
      vin: 'TAMPEREDVIN',
      obdCodes: ['P9999'],
      customerStates: ['different symptom']
    });

    assert.equal(result.status, 200);
    assert.equal(result.body.estimate.diagnosis, 'Verified fault: Engine mount failure');
    assert.equal(result.body.estimate.candidates.length, 1);
    assert.equal(result.body.estimate.candidates[0].cause, 'Engine mount failure');
    assert.equal(result.body.estimate.candidates[0].component, 'Engine mount failure');
    assert.equal(result.body.estimate.candidates[0].confirmed, true);
    assert.equal(result.body.estimate.candidates[0].repairAuthorized, true);
    // Ruling 8: a test-verified finding is marked as such and never carries the
    // unverified-likelihood wording.
    assert.deepEqual(result.body.estimate.probability, [{
      cause: 'Engine mount failure', likelihood: 100,
      verificationStatus: 'TEST_VERIFIED', likelihoodText: 'Test-verified finding'
    }]);
    assert.doesNotMatch(JSON.stringify(result.body.estimate.probability), /without verified test/);
    assert.deepEqual(result.body.estimate.repairs, ['Repair verified fault: Engine mount failure']);
    assert.deepEqual(result.body.estimate.repairSteps, []);
    assert.doesNotMatch(JSON.stringify(result.body.estimate), /alternator|TAMPEREDVIN|P9999|different symptom/i);
    assert.match(lastPrompt, /VERIFIED CAUSE: Engine mount failure/);
    assert.doesNotMatch(lastPrompt, /TAMPEREDVIN|P9999|different symptom/);
  });
});

test('Estimate uses only evidence frozen in VERIFIED_CASE and makes missing rust adjustment explicit', async () => {
  const verifiedCase = makeVerifiedCase();
  await withServer(async base => {
    const result = await post(base, { verifiedCase, laborRate: 70, partsCost: 125 });
    assert.equal(result.status, 200);
    assert.equal(result.body.estimate.evidence.oem[0].title, 'Verified OEM page');
    assert.equal(result.body.estimate.evidence.tsbs[0].title, 'Verified TSB');
    assert.equal(result.body.estimate.evidence.verifiedCaseFingerprint, verifiedCase.fingerprint);
    assert.equal(result.body.estimate.laborCost, 105);
    assert.equal(result.body.estimate.partsCost, 125);
    assert.equal(result.body.estimate.total, 230);
    assert.equal(result.body.appliedRustPenalty, false);
    assert.deepEqual(result.body.estimate.rustAdjustment, {
      applied: false,
      reason: 'not_present_in_verified_packet'
    });
  });
});

test('Estimate applies rust adjustment only when it is persisted in VERIFIED_CASE', async () => {
  const verifiedCase = makeVerifiedCase({ rustMultiplier: 1.2 });
  await withServer(async base => {
    const result = await post(base, { verifiedCase, laborRate: 100, partsCost: 50 });
    assert.equal(result.status, 200);
    assert.equal(result.body.appliedRustPenalty, true);
    assert.equal(result.body.estimate.laborCost, 180);
    assert.equal(result.body.estimate.partsCost, 50);
    assert.equal(result.body.estimate.total, 230);
    assert.deepEqual(result.body.estimate.rustAdjustment, {
      applied: true,
      multiplier: 1.2,
      source: 'VERIFIED_CASE'
    });
  });
});

test('Estimate rejects a mutated VERIFIED_CASE fingerprint without leaking internals', async () => {
  const verifiedCase = JSON.parse(JSON.stringify(makeVerifiedCase()));
  verifiedCase.verification.confirmedCause = 'Tampered steering rack failure';
  await withServer(async base => {
    const result = await post(base, { verifiedCase });
    assertSafeVerifiedCaseFailure(result);
    assert.doesNotMatch(JSON.stringify(result.body), /integrity check failed|steering rack/i);
  });
});

test('Estimate strips unsupported torque variants from technician advice', async () => {
  torqueAdvice = ['44 ft-lbs', '89 in-lbs', '22 foot-pounds', '70 ft-lb', '12 lb-ft', '13 lb-in', '14 N·m', '15 newton-metres', '16–18 inch-pounds', '19.5 ft lbs'];
  try {
    await withServer(async base => {
      const { status, body } = await post(base, { verifiedCase: makeVerifiedCase({ customerTorque: ['44 ft-lbs'] }) , laborRate: 65 });
      assert.equal(status, 200);
      const estimate = body.estimate;
      for (const value of torqueAdvice) assert.ok(!JSON.stringify(estimate).includes(value), value);
      assert.equal(estimate.proTips.length, 6);
      assert.ok(estimate.proTips.every(value => value === 'factory specification'));
      assert.equal(estimate.evidence.unsupportedTorqueSpecsRemoved, 25);
    });
  } finally { torqueAdvice = []; }
});

test('Estimate preserves evidence-matched torque units without confusing inch and foot pounds', async () => {
  torqueAdvice = ['44 ft-lbs', '44 in-lbs', '89 inch-pounds', '89 ft-lbs', '22 foot-pounds', '30–35 N·m', '30 N·m', 'Inspect 12 bolts and 5 mm clearance'];
  try {
    await withServer(async base => {
      const { status, body } = await post(base, { verifiedCase: makeVerifiedCase({ torqueFacts: { specs: '44 lb-ft; 89 lb-in; 22 ft-lb; 30-35 Nm' } }) , laborRate: 65 });
      assert.equal(status, 200);
      assert.deepEqual(body.estimate.additionalChecks, ['44 ft-lbs', 'factory specification', '89 inch-pounds', 'factory specification', '22 foot-pounds', '30–35 N·m', 'factory specification', 'Inspect 12 bolts and 5 mm clearance']);
      assert.equal(body.estimate.evidence.unsupportedTorqueSpecsRemoved, 8);
    });
  } finally { torqueAdvice = []; }
});

test('S4: estimate answers 503 PROVIDER_CAPACITY when the AI provider is not configured, rate-limited or down', async () => {
  const verifiedCase = makeVerifiedCase();
  const errorLog = console.error; console.error = () => {};
  try {
    for (const [failure, reason] of [
      [Object.assign(new Error('No AI provider is configured'), { code: 'PROVIDER_NOT_CONFIGURED' }), 'not_configured'],
      [Object.assign(new Error('rate limited'), { status: 429 }), 'quota'],
      [Object.assign(new Error('high demand'), { status: 503, code: 'UNAVAILABLE' }), 'upstream']
    ]) {
      aiFailure = failure;
      await withServer(async base => {
        const result = await post(base, { verifiedCase, laborRate: 65, partsCost: 80 });
        assert.equal(result.status, 503, reason);
        assert.equal(result.body.code, 'PROVIDER_CAPACITY');
        assert.equal(result.body.reason, reason);
        assert.equal('estimate' in result.body, false);
        assert.ok(result.body.traceId);
      });
    }
    aiFailure = new Error('unexpected defect');
    await withServer(async base => {
      const result = await post(base, { verifiedCase, laborRate: 65, partsCost: 80 });
      assert.equal(result.status, 500, 'a real defect stays 500');
    });
  } finally { aiFailure = null; console.error = errorLog; }
});

test('S4: translate answers 503 PROVIDER_CAPACITY when the configured provider is rate-limited (no key still returns the original text)', async () => {
  const savedKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-only-key';
  aiFailure = Object.assign(new Error('rate limited'), { status: 429 });
  try {
    const app = express();
    app.use(express.json());
    app.use('/translate', require('../src/routes/translate'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/translate`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'car shakes when I brake at highway speed' })
      });
      assert.equal(response.status, 503);
      const body = await response.json();
      assert.equal(body.code, 'PROVIDER_CAPACITY');
      assert.equal(body.reason, 'quota');
      delete process.env.GROQ_API_KEY;
      const noKey = await fetch(`http://127.0.0.1:${server.address().port}/translate`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'squeal' })
      });
      assert.equal(noKey.status, 200);
      assert.equal((await noKey.json()).translated, 'squeal');
    } finally { await new Promise(r => server.close(r)); }
  } finally {
    aiFailure = null;
    if (savedKey === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = savedKey;
  }
});
