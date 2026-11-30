'use strict';

// Retiring LEMON manual citations:
//  1. SKSK_LEMON_SOURCE_ENABLED defaults OFF and, when off, no runtime path makes a
//     request to the mirror (fetch / worker / targeted runner are never invoked).
//  2. User-facing responses never carry lemon-manuals URLs or LEMON branding;
//     outbound citation URLs are limited to the NHTSA allowlist.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

delete process.env.SKSK_LEMON_SOURCE_ENABLED;
delete process.env.LEMON_EVIDENCE_ENABLED;

const {
  isLemonSourceEnabled,
  LEMON_SOURCE_FLAG
} = require('../src/core/evidence/lemon.source.flag');
const { isOptionalExternalSourceEnabled } = require('../src/core/evidence/source.resilience');
const {
  ALLOWED_CITATION_HOSTS,
  isAllowedCitationUrl,
  stripMirrorBranding,
  formatKnownIssue,
  formatKnownIssues,
  sanitizeCitation,
  sanitizeUserFacingPayload
} = require('../src/core/evidence/citation.sanitizer');

const LEMON_HOST = /lemon-manuals/i;
const LEMON_BRAND = /lemon[\s_-]*manuals?/i;
// Internal source-health / source-list enum IDs are telemetry, not citations,
// and are intentionally kept verbatim (gates and job records key on them).
// Remove exactly those JSON string tokens before checking for branding.
function withoutInternalSourceIds(text) {
  return String(text).replace(/"(?:LEMON_MANUALS|LEMON_TSB_CORPUS)"/g, '"<source-id>"');
}

const EXAMPLE_KNOWN_ISSUE_TITLE =
  'KIA Smart Battery Tester (B2Q) And Warranty Policy (SST070) — 2017 Kia Sorento ~ LEMON Manuals';
const EXAMPLE_LEMON_URL =
  'https://lemon-manuals.la/Kia/2017/Sorento%20AWD%20V6-3.3L/Repair%20and%20Diagnosis/Technical%20Service%20Bulletins/SST070/';

