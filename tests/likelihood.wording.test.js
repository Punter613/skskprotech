'use strict';

// Ruling 8 (Brian, Dec 26 2026): "Likelihood presentation: keep %, wording
// '% likelihood without verified test'." One shared wording, every consumer,
// never an unverified percentage presented as confirmation, and verified
// findings never carry the unverified wording.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SHARED = 'public/js/sksk-likelihood.js';
const LABEL = 'likelihood without verified test';
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const exists = file => fs.existsSync(path.join(ROOT, file));

function shared() {
  assert.ok(exists(SHARED), 'the shared likelihood wording module must exist');
  return require(path.join(ROOT, SHARED));
}

// Every rendered percentage in shipped code. A match must be either produced by
// the shared helper or listed here with the reason it is not a candidate-cause
// likelihood. Adding a new candidate percentage anywhere fails this test.
const NOT_A_CANDIDATE_LIKELIHOOD = [
  { file: 'public/index.html', contains: 'width:${escapeHtml(pctWidth(p?.likelihood))}%', reason: 'CSS bar width, not text' },
  { file: 'public/knowledge-builder.html', contains: "durableCoveragePercent??0)+'%'", reason: 'knowledge-base coverage metric' },
  { file: 'public/lifecycle.html', contains: '% observed share', reason: 'Quick Ask observed repair share across confirmed outcomes, labeled "not diagnostic probability"; open question for Brian' },
  { file: 'src/core/economic/economic.engine.js', contains: 'ROI: ${', reason: 'maintenance ROI, not a cause' },
  { file: 'src/core/evidence/evidence.verifier.js', contains: 'Historical success rate for similar repairs', reason: 'repair outcome statistic, not a cause' },
  { file: 'src/core/evidence/evidence.verifier.js', contains: 'Mechanic: \\s${', reason: 'feedback statistic, not a cause' },
  { file: SHARED, contains: "pct + '% ' + UNVERIFIED_LIKELIHOOD_LABEL", reason: 'the shared wording itself' }
];

const PERCENT_RENDER = /(\$\{[^{}`]*(?:\{[^{}`]*\}[^{}`]*)*\}\s*%|\+\s*['"]%|['"]%\s*['"]?\s*\+|\d\s*%\s*\$\{)/g;

function shippedFiles() {
  const out = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (/\.(?:js|html)$/.test(entry.name)) out.push(rel);
    }
  };
  walk('public');
  walk('src');
  return out.sort();
}

test('shared wording: exact text, clamped integer %, verified findings never carry it', () => {
  const L = shared();
  assert.equal(L.UNVERIFIED_LIKELIHOOD_LABEL, LABEL);
  assert.equal(L.formatUnverifiedLikelihood(62), `62% ${LABEL}`);
  assert.equal(L.formatUnverifiedLikelihood('61.6'), `62% ${LABEL}`);
  assert.equal(L.formatUnverifiedLikelihood(140), `100% ${LABEL}`);
  assert.equal(L.formatUnverifiedLikelihood(-3), `0% ${LABEL}`);
  for (const blank of [null, undefined, '', 'abc', NaN, true]) assert.equal(L.formatUnverifiedLikelihood(blank), '');
  assert.equal(L.describeLikelihood({ cause: 'Fuel pump', likelihood: 70 }), `70% ${LABEL}`);
  assert.equal(L.describeLikelihood({ cause: 'Fuel pump', likelihood: 100, verificationStatus: 'TEST_VERIFIED' }), L.VERIFIED_FINDING_LABEL);
  assert.doesNotMatch(L.VERIFIED_FINDING_LABEL, /%|without verified test/);
  const unverified = L.annotateCandidate({ cause: 'A', likelihood: 40 });
  assert.equal(unverified.verificationStatus, 'UNVERIFIED');
  assert.equal(unverified.likelihoodText, `40% ${LABEL}`);
  const verified = L.annotateCandidate({ cause: 'A', likelihood: 100 }, { testVerified: true });
  assert.equal(verified.verificationStatus, 'TEST_VERIFIED');
  assert.equal(verified.likelihoodText, L.VERIFIED_FINDING_LABEL);
  // The checker used across this file.
  assert.equal(L.violatesUnverifiedWording('70%'), true);
  assert.equal(L.violatesUnverifiedWording(`70% ${LABEL} · confirmed`), true);
  assert.equal(L.violatesUnverifiedWording(`Diagnosed: 70% ${LABEL}`), true);
  assert.equal(L.violatesUnverifiedWording(`70% ${LABEL}`), false);
});

test('backend and browser use the same wording source', () => {
  const backend = require('../src/contracts/likelihood.wording');
  assert.equal(backend, shared(), 'backend must load the exact browser module');
  for (const page of ['public/lifecycle.html', 'public/index.html']) {
    const html = read(page);
    const helper = html.indexOf('<script src="/js/sksk-likelihood.js"></script>');
    assert.ok(helper > 0, `${page} loads the shared wording`);
    assert.ok(helper < html.indexOf('<script>', helper), `${page} loads it before its inline script`);
  }
  assert.ok(read('public/lifecycle.html').indexOf('/js/sksk-likelihood.js') < read('public/lifecycle.html').indexOf('/js/atomic-evidence-ui.js'));
});

test('scan: no rendered percentage of a candidate cause bypasses the shared wording (public/ and src/)', () => {
  const offenders = [];
  const used = new Set();
  for (const file of shippedFiles()) {
    const lines = read(file).split('\n');
    lines.forEach((line, index) => {
      PERCENT_RENDER.lastIndex = 0;
      let match;
      while ((match = PERCENT_RENDER.exec(line))) {
        const window = line.slice(Math.max(0, match.index - 160), match.index + match[0].length + 60);
        const allowed = NOT_A_CANDIDATE_LIKELIHOOD.findIndex(entry => entry.file === file && window.includes(entry.contains));
        if (allowed >= 0) used.add(allowed);
        else offenders.push(`${file}:${index + 1}: ${window.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], 'render candidate percentages through SKSKLikelihood / likelihood.wording');
  const stale = NOT_A_CANDIDATE_LIKELIHOOD.filter((_, index) => !used.has(index)).map(entry => `${entry.file}: ${entry.contains}`);
  assert.deepEqual(stale, [], 'stale exemption');
});

