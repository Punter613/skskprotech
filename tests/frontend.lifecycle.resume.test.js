'use strict';

// WF-004 Resume Job: the default lifecycle page reloads one job from the
// shop-scoped GET /api/jobs/:id, hydrates the existing UI from server truth,
// guards against stale responses, never persists job/customer data in browser
// storage, keeps a persisted safety hold locked, and escapes server text.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../public/lifecycle.html'), 'utf8');
const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>', html.indexOf('<script>')));

function storageSpy(writes, name) {
  const data = new Map();
  return {
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { writes.push([name, key, String(value)]); data.set(key, String(value)); },
    removeItem: key => { writes.push([name, key, null]); data.delete(key); },
    clear: () => { writes.push([name, '*', null]); data.clear(); }
  };
}

function harness() {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, {
      id, value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, className: '', dataset: {}, listeners: {}, placeholder: '',
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      addEventListener(event, listener) { this.listeners[event] = listener; },
      replaceChildren() { this.innerHTML = ''; this.textContent = ''; },
      closest() { return { insertAdjacentElement() {} }; }
    });
    return elements.get(id);
  };
  const resultRow = { value: '', dataset: { name: 'Stationary voltage drop' } };
  const selectors = {
    '.testResult': [resultRow],
    '.testPass': [{ value: '' }],
    '.testEvidenceRole': [{ value: 'NEUTRAL' }],
    '.testConfirmedFault': [{ value: '' }]
  };
  const writes = [];
  const localStorage = storageSpy(writes, 'localStorage');
  const sessionStorage = storageSpy(writes, 'sessionStorage');
  const requests = [];
  // Stride R1: ambiguous diagnosis outcomes poll the keyed attempt status.
  // Polls are answered here (default: no job recorded) and kept out of
  // `requests`; poll backoff timers run immediately.
  const polls = [];
  const control = { attemptStatus: () => ({ status: 404, data: { success: false, code: 'DIAGNOSIS_ATTEMPT_NOT_FOUND' } }) };
  const fastTimeout = (fn, ms, ...args) => setTimeout(fn, Number(ms) <= 30000 ? 0 : ms, ...args);
  const context = vm.createContext({
    navigator: {}, location: { hostname: 'localhost' }, crypto: { randomUUID: () => require('node:crypto').randomUUID() }, AbortController, AbortSignal, setTimeout: fastTimeout, clearTimeout, localStorage, sessionStorage,
    window: { navigator: {}, location: { href: '' }, addEventListener() {}, scrollTo() {}, localStorage, sessionStorage },
    document: { getElementById: get, querySelector: () => null, querySelectorAll: selector => selectors[selector] || [], createElement: () => ({style:{}}) },
    SKSKAuth: {
      request(url, options = {}) {
        if (String(url).startsWith('/api/jobs/diagnosis-attempts/')) {
          polls.push(url);
          const { status, data } = control.attemptStatus(url, polls.length);
          return Promise.resolve({ ok: status < 400, status, text: async () => JSON.stringify(data) });
        }
        return new Promise((resolve, reject) => {
          requests.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : undefined,
            respond(data, status = 200) { resolve({ ok: status < 400, status, text: async () => JSON.stringify(data) }); },
            fail(error) { reject(error); } });
        });
      }
    }
  });
  context.window.SKSKEscape = require('../public/js/sksk-escape.js');
  const run = source => vm.runInContext(source, context);
  run(script);
  async function resume(id) {
    get('resumeJobId').value = id;
    return run("$('resumeJob').onclick()");
  }
  return { get, run, requests, writes, resume, resultRow, polls, control };
}

const DIAG_AT = '2026-12-18T10:00:00.000Z';
function testingJob(overrides = {}) {
  return {
    jobId: 'SKSK-20261218-AAA111', shopId: 'shop_alpha', status: 'TESTING', revision: 7,
    customer: { name: 'Pat Customer', phone: '555-0101', email: 'pat@example.test' },
    vehicle: { year: 2014, make: 'Ford', model: 'F-150', engine: '3.5L V6', vin: '1FTFW1ET1EFA00001', mileage: 150000 },
    intake: { customerStates: ['Cranks, no start'], mechanicNotices: ['Battery replaced last week'], dtcEvidence: [{ code: 'P0340', source: 'SCAN_TOOL', verified: true }] },
    diagnosis: {
      revision: 2, recordedAt: DIAG_AT, stale: true, staleReason: 'NEW_TEST_EVIDENCE',
      result: { primaryCause: 'Camshaft position sensor circuit', recommendedTests: ['Back-probe CMP signal while cranking', 'Inspect CMP connector'], diagnosticStatus: 'UNVERIFIED', diagnosisGenerated: true, repairAuthorized: false }
    },
    unverifiedDiagnosis: { state: 'UNVERIFIED_DIAGNOSIS', mostLikelyCause: 'Camshaft position sensor circuit', diagnosisRevision: 2, stale: true },
    tests: [
      { id: 'ev-old', name: 'Battery load test', result: '12.4 V under load', passed: true, evidenceRole: 'NEUTRAL', confirmedFault: '', recordedAt: '2026-12-18T09:00:00.000Z' },
      { id: 'ev-new', name: 'CMP signal', result: 'No signal while cranking', passed: false, evidenceRole: 'CONFIRMS', confirmedFault: 'Camshaft position sensor circuit', recordedAt: '2026-12-18T11:00:00.000Z' }
    ],
    verification: null, verifiedCase: null, estimate: null, invoice: null,
    ...overrides
  };
}
const envelope = job => ({ success: true, status: job.status, job, result: job.diagnosis?.result || null, unverifiedDiagnosis: job.unverifiedDiagnosis || null, estimate: job.estimate || null, invoice: job.invoice || null });