function withEnv(values, fn) {
  const prior = {};
  for (const [key, value] of Object.entries(values)) {
    prior[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

function spyFetch() {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, ...rest) => {
    calls.push(String(url));
    throw new Error(`unexpected network request in test: ${url}`);
  };
  return { calls, restore: () => { global.fetch = original; } };
}

const vehicle = { year: 2017, make: 'Kia', model: 'Sorento', engine: '3.3L', drivetrain: 'AWD' };

// ---------------------------------------------------------------------------
// Flag semantics
// ---------------------------------------------------------------------------

test('LEMON source flag defaults OFF and only an explicit true enables it', () => {
  assert.equal(LEMON_SOURCE_FLAG, 'SKSK_LEMON_SOURCE_ENABLED');
  withEnv({ SKSK_LEMON_SOURCE_ENABLED: undefined, LEMON_EVIDENCE_ENABLED: undefined }, () => {
    assert.equal(isLemonSourceEnabled(), false);
    assert.equal(isOptionalExternalSourceEnabled('LEMON_MANUALS'), false);
    assert.equal(isOptionalExternalSourceEnabled('LEMON_TSB_CORPUS'), false);
    assert.equal(isOptionalExternalSourceEnabled('NHTSA_BULK'), true);
  });
  for (const off of ['', 'false', '0', 'no', 'maybe']) {
    withEnv({ SKSK_LEMON_SOURCE_ENABLED: off }, () => assert.equal(isLemonSourceEnabled(), false, off));
  }
  withEnv({ SKSK_LEMON_SOURCE_ENABLED: 'true' }, () => assert.equal(isLemonSourceEnabled(), true));
  withEnv({ SKSK_LEMON_SOURCE_ENABLED: 'true', LEMON_EVIDENCE_ENABLED: 'false' }, () => {
    assert.equal(isLemonSourceEnabled(), false, 'legacy kill switch still forces the source off');
  });
});

// ---------------------------------------------------------------------------
// Flag off -> no LEMON request anywhere in the runtime path
// ---------------------------------------------------------------------------

test('flag off: scrapeLEMONManuals never calls the fetcher, worker, or manual cache', async () => {
  const dbPath = require.resolve('../src/db');
  const lemonPath = require.resolve('../src/services/lemon');
  const previousDb = require.cache[dbPath];
  const dbCalls = [];
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: {
      getCachedManual: async () => { dbCalls.push('getCachedManual'); return null; },
      getCachedManualVehicleEvidence: async () => { dbCalls.push('getCachedManualVehicleEvidence'); return []; },
      getCachedManualPathHint: async () => { dbCalls.push('getCachedManualPathHint'); return ''; },
      saveScrapedManual: async () => { dbCalls.push('saveScrapedManual'); },
      buildManualCacheKey: () => 'key',
      buildVehicleCacheKey: () => 'vkey',
      supabase: null
    }
  };
  delete require.cache[lemonPath];
  const fetchSpy = spyFetch();
  try {
    const { scrapeLEMONManuals } = require('../src/services/lemon');
    let runnerCalls = 0;
    const targetedRunner = async () => { runnerCalls += 1; return {}; };
    const result = await scrapeLEMONManuals(vehicle, { query: 'P0300 misfire', obdCodes: ['P0300'] }, { targetedRunner });
    assert.equal(runnerCalls, 0, 'targeted runner must not be called while the flag is off');
    assert.deepEqual(dbCalls, [], 'stored LEMON evidence must not be reused while the flag is off');
    assert.deepEqual(fetchSpy.calls, []);
    assert.deepEqual(result.items, []);
    assert.equal(result.disabled, true);
    assert.equal(result.error, undefined, 'disabled source is a graceful skip, not an error');

    // Same call with the flag on does reach the runner (proves the spy is wired).
    await withEnv({ SKSK_LEMON_SOURCE_ENABLED: 'true' }, async () => {
      await scrapeLEMONManuals(vehicle, { query: 'brake noise' }, {
        targetedRunner: async () => { runnerCalls += 1; return { pages: [] }; }
      });
    });
    assert.equal(runnerCalls, 1);
  } finally {
    fetchSpy.restore();
    delete require.cache[lemonPath];
    if (previousDb) require.cache[dbPath] = previousDb; else delete require.cache[dbPath];
  }
});

test('flag off: TSB harvester, path resolver, targeted scraper and worker make no request', async () => {
  const fetchSpy = spyFetch();
  try {
    const { harvestVehicleTsbs } = require('../src/services/tsb.harvester');
    const harvested = await harvestVehicleTsbs(vehicle, { symptoms: 'battery warning' }, { refresh: true });
    assert.deepEqual(harvested.bulletins, []);
    assert.equal(harvested.disabled, true);

    const { resolveRepairDiagnosisUrl } = require('../src/services/lemon.path.resolver');
    await assert.rejects(() => resolveRepairDiagnosisUrl(vehicle), err => err.code === 'LEMON_SOURCE_DISABLED');

    const { scrapeTargetedEvidence } = require('../scripts/scrape-lemon-targeted-evidence');
    await assert.rejects(() => scrapeTargetedEvidence(vehicle, { symptoms: 'misfire' }), err => err.code === 'LEMON_SOURCE_DISABLED');

    const { runTargetedEvidenceWorker } = require('../src/services/lemon.worker');
    await assert.rejects(() => runTargetedEvidenceWorker(vehicle, {}, 'diagnosis', {}), err => err.code === 'LEMON_SOURCE_DISABLED');

    assert.deepEqual(fetchSpy.calls, [], 'no request may be made to the manual mirror');
  } finally {
    fetchSpy.restore();
  }
});

test('flag off: vehicle evidence collection skips LEMON lanes and degrades gracefully', async () => {
  const fetchSpy = spyFetch();
  try {
    const { collectVehicleEvidence } = require('../src/services/vehicle.evidence');
    const result = await collectVehicleEvidence(vehicle, { symptoms: 'battery drain' }, {
      includeNhtsa: false,
      includeNhtsaCorpus: false
    });
    assert.deepEqual(result.oem.references, []);
    assert.deepEqual(result.tsbs.references, []);
    assert.ok(!result.sources.includes('LEMON_MANUALS'));
    const lemonEntries = result.sourceHealth.entries.filter(entry => /LEMON/.test(entry.source));
    assert.ok(lemonEntries.length >= 1);
    assert.ok(lemonEntries.every(entry => entry.status === 'SKIPPED'));
    assert.equal(fetchSpy.calls.filter(url => LEMON_HOST.test(url)).length, 0);
  } finally {
    fetchSpy.restore();
  }
});

test('flag off: Quick Ask never invokes the default LEMON manual provider', async () => {
  const { BoundedQuickAskRetriever } = require('../src/core/knowledge/quick.ask.bounded');
  let providerCalls = 0;
  const retriever = new BoundedQuickAskRetriever(null, async () => { providerCalls += 1; return { items: [] }; }, {
    confirmedRepairsMs: 50, tsbsMs: 50, manualMs: 50
  });
  const out = await retriever.ask({ vehicle, query: 'battery warning light', limit: 3 });
  assert.equal(out.status, 'SUCCESS');
  assert.equal(providerCalls, 0);
  assert.deepEqual(out.repairDiagnosisEvidence, []);
});

// ---------------------------------------------------------------------------
// Citation sanitizer
// ---------------------------------------------------------------------------

test('citation allowlist is NHTSA-only', () => {
  assert.deepEqual([...ALLOWED_CITATION_HOSTS].sort(), ['api.nhtsa.gov', 'static.nhtsa.gov', 'www.nhtsa.gov']);
  assert.equal(isAllowedCitationUrl('https://static.nhtsa.gov/odi/tsbs/2019/MC-10158532-9999.pdf'), true);
  assert.equal(isAllowedCitationUrl('https://www.nhtsa.gov/recalls'), true);
  assert.equal(isAllowedCitationUrl('https://api.nhtsa.gov/recalls/recallsByVehicle?make=kia'), true);
  assert.equal(isAllowedCitationUrl(EXAMPLE_LEMON_URL), false);
  assert.equal(isAllowedCitationUrl('https://charm.li/Kia/2008/'), false);
  assert.equal(isAllowedCitationUrl('https://static.nhtsa.gov.evil.example/x.pdf'), false);
  assert.equal(isAllowedCitationUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedCitationUrl(''), false);
});

test('sanitizer strips lemon URLs and LEMON branding, keeps NHTSA URLs', () => {
  const legacyLine = `TSB candidate: ${EXAMPLE_KNOWN_ISSUE_TITLE} — ${EXAMPLE_LEMON_URL}`;
  const scrubbed = stripMirrorBranding(legacyLine);
  assert.doesNotMatch(scrubbed, LEMON_HOST);
  assert.doesNotMatch(scrubbed, LEMON_BRAND);
  assert.match(scrubbed, /KIA Smart Battery Tester \(B2Q\) And Warranty Policy \(SST070\)/);
  assert.doesNotMatch(scrubbed, /[—~]\s*$/);

  const nhtsa = 'See https://static.nhtsa.gov/odi/tsbs/2017/MC-10123456-0001.pdf for details';
  assert.equal(stripMirrorBranding(nhtsa), nhtsa);

  const ref = sanitizeCitation({
    title: EXAMPLE_KNOWN_ISSUE_TITLE,
    url: EXAMPLE_LEMON_URL,
    sourceAuthority: 'LEMON_MANUALS',
    snippet: 'Service Manual ~ LEMON Manuals: Even more car manuals Home >> Kia',
    meta: { alternateSourceUrls: `${EXAMPLE_LEMON_URL} | https://lemon-manuals.gy/x`, headings: 'LEMON Manuals | Kia' }
  });
  assert.equal(ref.url, '');
  assert.equal(ref.sourceAuthority, 'EXTERNAL_MANUAL_REFERENCE');
  assert.equal(ref.meta.alternateSourceUrls, undefined);
  assert.doesNotMatch(JSON.stringify(ref), LEMON_HOST);
  assert.doesNotMatch(JSON.stringify(ref), LEMON_BRAND);

  const kept = sanitizeCitation({ title: 'NHTSA bulletin', url: 'https://static.nhtsa.gov/odi/tsbs/2017/MC-1.pdf', source: 'NHTSA_BULK' });
  assert.equal(kept.url, 'https://static.nhtsa.gov/odi/tsbs/2017/MC-1.pdf');
  assert.equal(kept.source, 'NHTSA_BULK');

  const otherHost = sanitizeCitation({ title: 'x', url: 'https://charm.li/Kia/2008/' });
  assert.equal(otherHost.url, '', 'non-allowlisted citation hosts are dropped');
});

test('knownIssues: TSB with no allowed URL is title + bulletin number only; NHTSA URL kept', () => {
  const lemonLine = formatKnownIssue({ title: EXAMPLE_KNOWN_ISSUE_TITLE, url: EXAMPLE_LEMON_URL, bulletinNumber: 'SST070' });
  assert.doesNotMatch(lemonLine, LEMON_HOST);
  assert.doesNotMatch(lemonLine, LEMON_BRAND);
  assert.doesNotMatch(lemonLine, /https?:/);
  assert.match(lemonLine, /^TSB candidate: KIA Smart Battery Tester/);

  assert.equal(
    formatKnownIssue({ title: 'Battery drain', bulletinNumber: 'ELE-123', url: 'https://example.com/x' }),
    'TSB candidate: Battery drain (Bulletin ELE-123)'
  );
  assert.equal(
    formatKnownIssue({ title: 'Battery drain', bulletinNumber: 'ELE-123', url: 'https://static.nhtsa.gov/odi/tsbs/2017/MC-1.pdf' }),
    'TSB candidate: Battery drain (Bulletin ELE-123) — https://static.nhtsa.gov/odi/tsbs/2017/MC-1.pdf'
  );
  assert.equal(formatKnownIssue({ title: 'ELE-123: Electrical', bulletinNumber: 'ELE-123' }), 'TSB candidate: ELE-123: Electrical');
  assert.equal(formatKnownIssues([{}, {}, {}, {}]).length, 3);
});

test('deep payload sanitizer scrubs nested strings, source ids, and URL fields', () => {
  const payload = sanitizeUserFacingPayload({
    success: true,
    result: {
      notes: `Per the factory page ${EXAMPLE_LEMON_URL} (LEMON Manuals) check the battery.`,
      evidence: {
        oem: [{ title: 'Battery test ~ LEMON Manuals', url: EXAMPLE_LEMON_URL, source: 'LEMON_MANUALS' }],
        tsbs: [{ title: 'NHTSA one', url: 'https://www.nhtsa.gov/vehicle/2017/KIA/SORENTO', sourceAuthority: 'NHTSA_BULK' }],
        sources: ['LEMON_MANUALS', 'NHTSA_BULK'],
        sourceStatusMessage: 'Optional evidence source unavailable or disabled: LEMON_MANUALS, LEMON_TSB_CORPUS.'
      }
    },
    traceLog: { logs: [`fetched ${EXAMPLE_LEMON_URL}`, 'lemon-manuals.la/Kia/2017/'] }
  });
  const text = JSON.stringify(payload);
  assert.doesNotMatch(text, LEMON_HOST);
  assert.doesNotMatch(withoutInternalSourceIds(text), LEMON_BRAND);
  assert.equal(payload.result.evidence.oem[0].url, '');
  assert.equal(payload.result.evidence.tsbs[0].url, 'https://www.nhtsa.gov/vehicle/2017/KIA/SORENTO');
  // evidence.sources is a machine enum list: IDs are preserved.
  assert.deepEqual(payload.result.evidence.sources, ['LEMON_MANUALS', 'NHTSA_BULK']);
  // Citation-level source fields are still neutralized.
  assert.equal(payload.result.evidence.oem[0].source, 'EXTERNAL_MANUAL_REFERENCE');
  assert.match(payload.result.notes, /check the battery/);
});

test('deep payload sanitizer keeps internal source-health IDs but scrubs URLs and branding there', () => {
  const payload = sanitizeUserFacingPayload({
    result: {
      evidence: {
        sourceHealth: {
          policy: 'NO_SINGLE_EXTERNAL_SOURCE_REQUIRED',
          entries: [
            { source: 'LEMON_MANUALS', status: 'SKIPPED', sourceClass: 'OPTIONAL_EXTERNAL_REFERENCE', reason: 'LEMON Manuals disabled', url: EXAMPLE_LEMON_URL },
            { source: 'LEMON_TSB_CORPUS', status: 'SKIPPED', sourceClass: 'OPTIONAL_EXTERNAL_REFERENCE' },
            { source: 'NHTSA_BULK', status: 'AVAILABLE', url: 'https://static.nhtsa.gov/odi/tsbs/2017/MC-1.pdf' }
          ]
        },
        evidenceSources: ['LEMON_TSB_CORPUS', EXAMPLE_LEMON_URL],
        scanTelemetry: { source: 'vehicle_tsb_corpus', rowsScanned: 3 },
        sourceRules: { source: 'LEMON_MANUALS', note: 'see lemon-manuals.la/Kia' }
      }
    }
  });
  const ev = payload.result.evidence;
  assert.deepEqual(ev.sourceHealth.entries.map(e => [e.source, e.status]), [
    ['LEMON_MANUALS', 'SKIPPED'], ['LEMON_TSB_CORPUS', 'SKIPPED'], ['NHTSA_BULK', 'AVAILABLE']
  ]);
  assert.equal(ev.sourceHealth.entries[0].url, '');
  assert.equal(ev.sourceHealth.entries[2].url, 'https://static.nhtsa.gov/odi/tsbs/2017/MC-1.pdf');
  assert.doesNotMatch(ev.sourceHealth.entries[0].reason, LEMON_BRAND);
  assert.deepEqual(ev.evidenceSources, ['LEMON_TSB_CORPUS']);
  assert.equal(ev.scanTelemetry.source, 'vehicle_tsb_corpus');
  assert.equal(ev.sourceRules.source, 'LEMON_MANUALS');
  const text = JSON.stringify(payload);
  assert.doesNotMatch(text, LEMON_HOST);
  assert.doesNotMatch(withoutInternalSourceIds(text), LEMON_BRAND);
});

// ---------------------------------------------------------------------------
// /api/diagnose end-to-end: knownIssues and evidence contain no lemon host
// ---------------------------------------------------------------------------

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  };
}

