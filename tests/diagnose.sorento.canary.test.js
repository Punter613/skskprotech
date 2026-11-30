'use strict';

// Regression: the 2008 Kia Sorento runtime canaries (source-resilience and
// component-applicability) must never surface an unclassified generic 500.
// Real pipeline, risk table, failure patterns and guards; only network-bound
// services and the AI provider are stubbed.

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

const SOURCE_RESILIENCE_CANARY = {
  vehicle: { year: 2008, make: 'Kia', model: 'Sorento', engine: '2.7L V6', mileage: 150000 },
  mileage: 150000,
  customerStates: ['Continuous clunk thump on throttle release'],
  mechanicNotices: ['Runtime source-resilience canary; no repair authorization']
};

const COMPONENT_APPLICABILITY_CANARY = {
  vehicle: { year: 2008, make: 'Kia', model: 'Sorento', engine: '2.7L V6', mileage: 150000 },
  mileage: 150000,
  customerStates: ['Continuous klunk thump'],
  mechanicNotices: [],
  dtcEvidence: [
    { code: 'P0300', source: 'MANUAL_ENTRY', verified: false },
    { code: 'P0171', source: 'MANUAL_ENTRY', verified: false }
  ]
};

const CANARIES = [
  ['source-resilience with LEMON outage header', SOURCE_RESILIENCE_CANARY, { 'x-sksk-preview-source-outage': 'LEMON' }],
  ['source-resilience without header', SOURCE_RESILIENCE_CANARY, {}],
  ['component-applicability', COMPONENT_APPLICABILITY_CANARY, {}],
  ['component-applicability with LEMON outage header', COMPONENT_APPLICABILITY_CANARY, { 'x-sksk-preview-source-outage': 'LEMON' }]
];

const VALID = {
  urgency: 'soon',
  safetyRisk: false,
  primaryCause: 'Worn engine or transmission mount allowing driveline movement on throttle release',
  secondaryCauses: ['Worn front lower control arm bushing'],
  codeExplanations: {},
  probability: [{ cause: 'Engine/transmission mount', likelihood: 60 }, { cause: 'Control arm bushing', likelihood: 40 }],
  knownIssues: [],
  repairSteps: ['Observe engine movement during a brake-held drive/reverse shift'],
  proTips: ['Compare movement on throttle tip-in and release'],
  recommendedTests: ['Controlled power-brake mount movement check'],
  additionalChecks: ['Inspect exhaust hangers for contact'],
  estimatedRepairTime: '0.5 hour diagnostic inspection',
  notes: 'Confirm before repair.'
};

async function withRoute(capture, run) {
  const restores = [
    stubModule('../src/services/ai/aiClient', {
      aiChat: async () => {
        if (capture.error) throw capture.error();
        return { choices: [{ message: { content: capture.content } }], model: 'test-model' };
      }
    }),
    stubModule('../src/services/vehicle.warmup', {
      resolveVehicleProfile: async (vin, vehicle = {}) => vehicle,
      waitForVehicleWarmup: async () => ({ status: 'READY' })
    }),
    stubModule('../src/services/vehicle.evidence', {
      collectVehicleEvidence: async () => ({ available: false, oem: { references: [] }, tsbs: { references: [] }, sources: [], errors: [] }),
      selectRelevantTsbs: () => []
    }),
    stubModule('../src/core/knowledge/quick.ask.bounded', {
      BoundedQuickAskRetriever: class { async priorCases() { return []; } }
    })
  ];
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use('/api/diagnose', require('../src/routes/diagnose'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    await run(async (body, headers) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/diagnose`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    delete require.cache[routePath];
    restores.reverse().forEach(restore => restore());
  }
}

test('Sorento canaries succeed with a schema-valid provider diagnosis', { concurrency: false }, async () => {
  await withRoute({ content: JSON.stringify(VALID) }, async post => {
    for (const [name, body, headers] of CANARIES) {
      const { status, body: json } = await post(body, headers);
      assert.equal(status, 200, name);
      assert.equal(json.success, true, name);
      assert.match(json.result.primaryCause, /mount/i, name);
    }
  });
});

test('Sorento canaries tolerate object-shaped steps and object-shaped probability', { concurrency: false }, async () => {
  const shapes = {
    numericStepObjects: { ...VALID, repairSteps: [{ step: 1, action: 'Observe engine movement during a brake-held shift' }] },
    numericTestObjects: { ...VALID, recommendedTests: [{ step: 2, description: 'Controlled power-brake mount check' }] },
    probabilityObject: { ...VALID, probability: { 'Engine/transmission mount': 60 } }
  };
  for (const [shape, payload] of Object.entries(shapes)) {
    await withRoute({ content: JSON.stringify(payload) }, async post => {
      for (const [name, body, headers] of CANARIES) {
        const { status, body: json } = await post(body, headers);
        assert.equal(status, 200, `${shape} / ${name}: ${JSON.stringify(json)}`);
        assert.ok(Array.isArray(json.result.probability), `${shape} / ${name}`);
      }
    });
  }
});

test('Sorento canary fail-closed outcomes are classified, never a generic 500', { concurrency: false }, async () => {
  const cases = [
    ['no candidate', { content: JSON.stringify({ ...VALID, primaryCause: '', probability: [] }) }, 'DIAG_NO_VALID_CANDIDATE', /valid diagnostic candidate/],
    ['manual inspection placeholder', { content: JSON.stringify({ ...VALID, primaryCause: 'Manual inspection required', probability: [] }) }, 'DIAG_NO_VALID_CANDIDATE', /valid diagnostic candidate/],
    ['unparseable', { content: 'not json at all' }, 'DIAG_GENERATION_PARSE_FAILED', /unparseable diagnostic response/],
    ['groq json_validate_failed', { error: () => Object.assign(new Error('Groq JSON validation failed'), { status: 400, code: 'json_validate_failed' }) }, 'json_validate_failed', /unparseable diagnostic response/]
  ];
  for (const [label, capture, code, detail] of cases) {
    await withRoute(capture, async post => {
      for (const [name, body, headers] of CANARIES) {
        const { status, body: json } = await post(body, headers);
        assert.equal(status, 500, `${label} / ${name}`);
        assert.equal(json.success, false);
        assert.equal(json.code, code, `${label} / ${name}`);
        // Matches the component-applicability gate's accepted fail-closed reasons.
        assert.match(json.details, /valid diagnostic candidate|unparseable diagnostic response|empty response/);
        assert.match(json.details, detail);
        assert.equal(json.result, undefined);
        assert.doesNotMatch(JSON.stringify(json), /Groq|not json at all/);
      }
    });
  }
});

test('Unclassified provider errors stay redacted', { concurrency: false }, async () => {
  await withRoute({ error: () => new Error('org_PRIVATE secret provider failure') }, async post => {
    const { status, body } = await post(SOURCE_RESILIENCE_CANARY, {});
    assert.equal(status, 500);
    assert.equal(body.details, 'Diagnosis could not be completed. No diagnosis has been generated.');
    assert.equal(body.code, undefined);
    assert.doesNotMatch(JSON.stringify(body), /org_PRIVATE/);
  });
});
