'use strict';

// S4: with no AI provider configured, diagnosis is a bounded 503 that lets the
// client offer limited assistance, never a 500.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const KEYS = ['GROQ_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AI_PRIMARY_PROVIDER'];
function withEnv(values, fn) {
  const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, values);
  return Promise.resolve().then(fn).finally(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
}
function freshRouter() {
  for (const m of ['../src/services/ai/providerRouter', '../src/services/ai/providers/groq', '../src/services/ai/providers/gemini']) delete require.cache[require.resolve(m)];
  return require('../src/services/ai/providerRouter');
}
function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => { if (previous) require.cache[resolved] = previous; else delete require.cache[resolved]; };
}

test('S4: routeProvider with no provider key rejects with PROVIDER_NOT_CONFIGURED', { concurrency: false }, async () => {
  for (const primary of [undefined, 'groq', 'gemini']) {
    await withEnv(primary ? { AI_PRIMARY_PROVIDER: primary } : {}, async () => {
      const { routeProvider } = freshRouter();
      await assert.rejects(routeProvider({ messages: [{ role: 'user', content: 'x' }] }), { code: 'PROVIDER_NOT_CONFIGURED' }, String(primary));
    });
  }
  freshRouter();
});

test('S4: classifyProviderFailure maps PROVIDER_NOT_CONFIGURED to not_configured', () => {
  const { classifyProviderFailure } = require('../src/routes/diagnose');
  assert.equal(classifyProviderFailure(Object.assign(new Error('No AI provider is configured'), { code: 'PROVIDER_NOT_CONFIGURED' })), 'not_configured');
  assert.equal(classifyProviderFailure(new Error('GROQ_API_KEY is not configured.')), null, 'an uncoded error stays unclassified');
});

test('S4: /api/diagnose with no provider answers 503 PROVIDER_CAPACITY (not_configured), not 500', { concurrency: false }, async () => {
  const restores = [
    stubModule('../src/services/ai/aiClient', { aiChat: async () => { const e = new Error('No AI provider is configured'); e.code = 'PROVIDER_NOT_CONFIGURED'; throw e; } }),
    stubModule('../src/services/vehicle.warmup', { resolveVehicleProfile: async (vin, vehicle = {}) => vehicle, waitForVehicleWarmup: async () => ({ status: 'TEST_STUB' }) }),
    stubModule('../src/services/vehicle.evidence', { collectVehicleEvidence: async () => ({ available: false, oem: { references: [] }, tsbs: { references: [] }, recalls: [], knownIssues: [], sources: [], errors: [] }), selectRelevantTsbs: () => [] }),
    stubModule('../src/services/pipeline.engine', { runDiagnosticPipeline: () => ({ type: 'diagnostic_plan', steps: [], profile: null, vinBuildProfile: null, localSafetyTriggered: false, safetyNotes: '', matchedPatterns: [], assemblyData: null, confidence: { percentage: 30, rating: 'LOW' }, symptomTelemetry: { hasMismatchedSignals: false, categories: {}, overlappingClassesCount: 0 } }) }),
    stubModule('../src/knowledge/vehicle.risk.table', { getVehicleRiskProfile: () => null }),
    stubModule('../src/knowledge/failure.patterns', { findKnownPatterns: () => [] }),
    stubModule('../src/knowledge/procedure.data', { getLocalProcedure: () => null })
  ];
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  const error = console.error; console.error = () => {};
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
      assert.equal(res.status, 503);
      assert.equal(body.code, 'PROVIDER_CAPACITY');
      assert.equal(body.reason, 'not_configured');
      assert.match(body.details, /not available on this server/);
      assert.match(body.details, /No diagnosis has been generated/);
    } finally { await new Promise(r => server.close(r)); }
  } finally {
    console.error = error;
    restores.reverse().forEach(fn => fn());
    delete require.cache[routePath];
  }
});