async function withServer(mountPath, router, run) {
  const app = express();
  app.use(express.json());
  app.use(mountPath, router);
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

test('/api/diagnose knownIssues and evidence contain no lemon host or branding', { concurrency: false }, async () => {
  const aiPayload = JSON.stringify({
    urgency: 'soon', safetyRisk: false,
    primaryCause: 'Battery state of charge low; verify with tester',
    secondaryCauses: [], codeExplanations: {},
    probability: [{ cause: 'Battery', likelihood: 100 }],
    knownIssues: [], repairSteps: ['Test battery with a conductance tester'],
    proTips: [`See ${EXAMPLE_LEMON_URL}`], recommendedTests: ['Load test battery'],
    additionalChecks: [], estimatedRepairTime: '0.3 hour', notes: 'Per LEMON Manuals guidance verify charge.'
  });
  const restores = [
    stubModule('../src/services/ai/aiClient', {
      aiChat: async () => ({ choices: [{ message: { content: aiPayload } }], model: 'test-model' })
    }),
    stubModule('../src/services/vehicle.warmup', {
      resolveVehicleProfile: async (vin, v = {}) => v,
      waitForVehicleWarmup: async () => ({ status: 'READY' })
    }),
    stubModule('../src/services/vehicle.evidence', {
      collectVehicleEvidence: async () => ({
        available: true,
        oem: { references: [{
          title: 'Battery Testing ~ LEMON Manuals', url: EXAMPLE_LEMON_URL,
          sourceAuthority: 'LEMON_MANUALS', meta: { alternateSourceUrls: EXAMPLE_LEMON_URL }
        }] },
        tsbs: { references: [
          {
            title: EXAMPLE_KNOWN_ISSUE_TITLE, url: EXAMPLE_LEMON_URL, bulletinNumber: 'SST070',
            sourceAuthority: 'LEMON_MANUALS', relevanceScore: 40, bodyText: 'battery tester warranty policy'
          },
          {
            title: 'Battery drain after key off', url: 'https://static.nhtsa.gov/odi/tsbs/2017/MC-10111111-0001.pdf',
            bulletinNumber: 'ELE-170', sourceAuthority: 'NHTSA_BULK', relevanceScore: 30, bodyText: 'battery drain'
          }
        ] },
        sources: ['LEMON_MANUALS', 'NHTSA_BULK']
      }),
      selectRelevantTsbs: evidence => evidence.tsbs.references
    }),
    stubModule('../src/services/pipeline.engine', {
      runDiagnosticPipeline: () => ({
        type: 'diagnostic_plan', steps: [], profile: null, vinBuildProfile: null,
        localSafetyTriggered: false, safetyNotes: '', matchedPatterns: [], assemblyData: null,
        confidence: { percentage: 30, rating: 'LOW' },
        symptomTelemetry: { hasMismatchedSignals: false, categories: {}, overlappingClassesCount: 0 }
      })
    }),
    stubModule('../src/knowledge/vehicle.risk.table', { getVehicleRiskProfile: () => null }),
    stubModule('../src/knowledge/failure.patterns', { findKnownPatterns: () => [] }),
    stubModule('../src/knowledge/procedure.data', { getLocalProcedure: () => null })
  ];
  const routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    const router = require('../src/routes/diagnose');
    await withServer('/api/diagnose', router, async base => {
      const response = await fetch(`${base}/api/diagnose`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          vin: 'KNDJC735785123456', mileage: 90000,
          vehicle: { year: 2017, make: 'Kia', model: 'Sorento', engine: '3.3L' },
          customerStates: ['battery dies overnight'], mechanicNotices: []
        })
      });
      assert.equal(response.status, 200);
      const raw = await response.text();
      assert.doesNotMatch(raw, LEMON_HOST);
      assert.doesNotMatch(withoutInternalSourceIds(raw), LEMON_BRAND);
      const body = JSON.parse(raw);
      assert.doesNotMatch(JSON.stringify(body.result.knownIssues), LEMON_BRAND);
      assert.doesNotMatch(JSON.stringify(body.result.evidence.oem), LEMON_BRAND);
      assert.doesNotMatch(JSON.stringify(body.result.evidence.tsbs), LEMON_BRAND);
      const knownIssues = body.result.knownIssues;
      assert.equal(knownIssues.length, 2);
      // Bulletin number already appears in the title, so no duplicate suffix and no URL.
      assert.equal(knownIssues[0], 'TSB candidate: KIA Smart Battery Tester (B2Q) And Warranty Policy (SST070) — 2017 Kia Sorento');
      assert.equal(
        knownIssues[1],
        'TSB candidate: Battery drain after key off (Bulletin ELE-170) — https://static.nhtsa.gov/odi/tsbs/2017/MC-10111111-0001.pdf'
      );
      assert.equal(body.result.evidence.oem[0].url, '');
      assert.equal(body.result.evidence.tsbs[1].url, 'https://static.nhtsa.gov/odi/tsbs/2017/MC-10111111-0001.pdf');
    });
  } finally {
    delete require.cache[routePath];
    restores.reverse().forEach(restore => restore());
  }
});