test('resume from TESTING hydrates stage, revision, diagnosis and saved tests with current/stale markers', async () => {
  const h = harness();
  const job = testingJob();
  const pending = h.resume(job.jobId);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].method, 'GET');
  assert.equal(h.requests[0].url, '/api/jobs/SKSK-20261218-AAA111');
  h.requests[0].respond(envelope(job));
  await pending;

  assert.equal(h.run('jobId'), job.jobId);
  assert.equal(h.get('jobBadge').textContent, job.jobId);
  assert.equal(h.run('currentDiagnosisRevision'), 2);
  assert.equal(h.run('testCount'), 2);
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(savedTests.map(t=>t.id))')), ['ev-old', 'ev-new']);
  assert.equal(h.get('candidate').dataset.stale, '1');
  assert.match(h.get('candidate').textContent, /Revision 2 · Camshaft position sensor circuit — STALE/);
  assert.match(h.get('diagStatus').textContent, /Resumed SKSK-20261218-AAA111 · TESTING · job revision 7 · diagnosis revision 2/);
  const out = h.get('testOut').innerHTML;
  assert.match(out, /Battery load test[\s\S]*CURRENT — included in revision 2/);
  assert.match(out, /CMP signal[\s\S]*NEW — not yet reassessed \(after revision 2\)/);
  assert.match(h.get('tests').innerHTML, /Back-probe CMP signal while cranking/);
  assert.match(h.get('unverifiedOut').innerHTML, /\(STALE\)/);
  assert.equal(h.get('testCard').hidden, false);
  assert.equal(h.get('verifyCard').hidden, false, 'persisted CONFIRMS evidence is verify-eligible after resume');
  assert.equal(h.get('verify').disabled, false);
  assert.equal(h.get('estimateCard').hidden, true);
  assert.equal(h.run('furthestStage'), 2);
  assert.equal(h.get('vin').value, job.vehicle.vin);
  assert.equal(h.get('dtcSource').value, 'SCAN_TOOL');
  assert.equal(h.run('diagnosisVehicleKey'), h.run('vehicleIdentityKey()'));
  assert.deepEqual(h.writes, [], 'resumption writes nothing to localStorage/sessionStorage');
});

test('after resume, further evidence saves target the resumed job and merge with restored tests', async () => {
  const h = harness();
  const job = testingJob();
  const pending = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await pending;

  h.resultRow.value = '0.2 V drop on CMP ground';
  const saving = h.run("$('saveTests').onclick()");
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].url, '/api/jobs/SKSK-20261218-AAA111/tests');
  assert.equal(h.requests[1].method, 'POST');
  h.requests[1].respond({ test: { ...h.requests[1].body, recordedAt: '2026-12-18T12:00:00.000Z' } }, 201);
  await saving;
  assert.equal(h.run('testCount'), 3);
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(savedTests.slice(0,2).map(t=>t.id))')), ['ev-old', 'ev-new']);
  assert.deepEqual(h.writes, []);
});

test('a delayed response for a previously requested job cannot replace the selected job', async () => {
  const h = harness();
  const jobA = testingJob();
  const jobB = testingJob({ jobId: 'SKSK-20261218-BBB222', revision: 3, vehicle: { ...jobA.vehicle, vin: '2HGFC2F59JH000002', make: 'Honda', model: 'Civic' } });
  const first = h.resume(jobA.jobId);
  const second = h.resume(jobB.jobId);
  h.requests[1].respond(envelope(jobB));
  await second;
  assert.equal(h.run('jobId'), jobB.jobId);
  const before = JSON.stringify({ state: h.run('({jobId,savedTests,currentDiagnosisRevision,testCount})'), badge: h.get('jobBadge').textContent, vin: h.get('vin').value, status: h.get('diagStatus').textContent, resume: h.get('resumeStatus').textContent });
  h.requests[0].respond(envelope(jobA));
  await first;
  const after = JSON.stringify({ state: h.run('({jobId,savedTests,currentDiagnosisRevision,testCount})'), badge: h.get('jobBadge').textContent, vin: h.get('vin').value, status: h.get('diagStatus').textContent, resume: h.get('resumeStatus').textContent });
  assert.equal(after, before, 'the late job A response must not change the selected job B');
  assert.equal(h.get('vin').value, '2HGFC2F59JH000002');
});

test('a delayed failure for an older request does not overwrite the current resume status', async () => {
  const h = harness();
  const jobB = testingJob({ jobId: 'SKSK-20261218-BBB222' });
  const first = h.resume('SKSK-20261218-AAA111');
  const second = h.resume(jobB.jobId);
  h.requests[1].respond(envelope(jobB));
  await second;
  h.requests[0].respond({ success: false, error: 'Job not found' }, 404);
  await first;
  assert.equal(h.get('resumeStatus').textContent, 'Resumed SKSK-20261218-BBB222 from the server.');
  assert.equal(h.run('jobId'), jobB.jobId);
});

test('New Job during an in-flight resume discards the late response', async () => {
  const h = harness();
  const pending = h.resume('SKSK-20261218-AAA111');
  h.run('reset()');
  h.requests[0].respond(envelope(testingJob()));
  await pending;
  assert.equal(h.run('jobId'), null);
  assert.equal(h.get('jobBadge').textContent, 'NEW JOB');
  assert.equal(h.get('vin').value, '');
});

test('persisted SAFETY_TRIAGE_ONLY hold is shown after resume and locks the same controls as a fresh run', async () => {
  const fresh = harness();
  fresh.run("safetyOnlyState();showSafetyLock(null,SAFETY_UNAVAILABLE)");
  const locks = h => ({ safetyLock: h.get('safetyLock').hidden, jobId: h.run('jobId'), badge: h.get('jobBadge').textContent,
    cards: ['testCard', 'verifyCard', 'estimateCard', 'invoiceCard'].map(id => h.get(id).hidden), furthest: h.run('furthestStage'),
    note: h.get('safetyLockNote').textContent });

  const h = harness();
  const job = testingJob({ diagnosis: { revision: 1, recordedAt: DIAG_AT, result: {
    driveDisposition: 'DO_NOT_DRIVE', diagnosticStatus: 'SAFETY_TRIAGE_ONLY', diagnosisGenerated: false, safetyTriage: 'DETERMINISTIC',
    safetyAuthority: 'DETERMINISTIC_REPORTED_HOLD', safetyRisk: true, urgency: 'immediate', safetyWarning: 'Brake pedal goes to the floor. <b>Do not drive</b>.', repairAuthorized: false } },
  tests: [], unverifiedDiagnosis: null });
  const pending = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await pending;
  assert.deepEqual(locks(h), locks(fresh));
  assert.equal(h.get('safetyLock').hidden, false);
  assert.equal(h.get('safetyLockText').textContent, 'Brake pedal goes to the floor. <b>Do not drive</b>.', 'warning is set as text, never HTML');
  assert.match(h.get('diagStatus').textContent, /DO NOT DRIVE/);
  assert.equal(h.run('jobId'), null, 'no lifecycle action can run against a safety-only hold');
});