test('scan: candidate-likelihood fields are never concatenated with % or "confirmed/diagnosed/verified" by hand', () => {
  const field = /(likelihood|finalConfidence|confidence\??\.percentage|percentage)\b/;
  const offenders = [];
  for (const file of shippedFiles().filter(f => f !== SHARED)) {
    read(file).split('\n').forEach((line, index) => {
      if (!field.test(line)) return;
      if (/['"`]\s*%|%\s*['"`]|\}%/.test(line) && !/pctWidth|width:/.test(line)) {
        offenders.push(`${file}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(offenders, []);
});

test('API text: the unverified diagnosis renders its ranking and confidence with the shared wording only', () => {
  const L = shared();
  const { buildUnverifiedDiagnosis } = require('../src/core/evidence/unverified.diagnosis');
  const job = {
    jobId: 'JOB-LIKELIHOOD',
    intake: { customerStates: ['cranks no start'], mechanicNotices: ['no fuel pressure noise'] },
    tests: [],
    diagnosis: {
      revision: 1,
      result: {
        primaryCause: 'Fuel pump failure',
        secondaryCauses: ['Fuel pump relay'],
        probability: [{ cause: 'Fuel pump failure', likelihood: 70 }, { cause: 'Fuel pump relay', likelihood: 30 }],
        recommendedTests: ['Fuel pressure test'],
        diagnosticConfidence: { percentage: 55, rating: 'MODERATE' }
      }
    }
  };
  const u = buildUnverifiedDiagnosis(job, '2026-12-27T19:00:00.000Z');
  const ranking = u.whySkskThinksThis.find(line => /%/.test(line));
  assert.equal(ranking, `Candidate ranking: Fuel pump failure at 70% ${LABEL}`);
  for (const line of u.whySkskThinksThis) assert.equal(L.violatesUnverifiedWording(line), false, line);
  assert.equal(u.confidence.likelihoodText, `55% ${LABEL}`);
  assert.equal(u.confidence.verificationStatus, 'UNVERIFIED');
  assert.equal(u.physicallyVerified, false);
});

test('API contract: estimate likelihoods carry status + wording; only measured confirmation is TEST_VERIFIED', () => {
  const { buildFinalEstimate } = require('../src/contracts/estimate.ai.contract');
  const estimate = buildFinalEstimate({
    priority: 'medium', diagnosis: 'x', estimatedHours: 1,
    candidates: [
      { cause: 'Measured fault', component: 'Pump', modelConfidence: 90, confirmed: true, repairAuthorized: true, evidenceRefs: ['M1'] },
      { cause: 'Model guess', component: 'Relay', modelConfidence: 60, confirmed: true, evidenceRefs: [] }
    ]
  }, { ledger: [{ id: 'M1', type: 'MEASURED_FACT', text: 'Pump measured 0 psi at key on', title: 'Pump' }] });
  const [measured, guess] = estimate.probability;
  assert.equal(guess.verificationStatus, 'UNVERIFIED', 'a model "confirmed" flag without measurement is not verification');
  assert.equal(guess.likelihoodText, `${guess.likelihood}% ${LABEL}`);
  assert.equal(estimate.candidates[0].confirmed, true);
  assert.equal(measured.verificationStatus, 'TEST_VERIFIED');
  assert.doesNotMatch(measured.likelihoodText, /without verified test|%/);
  for (const entry of estimate.probability) {
    if (entry.verificationStatus === 'UNVERIFIED') assert.match(entry.likelihoodText, new RegExp(`^\\d{1,3}% ${LABEL}$`));
  }
});

test('frontend: the atomic unverified-diagnosis renderer shows the labeled % and never a bare one', async () => {
  const L = shared();
  const source = read('public/js/atomic-evidence-ui.js');
  const render = withHelper => {
    const elements = new Map();
    const element = id => {
      if (!elements.has(id)) elements.set(id, { value: '', textContent: '', innerHTML: '', hidden: true, disabled: false, dataset: {}, style: {}, closest() { return { insertAdjacentElement() {} }; } });
      return elements.get(id);
    };
    let resolveRequest;
    const context = {
      jobId: 'job-a', vehicleEpoch: 1, vehicleKey: 'V', savedTests: [], testCount: 0, currentDiagnosisRevision: 1, API: '',
      document: { getElementById: element, querySelectorAll: () => [], createElement: () => ({ style: {} }) },
      SKSKAuth: { request() { return new Promise(resolve => { resolveRequest = resolve; }); } },
      meaningfulResult: value => !!String(value).trim(), esc: value => String(value), renderVerifyEvidence() {},
      applyReassessmentHold: () => false, verificationEligibleTests: () => [], stage() {}, setStatus() {},
      captureJobContext: () => ({ jobId: 'job-a', vehicleEpoch: 1, vehicleKey: 'V' }), isCurrentJobContext: () => true,
      ...(withHelper ? { SKSKLikelihood: L } : {})
    };
    vm.runInNewContext(source, context, { filename: 'atomic-evidence-ui.js' });
    const pending = element('unverifiedDiagnosis').onclick();
    resolveRequest({ ok: true, status: 200, text: async () => JSON.stringify({
      tests: [], savedEvidence: [], evidenceSavedCount: 0, diagnosisState: 'UNVERIFIED_DIAGNOSIS', diagnosisRevision: 2,
      unverifiedDiagnosis: { mostLikelyCause: 'Fuel pump failure', confidence: { rating: 'MODERATE', percentage: 55 } }
    }) });
    return pending.then(() => element('unverifiedOut').innerHTML);
  };
  const html = await render(true);
  const line = html.match(/<b>Estimated likelihood:<\/b>[^<]*/)?.[0] || '';
  assert.equal(line, `<b>Estimated likelihood:</b> MODERATE · 55% ${LABEL}`);
  assert.equal(L.violatesUnverifiedWording(line), false);
  // Fail closed: without the shared module no percentage is rendered at all.
  const bare = await render(false);
  assert.doesNotMatch(bare.match(/<b>Estimated likelihood:<\/b>[^<]*/)?.[0] || '', /%/);
});

test('frontend: lifecycle and legacy pages render candidate % only through the shared helper', () => {
  const lifecycle = read('public/lifecycle.html');
  assert.ok(lifecycle.includes('window.SKSKLikelihood.formatUnverifiedLikelihood(u.confidence.percentage)'));
  assert.equal(lifecycle.includes('${u.confidence.percentage}%'), false);
  const legacy = read('public/index.html');
  assert.equal(legacy.includes('${escapeHtml(p?.likelihood)}%'), false);
  assert.equal((legacy.match(/escapeHtml\(likelihoodText\(p\)\)/g) || []).length, 2);
  assert.ok(legacy.includes('SKSKLikelihood.describeLikelihood(entry)'));
});

test('no page puts "confirmed", "diagnosed" or "verified" beside an unverified likelihood', () => {
  const L = shared();
  const lines = [
    L.describeLikelihood({ cause: 'Fuel pump failure', likelihood: 70 }),
    L.describeLikelihood({ cause: 'Fuel pump failure', likelihood: 70, verificationStatus: 'UNVERIFIED' })
  ];
  for (const text of lines) assert.equal(L.violatesUnverifiedWording(text), false, text);
  // Pages: no confirmation word inside the same element as a likelihood render.
  for (const file of ['public/lifecycle.html', 'public/index.html', 'public/js/atomic-evidence-ui.js', 'public/try.html', 'public/fleet.html', 'public/estimate-center.html']) {
    const text = read(file);
    for (const hit of text.matchAll(/(formatUnverifiedLikelihood|likelihoodText\(p\))/g)) {
      const around = text.slice(Math.max(0, hit.index - 220), hit.index + 220);
      assert.doesNotMatch(around, /\b(confirmed|diagnosed)\b/i, `${file}: confirmation wording beside a likelihood`);
    }
  }
});
