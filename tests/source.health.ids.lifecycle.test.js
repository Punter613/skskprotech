'use strict';

// Regression for PR #263: the citation sanitizer must not rename internal
// source-health enum IDs. The source-resilience runtime gate
// (.github/workflows/source-resilience-runtime.yaml, "Prove Diagnose survives
// optional manual provider outage") looks up sourceHealth entries by
// LEMON_MANUALS / LEMON_TSB_CORPUS in both the /api/diagnose response and the
// persisted job record. User-facing citations must still carry no lemon-manuals
// URL and no "LEMON Manuals" branding.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test-key';
delete process.env.SKSK_LEMON_SOURCE_ENABLED;
delete process.env.LEMON_EVIDENCE_ENABLED;

const LEMON_HOST = /lemon-manuals/i;
const LEMON_BRAND = /lemon[\s_-]*manuals?/i;
const LEMON_URL = 'https://lemon-manuals.la/Kia/2008/Sorento%20V6-2.7L/Repair%20and%20Diagnosis/Technical%20Service%20Bulletins/SST070/';

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

stubModule('../src/services/ai/aiClient', {
  aiChat: async () => ({
    choices: [{ message: { content: JSON.stringify({
      urgency: 'soon',
      safetyRisk: false,
      primaryCause: 'Driveline mount movement on throttle release requires confirmation',
      secondaryCauses: [],
      codeExplanations: {},
      probability: [{ cause: 'Driveline mount movement', likelihood: 100 }],
      knownIssues: [],
      repairSteps: [],
      proTips: [],
      recommendedTests: ['Road test under controlled throttle release'],
      additionalChecks: [],
      estimatedRepairTime: 'N/A',
      notes: 'Per LEMON Manuals guidance confirm before repair.'
    }) } }],
    model: 'test-model',
    _provider: 'test'
  })
});

stubModule('../src/services/vehicle.warmup', {
  resolveVehicleProfile: async (vin, vehicle = {}) => vehicle,
  waitForVehicleWarmup: async () => ({ status: 'TEST_STUB' })
});

// Builds source health with the real resilience helpers and the real flag, the
// same way vehicle.evidence.js does when the LEMON lanes are off.
const {
  SOURCE_STATUS,
  isOptionalExternalSourceEnabled,
  sourceHealthEntry,
  summarizeSourceHealth,
  sourceStatusMessage
} = require('../src/core/evidence/source.resilience');

stubModule('../src/services/vehicle.evidence', {
  collectVehicleEvidence: async () => {
    assert.equal(isOptionalExternalSourceEnabled('LEMON_MANUALS'), false);
    assert.equal(isOptionalExternalSourceEnabled('LEMON_TSB_CORPUS'), false);
    const sourceHealth = summarizeSourceHealth([
      sourceHealthEntry('LEMON_MANUALS', SOURCE_STATUS.SKIPPED, { reason: 'optional source disabled' }),
      sourceHealthEntry('LEMON_TSB_CORPUS', SOURCE_STATUS.SKIPPED, { reason: 'optional source disabled' }),
      sourceHealthEntry('PUBLISHED_TSB_CORPUS', SOURCE_STATUS.AVAILABLE, { evidenceCount: 1 })
    ]);
    return {
      available: true,
      oem: { references: [] },
      tsbs: { references: [
        // A stored citation that still carries mirror URL + branding must be scrubbed.
        {
          title: 'Driveline clunk on decel (SST070) — 2008 Kia Sorento ~ LEMON Manuals',
          url: LEMON_URL, bulletinNumber: 'SST070', sourceAuthority: 'LEMON_MANUALS',
          relevanceScore: 40, bodyText: 'clunk throttle release'
        }
      ] },
      recalls: [],
      knownIssues: [],
      sources: ['PUBLISHED_TSB_CORPUS'],
      errors: [],
      sourceHealth,
      sourceStatusMessage: sourceStatusMessage(sourceHealth)
    };
  },
  selectRelevantTsbs: evidence => evidence.tsbs.references
});

const { createLifecycleTestApp } = require('./helpers/lifecycle.http.app');