test('/api/quick-ask response contains no lemon host or branding', { concurrency: false }, async () => {
  const restore = stubModule('../src/core/knowledge/quick.ask.bounded', {
    BoundedQuickAskRetriever: class {
      async ask() {
        return {
          status: 'SUCCESS',
          repairDiagnosisEvidence: [{ title: 'Battery ~ LEMON Manuals', url: EXAMPLE_LEMON_URL, source: 'LEMON_MANUALS' }],
          repairDiagnosisSource: 'LEMON_MANUALS',
          publishedEvidence: [
            { bulletin_number: 'SST070', subject: 'Battery tester', source: 'LEMON_MANUALS', source_url: EXAMPLE_LEMON_URL },
            { bulletin_number: 'ELE-170', subject: 'Battery drain', source: 'NHTSA_BULK', source_url: 'https://static.nhtsa.gov/odi/tsbs/x.pdf' }
          ],
          retrievalTelemetry: {},
          warnings: ['Optional Repair & Diagnosis manual provider is disabled. Continuing with stored non-LEMON published evidence.']
        };
      }
    }
  });
  const routePath = require.resolve('../src/routes/quick.ask');
  delete require.cache[routePath];
  try {
    const router = require('../src/routes/quick.ask');
    await withServer('/api/quick-ask', router, async base => {
      const response = await fetch(`${base}/api/quick-ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vehicle: { year: 2017, make: 'Kia', model: 'Sorento' }, query: 'battery drain' })
      });
      assert.equal(response.status, 200);
      const raw = await response.text();
      assert.doesNotMatch(raw, LEMON_HOST);
      assert.doesNotMatch(raw, LEMON_BRAND);
      const body = JSON.parse(raw);
      assert.equal(body.publishedEvidence[0].source_url, '');
      assert.equal(body.publishedEvidence[1].source_url, 'https://static.nhtsa.gov/odi/tsbs/x.pdf');
    });
  } finally {
    delete require.cache[routePath];
    restore();
  }
});