test('persisted DO_NOT_DRIVE with a diagnosis keeps the lock and drops drive-required tests', async () => {
  const h = harness();
  const base = testingJob();
  const job = testingJob({ diagnosis: { ...base.diagnosis, stale: false, result: { ...base.diagnosis.result,
    driveDisposition: 'DO_NOT_DRIVE', safetyTriage: 'DETERMINISTIC', safetyWarning: 'Steering failure reported.',
    recommendedTests: ['Road test at highway speed', 'Inspect steering linkage on lift'] } } });
  const pending = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await pending;
  assert.equal(h.get('safetyLock').hidden, false);
  assert.equal(h.get('safetyLockText').textContent, 'Steering failure reported.');
  assert.doesNotMatch(h.get('tests').innerHTML, /Road test/);
  assert.match(h.get('tests').innerHTML, /Inspect steering linkage on lift/);
  assert.match(h.get('diagStatus').textContent, /^DO NOT DRIVE — Resumed/);
  assert.match(h.get('extra').placeholder, /must not be driven/);
});

test('verified and estimated state is restored as the existing UI renders it', async () => {
  const h = harness();
  const job = testingJob({ status: 'ESTIMATED', diagnosis: { ...testingJob().diagnosis, stale: false },
    verification: { confirmed: true, confirmedCause: 'Camshaft position sensor circuit', diagnosisRevision: 2 },
    verifiedCase: { fingerprint: 'vc-1' }, estimate: { diagnosis: 'Camshaft position sensor circuit', laborCost: 65, partsCost: 80, total: 145 } });
  const pending = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await pending;
  assert.equal(h.get('lockedCause').textContent, 'Camshaft position sensor circuit');
  assert.equal(h.get('estimateCard').hidden, false);
  assert.equal(h.get('invoiceCard').hidden, false);
  assert.match(h.get('estimateOut').innerHTML, /145\.00/);
  assert.match(h.get('verifyStatus').textContent, /VERIFIED_CASE already persisted at diagnosis revision 2/);
  assert.equal(h.run('furthestStage'), 4);
  assert.equal(h.run('lastEstimate.total'), 145);
});

test('server text is escaped wherever resume renders HTML', async () => {
  const h = harness();
  const evil = '<img src=x onerror=alert(1)>';
  const base = testingJob();
  const job = testingJob({
    diagnosis: { ...base.diagnosis, result: { ...base.diagnosis.result, primaryCause: evil, recommendedTests: [evil] } },
    unverifiedDiagnosis: { state: 'UNVERIFIED_DIAGNOSIS', mostLikelyCause: evil, diagnosisRevision: 2, stale: false },
    tests: [{ id: 'x', name: evil, result: evil, evidenceRole: evil, confirmedFault: evil, recordedAt: DIAG_AT }]
  });
  const pending = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await pending;
  for (const id of ['diagOut', 'tests', 'testOut', 'unverifiedOut', 'verifyEvidence']) {
    assert.doesNotMatch(h.get(id).innerHTML, /<img/i, id + ' must not contain raw server markup');
  }
  assert.match(h.get('diagOut').innerHTML, /&lt;img/);
  assert.match(h.get('testOut').innerHTML, /&lt;img/);
});

test('not-found, malformed id, and mismatched job responses load nothing', async () => {
  const h = harness();
  await h.resume('  ');
  await h.resume('../../admin');
  assert.equal(h.requests.length, 0, 'invalid job numbers never reach the server');

  const missing = h.resume('SKSK-20261218-ZZZ999');
  h.requests[0].respond({ success: false, error: 'Job not found' }, 404);
  await missing;
  assert.equal(h.get('resumeStatus').textContent, 'Resume failed: Job not found for this shop.');
  assert.equal(h.run('jobId'), null);

  const mismatch = h.resume('SKSK-20261218-AAA111');
  h.requests[1].respond(envelope(testingJob({ jobId: 'SKSK-20261218-OTHER0' })));
  await mismatch;
  assert.match(h.get('resumeStatus').textContent, /different job; nothing was loaded/);
  assert.equal(h.run('jobId'), null);
  assert.deepEqual(h.writes, []);
});