async function withServer(run) {
  const app = createLifecycleTestApp();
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

// Mirror of the inline node check in source-resilience-runtime.yaml (Diagnose response).
function gateDiagnoseFailures(body) {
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

// Mirror of the persisted-job check in source-resilience-runtime.yaml.
function gatePersistedFailures(body) {
  const health = body.job?.diagnosis?.evidencePacket?.evidence?.sourceHealth || {};
  const entries = Object.fromEntries((health.entries || []).map(item => [item.source, item]));
  const failures = [];
  if (health.policy !== 'NO_SINGLE_EXTERNAL_SOURCE_REQUIRED') failures.push('persisted source policy missing');
  if (health.diagnosticOperation !== 'CONTINUE') failures.push('persisted diagnostic operation not CONTINUE');
  if (entries.LEMON_MANUALS?.status !== 'SKIPPED') failures.push('persisted LEMON manual source status missing');
  if (entries.LEMON_TSB_CORPUS?.status !== 'SKIPPED') failures.push('persisted LEMON TSB source status missing');
  return failures;
}

function withoutInternalSourceIds(text) {
  return String(text).replace(/"(?:LEMON_MANUALS|LEMON_TSB_CORPUS)"/g, '"<source-id>"');
}

test.beforeEach(() => { global.__jobs = {}; });

test('flag off: diagnose response and saved job keep LEMON source-health IDs as SKIPPED and pass the source-resilience gate checks', async () => {
  await withServer(async base => {
    const response = await fetch(`${base}/api/diagnose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sksk-preview-source-outage': 'LEMON' },
      body: JSON.stringify({
        vehicle: { year: 2008, make: 'Kia', model: 'Sorento', engine: '2.7L V6', mileage: 150000 },
        mileage: 150000,
        customerStates: ['Continuous clunk thump on throttle release'],
        mechanicNotices: ['Runtime source-resilience canary; no repair authorization']
      })
    });
    assert.equal(response.status, 200);
    const raw = await response.text();
    const body = JSON.parse(raw);

    const entries = body.result.evidence.sourceHealth.entries;
    const bySource = Object.fromEntries(entries.map(entry => [entry.source, entry]));
    assert.equal(bySource.LEMON_MANUALS?.status, 'SKIPPED');
    assert.equal(bySource.LEMON_TSB_CORPUS?.status, 'SKIPPED');
    assert.ok(!entries.some(entry => /^EXTERNAL_/.test(entry.source)), 'source-health IDs must not be neutralized');
    assert.deepEqual(gateDiagnoseFailures(body), []);

    // Citation / human-facing text is still scrubbed.
    assert.doesNotMatch(raw, LEMON_HOST);
    assert.doesNotMatch(withoutInternalSourceIds(raw), LEMON_BRAND);
    assert.doesNotMatch(JSON.stringify(body.result.knownIssues), LEMON_BRAND);
    assert.equal(body.result.knownIssues[0], 'TSB candidate: Driveline clunk on decel (SST070) — 2008 Kia Sorento');
    assert.equal(body.result.evidence.tsbs[0].url, '');
    assert.equal(body.result.evidence.tsbs[0].sourceAuthority, 'EXTERNAL_MANUAL_REFERENCE');
    assert.doesNotMatch(body.result.notes, LEMON_BRAND);
    assert.doesNotMatch(body.result.evidence.sourceStatusMessage, LEMON_BRAND);

    const jobResponse = await fetch(`${base}/api/jobs/${encodeURIComponent(body.jobId)}`);
    assert.equal(jobResponse.status, 200);
    const jobRaw = await jobResponse.text();
    const job = JSON.parse(jobRaw);
    const persisted = job.job.diagnosis.evidencePacket.evidence.sourceHealth.entries;
    const persistedBySource = Object.fromEntries(persisted.map(entry => [entry.source, entry]));
    assert.equal(persistedBySource.LEMON_MANUALS?.status, 'SKIPPED');
    assert.equal(persistedBySource.LEMON_TSB_CORPUS?.status, 'SKIPPED');
    assert.deepEqual(gatePersistedFailures(job), []);
    assert.doesNotMatch(jobRaw, LEMON_HOST);
  });
});
