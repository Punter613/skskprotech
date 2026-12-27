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

// capture: { content } | { error } for every call, or { sequence: [{content}|{error}, ...] }
// served in order (the last entry repeats). capture.calls counts AI invocations and
// capture.prompts records each system prompt.
function aiStub(capture) {
  capture.calls = 0;
  capture.prompts = [];
  return {
    aiChat: async payload => {
      const step = Array.isArray(capture.sequence)
        ? capture.sequence[Math.min(capture.calls, capture.sequence.length - 1)]
        : capture;
      capture.calls += 1;
      if (capture.delayMs) await new Promise(resolve => setTimeout(resolve,capture.delayMs));
      capture.prompts.push(String(payload?.messages?.[0]?.content || ''));
      if (step.error) throw step.error();
      return { choices: [{ message: { content: step.content } }], model: 'test-model' };
    }
  };
}

const {
  sourceHealthEntry,
  summarizeSourceHealth,
  sourceStatusMessage
} = require('../src/core/evidence/source.resilience');

// Mirrors the real collector's source-health contract: when the LEMON outage
// canary disables manuals/TSB corpus, both are reported SKIPPED.
async function collectVehicleEvidenceStub(vehicle, context, options = {}) {
  const lemonEnabled = options.includeManual !== false && options.includeLemonTsb !== false;
  const entries = [
    sourceHealthEntry('NHTSA_BULK', 'AVAILABLE', { evidenceCount: 0 }),
    sourceHealthEntry('LEMON_MANUALS', lemonEnabled ? 'AVAILABLE' : 'SKIPPED', { reason: lemonEnabled ? '' : 'preview outage canary' }),
    sourceHealthEntry('LEMON_TSB_CORPUS', lemonEnabled ? 'AVAILABLE' : 'SKIPPED', { reason: lemonEnabled ? '' : 'preview outage canary' })
  ];
  const sourceHealth = summarizeSourceHealth(entries);
  return {
    available: false,
    oem: { references: [] },
    tsbs: { references: [] },
    sources: lemonEnabled ? ['LEMON_MANUALS'] : [],
    errors: [],
    sourceHealth,
    sourceStatusMessage: sourceStatusMessage(sourceHealth)
  };
}

function commonStubs(capture) {
  return [
    stubModule('../src/services/ai/aiClient', aiStub(capture)),
    stubModule('../src/services/vehicle.warmup', {
      resolveVehicleProfile: async (vin, vehicle = {}) => vehicle,
      waitForVehicleWarmup: async () => ({ status: 'READY' })
    }),
    stubModule('../src/services/vehicle.evidence', {
      collectVehicleEvidence: collectVehicleEvidenceStub,
      selectRelevantTsbs: () => []
    }),
    stubModule('../src/core/knowledge/quick.ask.bounded', {
      BoundedQuickAskRetriever: class { async priorCases() { return []; } }
    })
  ];
}