test('resume code never touches browser storage and uses the shop-auth helper', () => {
  const start = script.indexOf('const RESUME_JOB_ID=');
  assert.ok(start > 0);
  const block = script.slice(start);
  assert.doesNotMatch(block, /localStorage|sessionStorage|document\.cookie|indexedDB/);
  assert.match(block, /SKSKAuth\.request\(API\+path,\{method:'GET'/);
  assert.match(html, /id="resumeJobId"/);
  assert.match(html, /id="resumeJob"/);
});


test('same-vehicle diagnosis retry retains persisted safety warning while triage is pending or fails', async () => {
  const h = harness();
  const base = testingJob();
  const job = testingJob({ diagnosis: { ...base.diagnosis, stale: false, result: {
    ...base.diagnosis.result, driveDisposition: 'DO_NOT_DRIVE', safetyTriage: 'DETERMINISTIC',
    safetyWarning: 'Steering failure reported.' } } });
  const pending = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await pending;
  assert.equal(h.get('safetyLock').hidden, false);
  const retry = h.run("$('diag').onclick()");
  assert.equal(h.requests[1].url, '/api/safety-triage');
  const whilePending = h.get('safetyLock').hidden;
  h.requests[1].fail(new Error('network offline'));
  await retry;
  assert.equal(whilePending, false, 'pending retry cannot erase previous warning');
  assert.equal(h.get('safetyLock').hidden, false, 'a failed retry cannot clear the existing warning');
  assert.equal(h.get('safetyLockText').textContent, 'Steering failure reported.');
  assert.equal(h.run('jobId'), job.jobId, 'the resumed job is still selected');
});

async function resumeHeldJob() {
  const h = harness();
  const base = testingJob();
  const job = testingJob({ diagnosis: { ...base.diagnosis, stale: false, result: {
    ...base.diagnosis.result, driveDisposition: 'DO_NOT_DRIVE', safetyTriage: 'DETERMINISTIC',
    safetyWarning: 'Steering failure reported.' } } });
  const pending = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await pending;
  return { h, job };
}

async function retryAfterClearTriage(h) {
  const pending = h.run("$('diag').onclick()");
  assert.equal(h.requests[1].url, '/api/safety-triage');
  assert.equal(h.get('safetyLock').hidden, false);
  h.requests[1].respond({ success: true, triggered: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.requests[2].url, '/api/diagnose');
  assert.equal(h.get('safetyLock').hidden, false, 'a non-triggered triage is not itself a release');
  return { pending };
}

test('provider capacity on a retry preserves the selected held job and does not replace it with offline assistance', async () => {
  const { h, job } = await resumeHeldJob();
  const { pending } = await retryAfterClearTriage(h);
  h.requests[2].respond({ success: false, code: 'PROVIDER_CAPACITY', error: 'Capacity' }, 503);
  await pending;
  assert.equal(h.requests.length, 3, 'old held job remains instead of requesting offline assistance');
  assert.equal(h.run('jobId'), job.jobId);
  assert.equal(h.get('safetyLock').hidden, false);
  assert.equal(h.get('safetyLockText').textContent, 'Steering failure reported.');
  assert.match(h.get('diagStatus').textContent, /^DO NOT DRIVE/);
});

test('a nominal 200 without a completed new diagnosis cannot release a prior hold', async () => {
  for (const response of [
    { success: true, jobId: 'NEW', result: {} },
    { success: true, jobId: 'SKSK-20261218-AAA111', result: { diagnosisGenerated: true } },
    { success: false, jobId: 'NEW', result: { diagnosisGenerated: true } }
  ]) {
    const { h, job } = await resumeHeldJob();
    const { pending } = await retryAfterClearTriage(h);
    h.requests[2].respond(response);
    await pending;
    assert.equal(h.get('safetyLock').hidden, false);
    assert.equal(h.run('jobId'), job.jobId);
    assert.match(h.get('diagStatus').textContent, /^DO NOT DRIVE/);
  }
});

test('successful distinct fresh episode after non-triggered triage replaces the old episode without asserting safe-to-drive', async () => {
  const { h } = await resumeHeldJob();
  const { pending } = await retryAfterClearTriage(h);
  h.requests[2].respond({ success: true, jobId: 'SKSK-20261219-FRESH', result: {
    diagnosisGenerated: true, diagnosticStatus: 'UNVERIFIED', repairAuthorized: false,
    primaryCause: 'New symptom under investigation', recommendedTests: ['Stationary inspection']
  } });
  await pending;
  assert.equal(h.run('jobId'), 'SKSK-20261219-FRESH');
  assert.equal(h.get('safetyLock').hidden, true, h.get('diagStatus').textContent);
  assert.match(h.get('diagOut').innerHTML, /Not repair-authorized/);
  assert.doesNotMatch(h.get('diagStatus').textContent, /safe to drive/i);
});

test('new critical triage during retry still replaces the warning and fails closed on diagnosis failure', async () => {
  const { h } = await resumeHeldJob();
  const pending = h.run("$('diag').onclick()");
  h.requests[1].respond({ success: true, triggered: true, result: { safetyWarning: 'Brake failure reported.' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.requests[2].url, '/api/diagnose');
  assert.equal(h.get('safetyLockText').textContent, 'Brake failure reported.');
  h.requests[2].fail(new Error('network offline'));
  await pending;
  assert.equal(h.get('safetyLock').hidden, false);
  assert.equal(h.run('jobId'), null, 'fresh critical triage must block all previous lifecycle actions');
  assert.match(h.get('diagStatus').textContent, /^DO NOT DRIVE/);
});

test('SAF-001C same held lifecycle cannot lose its warning on incomplete or contradictory successful resume', async () => {
  for (const variant of ['missing', 'contradictory', 'failed-envelope']) {
    const {h, job} = await resumeHeldJob();
    const next = variant === 'missing' ? {...job, diagnosis: null} :
      {...job, diagnosis: {...job.diagnosis, result: {...job.diagnosis.result,
        driveDisposition: 'NO_RECORDED_HOLD', safetyTriage: null, safetyWarning: null}}};
    const resume = h.resume(job.jobId);
    assert.equal(h.get('safetyLock').hidden, false);
    h.requests[1].respond({...envelope(next), ...(variant === 'failed-envelope' ? {success: false} : {})});
    await resume;
    assert.equal(h.get('safetyLock').hidden, false, variant);
    assert.equal(h.get('safetyLockText').textContent, 'Steering failure reported.');
    assert.equal(h.run('jobId'), job.jobId, 'failed refresh must not change the held job');
    assert.match(h.get('resumeStatus').textContent, /failed|hold remains/i);
  }
});

test('SAF-001C safety-only resumed job cannot masquerade as a distinct fresh episode', async () => {
  for (const distinct of [false, true]) {
    const h = harness();
    const job = testingJob({diagnosis: { revision: 1, recordedAt: DIAG_AT, result: {
      driveDisposition: 'DO_NOT_DRIVE', safetyTriage: 'DETERMINISTIC', diagnosticStatus: 'SAFETY_TRIAGE_ONLY',
      diagnosisGenerated: false, safetyWarning: 'Brake pedal sinks.', repairAuthorized: false
    } }, tests: [], unverifiedDiagnosis: null});
    const resumed = h.resume(job.jobId);
    h.requests[0].respond(envelope(job)); await resumed;
    assert.equal(h.run('jobId'), null, 'diagnostic progression stays locked');
    const { pending } = await retryAfterClearTriage(h);
    const resultId = distinct ? 'SKSK-20261219-DISTINCT' : job.jobId;
    h.requests[2].respond({success:true, jobId:resultId, result:{
      diagnosisGenerated:true, diagnosticStatus:'UNVERIFIED', repairAuthorized:false,
      primaryCause:'Fresh symptom assessment', recommendedTests:['Stationary observation']
    }});
    await pending;
    assert.equal(h.get('safetyLock').hidden, distinct, 'only a distinct complete episode may replace the hold');
    assert.equal(h.run('jobId'), distinct ? resultId : null);
    assert.doesNotMatch(h.get('diagStatus').textContent, /safe to drive/i);
  }
});

test('SAF-001C failed diagnosis state still renders an explicitly persisted hold and locks progression', async () => {
  const h = harness();
  const base = testingJob();
  const job = testingJob({status:'DIAG_FAILED', diagnosis:{...base.diagnosis, result:{
    ...base.diagnosis.result, driveDisposition:'DO_NOT_DRIVE', safetyTriage:'DETERMINISTIC',
    safetyWarning:'Steering failure reported.'
  }}});
  const pending=h.resume(job.jobId);
  h.requests[0].respond(envelope(job));await pending;
  assert.equal(h.get('safetyLock').hidden,false);
  assert.equal(h.get('safetyLockText').textContent,'Steering failure reported.');
  assert.equal(h.run('jobId'),null);
  assert.equal(h.get('verifyCard').hidden,true);
  assert.equal(h.get('estimateCard').hidden,true);
});

test('SAF-001C freshly persisted safety-only diagnosis retains identity for a retry and resume', async () => {
  const h=harness();
  const job=testingJob({diagnosis:{revision:1,recordedAt:DIAG_AT,result:{
    driveDisposition:'DO_NOT_DRIVE',safetyTriage:'DETERMINISTIC',diagnosticStatus:'SAFETY_TRIAGE_ONLY',
    diagnosisGenerated:false,safetyWarning:'Brake pedal sinks.',repairAuthorized:false
  }},tests:[],unverifiedDiagnosis:null});
  h.get('symptoms').value='Brake pedal sinks.';
  const first=h.run("$('diag').onclick()");
  h.requests[0].respond({success:true,triggered:true,result:job.diagnosis.result});
  await new Promise(resolve=>setImmediate(resolve));
  h.requests[1].respond({success:true,jobId:job.jobId,result:job.diagnosis.result});
  await first;
  assert.equal(h.run('jobId'),null);
  assert.equal(h.get('safetyLock').hidden,false);
  const retry=h.run("$('diag').onclick()");
  h.requests[2].respond({success:true,triggered:false});
  await new Promise(resolve=>setImmediate(resolve));
  h.requests[3].respond({success:true,jobId:job.jobId,result:{
    diagnosisGenerated:true,diagnosticStatus:'UNVERIFIED',primaryCause:'Not a distinct episode'
  }});
  await retry;
  assert.equal(h.run('jobId'),null);
  assert.equal(h.get('safetyLock').hidden,false);
  const refresh=h.resume(job.jobId);
  h.requests[4].respond(envelope({...job,diagnosis:null}));await refresh;
  assert.equal(h.get('safetyLock').hidden,false);
  assert.equal(h.get('safetyLockText').textContent,'Brake pedal sinks.');
  assert.deepEqual(h.writes,[],'hold identity is memory-only, not browser storage');
});

const atomicScript = fs.readFileSync(path.join(__dirname, '../public/js/atomic-evidence-ui.js'), 'utf8');

test('S1: atomic reassessment 409 establishes the persisted hold and removes stale diagnostic lanes', async () => {
  const h = harness();
  h.run(atomicScript);
  const job = testingJob();
  const resumed = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await resumed;
  assert.equal(h.get('safetyLock').hidden, true);
  h.resultRow.value = 'Brake pedal sinks to floor';
  const pending = h.get('unverifiedDiagnosis').onclick();
  const evidence = h.requests[1].body.evidence[0];
  h.requests[1].respond({success:false, code:'SAFETY_HOLD_ACTIVE', safetyDisposition:'DO_NOT_DRIVE',
    error:'Safety hold active', savedEvidence:[evidence], evidenceSavedCount:1, diagnosisStale:false},409);
  await pending;
  assert.equal(h.get('safetyLock').hidden,false);
  assert.match(h.get('safetyLockText').textContent,/do not drive/i);
  assert.equal(h.run('safetyLifecycleId'),job.jobId);
  assert.equal(h.run('jobId'),null);
  assert.equal(h.resultRow.value,'');
  for (const id of ['testCard','verifyCard','estimateCard','invoiceCard']) assert.equal(h.get(id).hidden,true,id);
  for (const id of ['diagOut','tests','unverifiedOut','estimateOut','invoiceOut']) assert.equal(h.get(id).innerHTML,'',id);
  assert.match(h.get('diagStatus').textContent,/DO NOT DRIVE/);
  // A contradictory same-lifecycle reload cannot erase the newly established hold.
  const inconsistent = h.resume(job.jobId);
  h.requests[2].respond(envelope(job));
  await inconsistent;
  assert.equal(h.get('safetyLock').hidden,false);
  assert.equal(h.run('jobId'),null);
});

test('S1: known hold cannot be released by an ordinary reassessment reply', async () => {
  const h = harness();
  h.run(atomicScript);
  const base = testingJob();
  const job = {...base, diagnosis:{...base.diagnosis, result:{...base.diagnosis.result,
    driveDisposition:'DO_NOT_DRIVE', safetyTriage:'DETERMINISTIC', safetyWarning:'Prior brake warning'}}};
  const resumed = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await resumed;
  assert.equal(h.get('safetyLock').hidden,false);
  const pending = h.get('unverifiedDiagnosis').onclick();
  h.requests[1].respond({success:true, safetyDisposition:'NO_RECORDED_HOLD', diagnosisState:'UNVERIFIED_DIAGNOSIS',
    unverifiedDiagnosis:{mostLikelyCause:'UNTRUSTED NEW CANDIDATE'},diagnosisRevision:3});
  await pending;
  assert.equal(h.get('safetyLock').hidden,false);
  assert.equal(h.get('safetyLockText').textContent,'Prior brake warning');
  assert.equal(h.run('safetyLifecycleId'),job.jobId);
  assert.equal(h.get('verifyCard').hidden,true);
  assert.doesNotMatch(h.get('unverifiedOut').innerHTML,/UNTRUSTED NEW CANDIDATE/);
});

test('S1: replacement job ignores a late held reassessment response', async () => {
  const h = harness();
  h.run(atomicScript);
  const job = testingJob();
  const resumed = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await resumed;
  const pending = h.get('unverifiedDiagnosis').onclick();
  const next = testingJob({jobId:'SKSK-20261218-BBB222'});
  const switched = h.resume(next.jobId);
  h.requests[2].respond(envelope(next));
  await switched;
  h.requests[1].respond({success:false,code:'SAFETY_HOLD_ACTIVE',safetyDisposition:'DO_NOT_DRIVE'},409);
  await pending;
  assert.equal(h.run('jobId'),next.jobId);
  assert.equal(h.get('safetyLock').hidden,true);
});


test('S1: legacy inline reassessment fallback also locks when the server returns a hold', async () => {
  const h = harness();
  const job = testingJob();
  const resumed = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await resumed;
  const pending = h.get('unverifiedDiagnosis').onclick();
  h.requests[1].respond({success:false,code:'SAFETY_HOLD_ACTIVE',safetyDisposition:'DO_NOT_DRIVE',error:'Safety hold active'},409);
  await pending;
  assert.equal(h.get('safetyLock').hidden,false);
  assert.equal(h.run('safetyLifecycleId'),job.jobId);
  assert.equal(h.get('verifyCard').hidden,true);
});

test('S1: batch acknowledgement from a newly held lifecycle retains evidence server-side but cannot advance Verify', async () => {
  const h = harness();
  h.run(atomicScript);
  const job = testingJob();
  const resumed = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await resumed;
  h.resultRow.value = 'Recorded observation';
  const pending = h.get('saveTests').onclick();
  const evidence = h.requests[1].body.evidence[0];
  h.requests[1].respond({success:true,safetyDisposition:'DO_NOT_DRIVE',tests:[evidence],evidenceSavedCount:1},201);
  await pending;
  assert.equal(h.resultRow.value,'');
  assert.equal(h.get('safetyLock').hidden,false);
  assert.equal(h.run('safetyLifecycleId'),job.jobId);
  assert.equal(h.get('verifyCard').hidden,true);
});

test('S1: standalone evidence acknowledgement cannot advance Verify after a new safety hold', async () => {
  const h = harness();
  const job = testingJob();
  const resumed = h.resume(job.jobId);
  h.requests[0].respond(envelope(job));
  await resumed;
  h.resultRow.value = 'Brake pedal sinks to floor';
  const pending = h.get('saveTests').onclick();
  h.requests[1].respond({success:true,test:h.requests[1].body,safetyDisposition:'DO_NOT_DRIVE'},201);
  await pending;
  assert.equal(h.get('safetyLock').hidden,false);
  assert.equal(h.run('safetyLifecycleId'),job.jobId);
  assert.equal(h.run('jobId'),null);
  assert.equal(h.get('verifyCard').hidden,true);
});

// B1 diagnostic browser idempotency (#366): an ambiguous Diagnose outcome is
// retried with the same request ID and exact intake; the server's existing
// lifecycle (HTTP 409) is surfaced for Resume Job without any provider rerun,
// automatic resume, or hold release.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KEYED_ID = 'SKSK-D-' + '0123456789ABCDEF'.repeat(2);
const settle = () => new Promise(resolve => setImmediate(resolve));

test('ambiguous diagnosis failure is retried with the same request ID and exact original intake', async () => {
  const { h } = await resumeHeldJob();
  const first = await retryAfterClearTriage(h);
  const original = h.requests[2].body;
  assert.match(original.requestId, UUID_V4);
  h.requests[2].fail(new Error('network offline'));
  await first.pending;
  assert.equal(h.get('safetyLock').hidden, false, 'an ambiguous failure never releases the hold');
  assert.equal(h.get('diag').textContent, '🔁 Retry Same Diagnosis');

  const retry = h.run("$('diag').onclick()");
  h.requests[3].respond({ success: true, triggered: false });
  await settle();
  assert.equal(h.requests[4].url, '/api/diagnose');
  assert.deepEqual(h.requests[4].body, original, 'retry resends the identical keyed body');
  h.requests[4].respond({ success: false, code: 'DIAGNOSIS_CREATION_ALREADY_EXISTS', jobId: KEYED_ID,
    status: 'DIAG_FAILED', safetyDisposition: 'NO_RECORDED_HOLD', error: 'exists' }, 409);
  await retry;
  assert.equal(h.requests.length, 5, 'recovery makes no provider, offline or resume request');
  assert.equal(h.get('safetyLock').hidden, false, 'NO_RECORDED_HOLD cannot release a prior hold');
  assert.match(h.get('diagStatus').textContent, /^DO NOT DRIVE — this request already created SKSK-D-/);
  assert.equal(h.get('resumeJobId').value, KEYED_ID);
  assert.equal(h.get('diag').textContent, '🔍 Run Diagnosis', 'the recovered intention is retired');
});

test('409 recovery with a recorded hold locks the page to safety only and points at Resume Job', async () => {
  const h = harness();
  h.get('vin').value = '1FTFW1E50PFA00000';
  h.get('make').value = 'Ford';
  const pending = h.run("$('diag').onclick()");
  await settle();
  assert.equal(h.requests[0].url, '/api/diagnose');
  assert.match(h.requests[0].body.requestId, UUID_V4);
  h.requests[0].respond({ success: false, code: 'DIAGNOSIS_CREATION_ALREADY_EXISTS', jobId: KEYED_ID, status: 'TESTING',
    safetyDisposition: 'DO_NOT_DRIVE', safetyWarning: 'DO NOT DRIVE. No clearance is recorded.', error: 'exists' }, 409);
  await pending;
  assert.equal(h.requests.length, 1);
  assert.equal(h.get('safetyLock').hidden, false);
  assert.equal(h.get('safetyLockText').textContent, 'DO NOT DRIVE. No clearance is recorded.');
  assert.equal(h.run('jobId'), null, 'no actionable job until the operator resumes it');
  assert.equal(h.run('safetyLifecycleId'), KEYED_ID);
  assert.equal(h.get('resumeJobId').value, KEYED_ID);
  assert.equal(h.get('jobBadge').textContent, 'SAFETY ONLY');
});

test('changed intake cannot replace an unresolved diagnosis request', async () => {
  const h = harness();
  h.get('vin').value = '1FTFW1E50PFA00000';
  const pending = h.run("$('diag').onclick()");
  await settle();
  h.requests[0].respond({ success: false, error: 'Persistent job storage is unavailable', code: 'PERSISTENCE_WRITE_FAILED' }, 503);
  await pending;
  h.get('mileage').value = '120000';
  await h.run("$('diag').onclick()");
  assert.equal(h.requests.length, 1, 'no second creation with a different intake');
  assert.match(h.get('diagStatus').textContent, /previous diagnosis request may already have created a job/);
  h.get('mileage').value = '';
  const retry = h.run("$('diag').onclick()");
  await settle();
  assert.equal(h.requests[1].body.requestId, h.requests[0].body.requestId);
  h.requests[1].respond({ success: true, jobId: KEYED_ID, result: { diagnosisGenerated: true, primaryCause: 'Candidate', recommendedTests: ['Stationary check'] } });
  await retry;
  assert.equal(h.run('jobId'), KEYED_ID);
  assert.equal(h.get('diag').textContent, '🔍 Run Diagnosis');
});

test('diagnosis intention is never written to browser storage', async () => {
  const h = harness();
  h.get('vin').value = '1FTFW1E50PFA00000';
  const pending = h.run("$('diag').onclick()");
  await settle();
  h.requests[0].fail(new Error('network offline'));
  await pending;
  assert.deepEqual(h.writes, []);
});

 // #208: presentation of the original response stays separate from eligibility.
const guidanceProv=(verifiedCount,excludedCount)=>({policy:'VERIFIED_SCAN_TOOL_ONLY',verifiedCount,excludedCount});
const guidanceCases=[
 {name:'no-code candidate',source:'MANUAL_ENTRY',codes:'',generated:true,cause:'Intake leak hypothesis',status:'UNVERIFIED',prov:guidanceProv(0,0),basis:/No verified scan-tool DTC/,title:/Hypothesis only/},
 {name:'manual candidate',source:'MANUAL_ENTRY',codes:'P0171',generated:true,cause:'Intake leak hypothesis',status:'UNVERIFIED',prov:guidanceProv(0,1),basis:/1 entered DTC was excluded.*No verified scan-tool DTC/,title:/Hypothesis only/},
 {name:'manual insufficient',source:'MANUAL_ENTRY',codes:'P0171',generated:false,cause:'',status:'INSUFFICIENT_EVIDENCE',prov:guidanceProv(0,1),basis:/1 entered DTC was excluded.*No verified scan-tool DTC/,title:/No diagnostic cause established/},
 {name:'no-code insufficient',source:'MANUAL_ENTRY',codes:'',generated:false,cause:'',status:'INSUFFICIENT_EVIDENCE',prov:guidanceProv(0,0),basis:/No verified scan-tool DTC/,title:/No diagnostic cause established/},
 {name:'verified candidate',source:'SCAN_TOOL',codes:'P0171',generated:true,cause:'Intake leak hypothesis',status:'UNVERIFIED',prov:guidanceProv(1,0),basis:/1 verified scan-tool DTC was admitted.*not confirmation/,title:/Hypothesis only/},
 {name:'manual literal non-answer',source:'MANUAL_ENTRY',codes:'P0171',generated:true,cause:'Insufficient diagnostic data',status:'UNVERIFIED',prov:guidanceProv(0,1),basis:/excluded.*No verified scan-tool DTC/,title:/No diagnostic cause established/}
];
for(const c of guidanceCases)test('issue #208: fresh '+c.name+' shows honest guidance in TEST without changing evidence or repair authority',async()=>{
  const h=harness();h.get('make').value='Chevrolet';h.get('make').listeners.input();h.get('model').value='Malibu';h.get('model').listeners.input();
  h.get('codes').value=c.codes;h.get('dtcSource').value=c.source;
  const pending=h.run("$('diag').onclick()");
  assert.equal(h.requests.length,1);
  const sent=h.requests[0].body.dtcEvidence;
  assert.deepEqual(sent,c.codes?[{code:c.codes,source:c.source,verified:c.source==='SCAN_TOOL'}]:[]);
  const r={diagnosisGenerated:c.generated,primaryCause:c.cause,diagnosticStatus:c.status,repairAuthorized:false,dtcProvenance:c.prov,recommendedTests:['Record observations']};
  h.requests[0].respond({success:true,jobId:'fixture-guidance',result:r});await pending;
  assert.equal(h.get('diagnosticGuidance').hidden,false);
  assert.match(h.get('diagnosticGuidanceTitle').textContent,c.title);
  assert.match(h.get('diagnosticGuidanceBasis').textContent,c.basis);
  assert.match(h.get('diagnosticGuidanceNext').textContent,/suggested tests.*No repair is authorized/);
  if(c.source!=='SCAN_TOOL')assert.match(h.get('diagnosticGuidanceNext').textContent,/scan tool.*freeze-frame/);
  assert.equal(h.get('contextTruth').textContent,'UNVERIFIED');
  assert.equal(h.get('verify').disabled,true);
  for(const id of ['verifyCard','estimateCard','invoiceCard'])assert.equal(h.get(id).hidden,true,id);
  assert.equal(h.run('lastDiagnosis.primaryCause'),c.cause,'presentation must not rewrite response truth');
  assert.equal(h.run('lastDiagnosis.diagnosticStatus'),c.status);
  assert.equal(h.run('lastDiagnosis.diagnosisGenerated'),c.generated);
  assert.equal(h.run('lastDiagnosis.repairAuthorized'),false);
  assert.equal(h.requests.length,1,'guidance is not a new request or evidence submission');
});
test('issue #208: persisted result renders original response guidance and Clear / New Job clears it',async()=>{
  const h=harness(),job=testingJob({tests:[],diagnosis:{revision:1,result:{primaryCause:'',diagnosticStatus:'INSUFFICIENT_EVIDENCE',diagnosisGenerated:false,repairAuthorized:false,dtcProvenance:guidanceProv(0,1),recommendedTests:['Scan and record codes']}}});
  const resume=h.resume(job.jobId);h.requests[0].respond(envelope(job));await resume;
  assert.match(h.get('diagnosticGuidanceTitle').textContent,/Original diagnosis: No diagnostic cause established/);
  assert.match(h.get('diagnosticGuidanceBasis').textContent,/excluded/);
  assert.equal(h.get('verify').disabled,true);
  h.get('newJob').onclick();h.get('newJob').onclick();
  assert.equal(h.get('diagnosticGuidance').hidden,true);assert.equal(h.get('diagnosticGuidanceBasis').textContent,'');
});
test('issue #208: source-less historical data does not assert DTC provenance; identity change clears stale guidance',async()=>{
  const h=harness(),job=testingJob({tests:[]});
  const resume=h.resume(job.jobId);h.requests[0].respond(envelope(job));await resume;
  assert.match(h.get('diagnosticGuidanceBasis').textContent,/DTC provenance is unavailable/);
  h.get('make').value='Honda';h.get('make').listeners.input();
  assert.equal(h.get('diagnosticGuidance').hidden,true);assert.equal(h.get('diagnosticGuidanceTitle').textContent,'');
});
test('issue #208: new guidance never replaces a safety hold or stationary-only restriction',async()=>{
  const h=harness(),job=testingJob({tests:[],diagnosis:{revision:1,result:{primaryCause:'',diagnosticStatus:'SAFETY_TRIAGE_ONLY',diagnosisGenerated:false,repairAuthorized:false,driveDisposition:'DO_NOT_DRIVE',safetyTriage:'DETERMINISTIC',safetyWarning:'Brake failure reported.',dtcProvenance:guidanceProv(0,1)}}});
  const resume=h.resume(job.jobId);h.requests[0].respond(envelope(job));await resume;
  assert.equal(h.get('safetyLock').hidden,false);assert.match(h.get('safetyLockText').textContent,/Brake failure/);
  assert.equal(h.get('diagnosticGuidance').hidden,true);assert.equal(h.get('diagnosticGuidanceNext').textContent,'');
  assert.equal(h.get('estimateCard').hidden,true);
});


test('#210: failed same-vehicle rerun never leaves previous diagnosis active and links the recorded failed job', async()=>{
  const h=harness(), prior=testingJob({jobId:KEYED_ID});
  const resumed=h.resume(prior.jobId);h.requests[0].respond(envelope(prior));await resumed;
  assert.equal(h.run('jobId'),prior.jobId);
  const pending=h.run("$('diag').onclick()");h.requests[1].respond({success:true,triggered:false});await settle();
  const failedId='SKSK-D-'+'B'.repeat(32);
  h.requests[2].respond({success:false,error:'PRIVATE_FIXTURE_TOKEN',details:'PRIVATE_FIXTURE_TOKEN',code:'DIAG_GENERATION_PARSE_FAILED',failureCategory:'INVALID_PROVIDER_RESPONSE',trace:'TR-0123456789ABCDEF',elapsedMs:1250,jobId:failedId},500);
  await pending;
  const text=h.get('diagStatus').textContent;
  assert.match(text,/unusable response/);assert.match(text,/Trace TR-0123456789ABCDEF/);assert.match(text,/Server elapsed 1.3s/);assert.match(text,/Resume Job/);assert.doesNotMatch(text,/PRIVATE_FIXTURE_TOKEN/);
  assert.equal(h.get('resumeJobId').value,failedId);assert.equal(h.run('jobId'),null);assert.equal(h.run('lastDiagnosis'),null);assert.equal(h.run('diagnosisIntent'),null);
  for(const id of ['testCard','verifyCard','estimateCard','invoiceCard'])assert.equal(h.get(id).hidden,true);
});
test('#210: ambiguous network failure sanitizes the received exception and keeps the same request key',async()=>{
  const h=harness();h.get('year').value='2016';h.get('make').value='BMW';h.get('model').value='328i';
  const pending=h.run("$('diag').onclick()");await settle();const original=h.requests[0].body;
  h.requests[0].fail(new Error('PRIVATE_FIXTURE_TOKEN'));await pending;
  // Stride R1: the ambiguous failure polls the attempt status for the same
  // key (no job recorded here) instead of resubmitting the diagnosis.
  const text=h.get('diagStatus').textContent;assert.match(text,/No job was recorded for this diagnosis request/);assert.match(text,/Retry Same Diagnosis/);assert.doesNotMatch(text,/PRIVATE_FIXTURE_TOKEN/);
  assert.equal(h.requests.length,1,'no resubmission');assert.deepEqual(h.polls,['/api/jobs/diagnosis-attempts/'+original.requestId,'/api/jobs/diagnosis-attempts/'+original.requestId]);
  assert.equal(h.run('diagnosisIntent.body.requestId'),original.requestId);assert.equal(h.run('jobId'),null);
});
test('#210: provider timeout remains distinguished when limited assistance is displayed',async()=>{
  const h=harness();h.get('year').value='2016';h.get('make').value='BMW';h.get('model').value='328i';
  const pending=h.run("$('diag').onclick()");await settle();
  h.requests[0].respond({success:false,code:'PROVIDER_CAPACITY',reason:'timeout',failureCategory:'PROVIDER_TIMEOUT',trace:'TR-0123456789ABCDEF',elapsedMs:2240,jobId:KEYED_ID},503);await settle();
  assert.equal(h.requests[1].url,'/api/offline-assistance');h.requests[1].respond({mode:'OFFLINE_LIMITED_ASSISTANCE',diagnosisGenerated:false,persisted:false,repairAuthorized:false,notice:'Limited guidance',recommendedTests:[]});await pending;
  const text=h.get('diagStatus').textContent;assert.match(text,/Offline assistance only/);assert.match(text,/timed out/);assert.match(text,/Trace TR-0123456789ABCDEF/);assert.match(text,/2.2s/);assert.equal(h.run('jobId'),null);
});