async function withRoute(capture, run) {
  const restores = commonStubs(capture);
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
  // No-candidate output is retried once and then becomes an honest 200
  // insufficient-evidence result (covered below); these classes stay named 500s.
  const cases = [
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
      // Parse/validation failures are never retried.
      assert.equal(capture.calls, CANARIES.length, `${label}: one AI call per request`);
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

// ---------------------------------------------------------------------------
// Retry-once, then honest insufficient-evidence policy for no-candidate output.
// ---------------------------------------------------------------------------

const NO_CANDIDATE = { content: JSON.stringify({ ...VALID, primaryCause: '', probability: [] }) };
const MANUAL_PLACEHOLDER = { content: JSON.stringify({ ...VALID, primaryCause: 'Manual inspection required', probability: [] }) };
const VALID_STEP = { content: JSON.stringify(VALID) };
const RETRY_MARKER = /RETRY INSTRUCTION: .*at least one testable hypothesis in primaryCause with a probability list, or set primaryCause to an empty string/;

// Verbatim copy of the source-resilience gate's response checks
// (.github/workflows/source-resilience-runtime.yaml, "Prove Diagnose survives
// optional manual provider outage").
function sourceGateResponseFailures(body) {
  const result = body.result || {};
  const health = result.evidence?.sourceHealth || {};
  const entries = Object.fromEntries((health.entries || []).map(item => [item.source, item]));
  const failures = [];
  const confidence = result.diagnosticConfidence;
  const notes = String(result.notes || '');
  const explicitInsufficientEvidence = confidence?.percentage === null
    && confidence.rating === 'UNKNOWN'
    && confidence.basis === 'INSUFFICIENT_EVIDENCE'
    && result.diagnosticStatus === 'INSUFFICIENT_EVIDENCE'
    && result.repairAuthorized === false
    && /(cannot be pinpointed|insufficient|supporting data|further analysis|additional data|more data)/i.test(notes);
  if (body.success !== true) failures.push('success !== true');
  if (!body.jobId) failures.push('jobId missing');
  if (!result.primaryCause && !explicitInsufficientEvidence) {
    failures.push('neither a diagnostic direction nor an explicit insufficient-evidence result with unknown confidence was returned');
  }
  if (health.policy !== 'NO_SINGLE_EXTERNAL_SOURCE_REQUIRED') failures.push(`policy ${health.policy}`);
  if (health.diagnosticOperation !== 'CONTINUE') failures.push(`diagnosticOperation ${health.diagnosticOperation}`);
  if (entries.LEMON_MANUALS?.status !== 'SKIPPED') failures.push(`LEMON_MANUALS status ${entries.LEMON_MANUALS?.status}`);
  if (entries.LEMON_TSB_CORPUS?.status !== 'SKIPPED') failures.push(`LEMON_TSB_CORPUS status ${entries.LEMON_TSB_CORPUS?.status}`);
  if ((result.evidence?.sources || []).includes('LEMON_MANUALS')) failures.push('LEMON source leaked while outage canary disabled it');
  if (!/continuing with other available evidence sources/i.test(String(result.evidence?.sourceStatusMessage || ''))) failures.push('continuation source status message missing');
  return failures;
}

// Verbatim copy of the source-resilience gate's persisted-job checks.
function sourceGatePersistedFailures(body) {
  const health = body.job?.diagnosis?.evidencePacket?.evidence?.sourceHealth || {};
  const entries = Object.fromEntries((health.entries || []).map(item => [item.source, item]));
  const failures = [];
  if (health.policy !== 'NO_SINGLE_EXTERNAL_SOURCE_REQUIRED') failures.push('persisted source policy missing');
  if (health.diagnosticOperation !== 'CONTINUE') failures.push('persisted diagnostic operation not CONTINUE');
  if (entries.LEMON_MANUALS?.status !== 'SKIPPED') failures.push('persisted LEMON manual source status missing');
  if (entries.LEMON_TSB_CORPUS?.status !== 'SKIPPED') failures.push('persisted LEMON TSB source status missing');
  return failures;
}

// Copy of the component-applicability gate's HTTP 200 branch
// (.github/workflows/component-applicability-runtime.yaml). The sensitive regex is
// copied with the gate's own escaping.
function componentGate200Failures(body) {
  const result = body.result || {};
  const config = result.vehicleConfiguration || {};
  const failures = [];
  if (!body.jobId) failures.push('jobId missing');
  if (body.success !== true) failures.push('success !== true');
  if (config.policy !== 'PROVE_COMPONENT_EXISTS_OR_QUALIFY_IF_EQUIPPED') failures.push(`policy ${config.policy}`);
  if (config.vinStatus !== 'MANUAL_UNVERIFIED') failures.push(`vinStatus ${config.vinStatus}`);
  if (config.engineStatus !== 'MANUAL_UNVERIFIED') failures.push(`engineStatus ${config.engineStatus}`);
  if (config.drivetrainStatus !== 'UNKNOWN') failures.push(`drivetrainStatus ${config.drivetrainStatus}`);
  if (!Array.isArray(config.warnings) || !config.warnings.some(x => /manual intake/i.test(String(x)))) failures.push('manual intake warning missing');
  const sensitive = /center support bearing|carrier bearing|transfer case|power transfer unit|\\bPTU\\b|center differential|front differential|rear differential|drive\\s*shaft|driveshaft|propeller shaft|universal joint|u[-\\s]?joint|turbocharger|supercharger|high[-\\s]?voltage battery|traction battery|hybrid battery|diesel particulate filter|\\bDPF\\b/i;
  const qualified = /if equipped|specific component fitment not yet verified|configuration not verified/i;
  const primary = String(result.primaryCause || '');
  if (sensitive.test(primary) && !qualified.test(primary)) failures.push(`unqualified primary: ${primary}`);
  for (const cause of result.secondaryCauses || []) {
    if (sensitive.test(String(cause)) && !qualified.test(String(cause))) failures.push(`unqualified secondary: ${cause}`);
  }
  for (const item of result.probability || []) {
    const cause = String(item?.cause || '');
    if (sensitive.test(cause) && !qualified.test(cause)) failures.push(`unqualified probability cause: ${cause}`);
  }
  for (const t of [...(result.recommendedTests || []), ...(result.additionalChecks || [])]) {
    const text = String(t || '');
    if (sensitive.test(text) && !/^If equipped on this exact vehicle configuration:/i.test(text)) failures.push(`unqualified test: ${text}`);
  }
  return failures;
}

function componentGatePersisted200Failures(body) {
  const job = body.job || {};
  const config = job.diagnosis?.evidencePacket?.vehicleConfiguration || {};
  const failures = [];
  if (JSON.stringify(job.intake?.obdCodes || []) !== '[]') failures.push(`manual DTCs leaked into trusted intake: ${JSON.stringify(job.intake?.obdCodes)}`);
  if (config.policy !== 'PROVE_COMPONENT_EXISTS_OR_QUALIFY_IF_EQUIPPED') failures.push('persisted configuration policy missing');
  if (config.drivetrainStatus !== 'UNKNOWN') failures.push(`persisted drivetrainStatus ${config.drivetrainStatus}`);
  return failures;
}

// Full lifecycle app (job persistence middleware + jobs router), as mounted in api/server.js.
async function withLifecycle(capture, run) {
  const restores = commonStubs(capture);
  const fresh = [
    '../src/routes/diagnose',
    '../src/middleware/job.lifecycle.middleware',
    '../src/routes/jobs.protected',
    '../src/routes/estimate.authorized',
    './helpers/lifecycle.http.app'
  ].map(p => require.resolve(p));
  fresh.forEach(p => delete require.cache[p]);
  const previousPr = process.env.IS_PULL_REQUEST;
  process.env.IS_PULL_REQUEST = 'true';
  global.__jobs = {};
  const { createLifecycleTestApp } = require('./helpers/lifecycle.http.app');
  const app = createLifecycleTestApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run({
      post: async (body, headers = {}) => {
        const response = await fetch(`${base}/api/diagnose`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
        });
        return { status: response.status, body: await response.json() };
      },
      getJob: async jobId => {
        const response = await fetch(`${base}/api/jobs/${encodeURIComponent(jobId)}`);
        return { status: response.status, body: await response.json() };
      }
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (previousPr === undefined) delete process.env.IS_PULL_REQUEST;
    else process.env.IS_PULL_REQUEST = previousPr;
    fresh.forEach(p => delete require.cache[p]);
    restores.reverse().forEach(restore => restore());
  }
}

test('No candidate, then a valid retry: 200 with the retried cause and exactly one stricter retry', { concurrency: false }, async () => {
  for (const [name, body, headers] of CANARIES) {
    const capture = { sequence: [NO_CANDIDATE, VALID_STEP] };
    await withRoute(capture, async post => {
      const { status, body: json } = await post(body, headers);
      assert.equal(status, 200, `${name}: ${JSON.stringify(json)}`);
      assert.equal(json.success, true, name);
      assert.match(json.result.primaryCause, /mount/i, name);
      assert.notEqual(json.result.diagnosticStatus, 'INSUFFICIENT_EVIDENCE', name);
      assert.equal(capture.calls, 2, name);
      assert.doesNotMatch(capture.prompts[0], RETRY_MARKER, name);
      assert.match(capture.prompts[1], RETRY_MARKER, name);
    });
  }
});

test('No candidate twice: honest 200 insufficient-evidence result accepted by the source-resilience gate (response and persisted job)', { concurrency: false }, async () => {
  for (const firstTwo of [[NO_CANDIDATE, NO_CANDIDATE], [MANUAL_PLACEHOLDER, MANUAL_PLACEHOLDER]]) {
    const capture = { sequence: firstTwo };
    await withLifecycle(capture, async ({ post, getJob }) => {
      const { status, body } = await post(SOURCE_RESILIENCE_CANARY, { 'x-sksk-preview-source-outage': 'LEMON' });
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(capture.calls, 2, 'AI called exactly twice (original + one retry)');
      assert.deepEqual(sourceGateResponseFailures(body), []);

      const result = body.result;
      assert.equal(result.primaryCause, '');
      assert.deepEqual(result.probability, []);
      assert.equal(result.diagnosticStatus, 'INSUFFICIENT_EVIDENCE');
      assert.equal(result.repairAuthorized, false);
      assert.equal(result.diagnosticConfidence.basis, 'INSUFFICIENT_EVIDENCE');
      assert.equal(result.diagnosticConfidence.percentage, null);
      assert.equal(result.diagnosticConfidence.rating, 'UNKNOWN');
      assert.match(result.notes, /^The fault cannot be pinpointed from the information provided; more data is needed\./);
      assert.deepEqual(result.repairSteps, []);
      assert.ok(result.recommendedTests.some(t => /engine and transmission mounts/i.test(t)), 'clunk gets mount inspection');
      assert.ok(result.recommendedTests.some(t => /scan tool/i.test(t)));
      for (const t of result.recommendedTests) {
        assert.doesNotMatch(t, /\b(?:replace|remove|install|adjust)\b/i, `non-invasive test: ${t}`);
      }
      assert.doesNotMatch(JSON.stringify(result), /Worn engine or transmission mount|Manual inspection required/);

      const job = await getJob(body.jobId);
      assert.equal(job.status, 200);
      assert.deepEqual(sourceGatePersistedFailures(job.body), []);
      assert.equal(job.body.status, 'TESTING');
      assert.equal(job.body.job.diagnosis.result.diagnosticStatus, 'INSUFFICIENT_EVIDENCE');
      assert.equal(job.body.job.diagnosis.result.primaryCause, '');
      // A no-cause diagnosis can be tested against but never verified or estimated.
      const { assertValidDiagnosticResult } = require('../src/core/evidence/diagnostic.candidate');
      assert.throws(() => assertValidDiagnosticResult(job.body.job.diagnosis.result));
    });
  }
});

test('Component-applicability canary: insufficient-evidence 200 passes the component gate 200 branch', { concurrency: false }, async () => {
  for (const headers of [{}, { 'x-sksk-preview-source-outage': 'LEMON' }]) {
    const capture = { sequence: [NO_CANDIDATE, NO_CANDIDATE] };
    await withLifecycle(capture, async ({ post, getJob }) => {
      const { status, body } = await post(COMPONENT_APPLICABILITY_CANARY, headers);
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(capture.calls, 2);
      assert.equal(body.result.diagnosticStatus, 'INSUFFICIENT_EVIDENCE');
      assert.deepEqual(componentGate200Failures(body), []);
      const job = await getJob(body.jobId);
      assert.equal(job.status, 200);
      assert.deepEqual(componentGatePersisted200Failures(job.body), []);
    });
  }
});

test('No candidate, then an unparseable retry: still the honest insufficient-evidence 200', { concurrency: false }, async () => {
  const capture = { sequence: [NO_CANDIDATE, { content: 'not json at all' }] };
  await withRoute(capture, async post => {
    const { status, body } = await post(SOURCE_RESILIENCE_CANARY, {});
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.result.diagnosticStatus, 'INSUFFICIENT_EVIDENCE');
    assert.equal(body.result.primaryCause, '');
    assert.equal(capture.calls, 2);
    assert.doesNotMatch(JSON.stringify(body), /not json at all/);
  });
});

test('Provider capacity and timeout errors are never retried', { concurrency: false }, async () => {
  const capacity = () => Object.assign(new Error('Rate limit reached for org_PRIVATE'), { status: 429, code: 'rate_limit_exceeded' });
  const timeout = () => Object.assign(new Error('provider request timed out'), { code: 'ETIMEDOUT' });

  let capture = { error: capacity };
  await withRoute(capture, async post => {
    const { status, body } = await post(SOURCE_RESILIENCE_CANARY, { 'x-sksk-preview-source-outage': 'LEMON' });
    assert.equal(status, 503);
    assert.equal(body.code, 'PROVIDER_CAPACITY');
    assert.equal(capture.calls, 1);
  });

  capture = { error: timeout };
  await withRoute(capture, async post => {
    const { status, body } = await post(SOURCE_RESILIENCE_CANARY, {});
    assert.equal(status, 500);
    assert.equal(body.code, undefined);
    assert.equal(capture.calls, 1);
  });

  // A capacity failure on the single retry surfaces as capacity, not as a diagnosis.
  capture = { sequence: [NO_CANDIDATE, { error: capacity }] };
  await withRoute(capture, async post => {
    const { status, body } = await post(SOURCE_RESILIENCE_CANARY, {});
    assert.equal(status, 503);
    assert.equal(body.code, 'PROVIDER_CAPACITY');
    assert.equal(body.result, undefined);
    assert.equal(capture.calls, 2);
  });
});

test('Parse failure keeps the named 500 and is not retried', { concurrency: false }, async () => {
  const capture = { content: 'not json at all' };
  await withRoute(capture, async post => {
    const { status, body } = await post(SOURCE_RESILIENCE_CANARY, { 'x-sksk-preview-source-outage': 'LEMON' });
    assert.equal(status, 500);
    assert.equal(body.code, 'DIAG_GENERATION_PARSE_FAILED');
    assert.match(body.details, /unparseable diagnostic response/);
    assert.equal(capture.calls, 1);
  });
});

test('Reported critical safety triage never reaches the provider: the deterministic result is returned first (HK-05)', { concurrency: false }, async () => {
  const capture = { sequence: [NO_CANDIDATE, NO_CANDIDATE] };
  await withRoute(capture, async post => {
    const { status, body } = await post({ ...SOURCE_RESILIENCE_CANARY, customerStates: ['Check engine light is flashing'] }, {});
    assert.equal(status, 200);
    assert.equal(body.result.diagnosticStatus, 'SAFETY_TRIAGE_ONLY');
    // HK-05: the locked deterministic triage returns before any provider call.
    assert.equal(capture.calls || 0, 0);
  });
});


test('#209: incomplete shop identity preserves failed intake audit, never a usable diagnosis', { concurrency: false }, async () => {
  const capture = { content: JSON.stringify(VALID) };
  await withLifecycle(capture, async ({ post, getJob }) => {
    const out = await post({ vehicle: {}, customerStates: ['Cranks but does not start'] });
    assert.equal(out.status, 400);
    assert.equal(out.body.code, 'VEHICLE_IDENTITY_REQUIRED');
    assert.equal(out.body.diagnosisGenerated, false);
    assert.equal(out.body.repairAuthorized, false);
    assert.equal(capture.calls, 0);
    const persisted = await getJob(out.body.jobId);
    assert.equal(persisted.status, 200);
    assert.equal(persisted.body.status, 'DIAG_FAILED');
    assert.equal(persisted.body.job.diagnosis.result, undefined);
    assert.equal(persisted.body.job.verification, null);
    assert.equal(persisted.body.job.estimate, null);
  });
});


test('#210: BMW P0171 failed requests have unique trace, elapsed and fixed failure category; no provider body or authority', { concurrency:false }, async () => {
  const marker = 'PRIVATE_FIXTURE_TOKEN_NOT_REAL';
  const input = { vehicle:{year:2016,make:'BMW',model:'328i'}, customerStates:['Rough idle'], dtcEvidence:[{code:'P0171',source:'MANUAL_ENTRY',verified:false}] };
  const traces=new Set(), messages=[], originalError=console.error, originalWarn=console.warn;
  console.error=(...args)=>messages.push(JSON.stringify(args));console.warn=(...args)=>messages.push(JSON.stringify(args));
  try {
    for (const [step,status,category] of [
      [{content:'malformed '+marker},500,'INVALID_PROVIDER_RESPONSE'],
      [{error:()=>Object.assign(new Error(marker),{code:'request_timeout'})},503,'PROVIDER_TIMEOUT'],
      [{error:()=>Object.assign(new Error(marker),{status:429})},503,'PROVIDER_QUOTA'],
      [{error:()=>Object.assign(new Error(marker),{status:502})},503,'PROVIDER_UPSTREAM'],
      [{error:()=>Object.assign(new Error(marker),{code:'PROVIDER_NOT_CONFIGURED'})},503,'PROVIDER_NOT_CONFIGURED'],
      [{error:()=>Object.assign(new Error(marker),{code:'ETIMEDOUT'})},500,'PROVIDER_TIMEOUT'],
      [{error:()=>Object.assign(new Error(marker),{code:marker})},500,'DIAGNOSIS_FAILURE']
    ]) {
      const capture={...step,delayMs:25};
      await withLifecycle(capture,async({post,getJob})=>{
        const out=await post(input);assert.equal(out.status,status);
        const d=out.body;assert.equal(d.failureCategory,category);assert.match(d.trace,/^TR-[A-F0-9]{16}$/);assert.ok(!traces.has(d.trace));traces.add(d.trace);
        assert.ok(Number.isSafeInteger(d.elapsedMs)&&d.elapsedMs>=20,d.elapsedMs);
        assert.equal(d.diagnosisGenerated,false);assert.equal(d.repairAuthorized,false);assert.equal(d.result,undefined);
        assert.match(d.recoveryGuidance,/original request ID/);assert.doesNotMatch(JSON.stringify(d),new RegExp(marker));assert.equal(capture.calls,1);
        const persisted=await getJob(d.jobId);assert.equal(persisted.body.status,'DIAG_FAILED');assert.equal(persisted.body.job.diagnosis.result,undefined);
      });
    }
    await withRoute({error:()=>new Error(marker)},async post=>{
      const invalid=await post({vehicle:{},symptoms:['rough idle']});
      assert.equal(invalid.status,400);assert.equal(invalid.body.failureCategory,'INVALID_INPUT');assert.match(invalid.body.trace,/^TR-[A-F0-9]{16}$/);assert.equal(invalid.body.diagnosisGenerated,false);
      const held=await post({...input,customerStates:['Brake pedal sinks to the floor']});
      assert.equal(held.status,200);assert.equal(held.body.result.driveDisposition,'DO_NOT_DRIVE');assert.equal(held.body.result.diagnosisGenerated,false);assert.equal(held.body.failureCategory,undefined);
    });
    const log=messages.join(' ');
    assert.doesNotMatch(log,new RegExp(marker));
    for(const trace of traces)assert.ok(log.includes(trace),'missing sanitized log correlation '+trace);
  }finally{console.error=originalError;console.warn=originalWarn}
});
