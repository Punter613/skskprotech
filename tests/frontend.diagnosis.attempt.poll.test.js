'use strict';

// Stride R1 acceptance item 9 (#216, #215 timeout case): an ambiguous
// diagnosis outcome (timeout, network loss, 202 DIAGNOSIS_PROCESSING) polls the
// shop-scoped attempt status for the SAME requestId with bounded backoff and
// never resubmits the diagnosis or mints a new key. Covers both browser
// clients: lifecycle.html and the Command Center (diag-estimate-lifecycle.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../public/lifecycle.html'), 'utf8');
const helper = html.match(/const DIAGNOSE_TIMEOUT_MS=[\s\S]*?(?=\$\('diag'\)\.onclick)/);
const handler = html.match(/\$\('diag'\)\.onclick=async\(\)=>\{[^\n]+/);
const commandCenterJs = fs.readFileSync(path.join(__dirname, '../public/js/diag-estimate-lifecycle.js'), 'utf8');
const KEYED_ID = 'SKSK-D-' + '0123456789ABCDEF'.repeat(2);
const REQUEST_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

function lifecycleHarness(answers) {
  assert.ok(helper, 'diagnosis helper block must exist');
  const delays = [];
  const polls = [];
  let posts = 0;
  const ctx = {
    AbortController, clearTimeout, Error, JSON, Number, String, Date, Math, Promise,
    setTimeout: (fn, ms) => { delays.push(ms); return setTimeout(fn, 0); },
    post: () => { posts++; throw new Error('polling must never resubmit'); },
    getJson: async url => {
      polls.push(url);
      const answer = answers[Math.min(polls.length - 1, answers.length - 1)];
      if (answer.status && answer.status >= 400) { const e = new Error('HTTP ' + answer.status); e.status = answer.status; throw e; }
      return answer.data;
    }
  };
  vm.runInNewContext(helper[0], ctx);
  ctx.intent = { snapshot: '{}', body: { vin: '1', requestId: REQUEST_ID } };
  return { ctx, delays, polls, posts: () => posts };
}

async function settle(h, outcomeExpr) {
  return vm.runInNewContext(`diagnosisAfterAmbiguity(intent,${outcomeExpr}).then(()=>({returned:true}),e=>({code:e.code,message:e.message,recovery:e.recovery?JSON.parse(JSON.stringify(e.recovery)):null,data:e.data?JSON.parse(JSON.stringify(e.data)):null}))`, h.ctx);
}

const processing = { data: { success: true, jobId: KEYED_ID, status: 'DIAGNOSING', attempt: { state: 'PROCESSING' }, safetyDisposition: 'NO_RECORDED_HOLD' } };
const completed = { data: { success: true, jobId: KEYED_ID, status: 'TESTING', attempt: { state: 'COMPLETED' }, safetyDisposition: 'NO_RECORDED_HOLD' } };

test('R1-9 timeout polls the same requestId with bounded backoff until the committed outcome, then recovers without resubmitting', async () => {
  const h = lifecycleHarness([processing, processing, completed]);
  const timeout = "Object.assign(new Error('Diagnosis timed out.'),{code:'DIAGNOSE_TIMEOUT'})";
  const out = await settle(h, timeout);
  assert.equal(out.code, 'DIAGNOSIS_ATTEMPT_RECOVERED');
  assert.deepEqual(out.recovery, { jobId: KEYED_ID, status: 'TESTING', held: false, safetyWarning: '' });
  assert.deepEqual(out.data, { jobId: KEYED_ID }, 'the intent is settled by the identified job');
  assert.deepEqual(h.polls, Array(3).fill('/api/jobs/diagnosis-attempts/' + REQUEST_ID));
  assert.deepEqual(h.delays, [2000, 4000, 8000], 'exponential backoff');
  assert.equal(h.posts(), 0);
  // The recovery feeds the existing Resume-Job recovery path.
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInNewContext('diagnosisCreationRecovery({code:"DIAGNOSIS_ATTEMPT_RECOVERED",recovery:{jobId:"' + KEYED_ID + '",status:"TESTING",held:false,safetyWarning:""}})', h.ctx))).jobId, KEYED_ID);
});

test('R1-9 polling is bounded: a still-running attempt stops after the last backoff step and keeps the same key', async () => {
  const h = lifecycleHarness([processing]);
  const out = await settle(h, "new Error('network offline')");
  assert.equal(out.code, 'DIAGNOSIS_OUTCOME_PENDING');
  assert.match(out.message, /still running.*No new diagnosis was started/);
  assert.deepEqual(h.delays, [2000, 4000, 8000, 15000, 30000, 30000, 30000]);
  assert.ok(h.delays.reduce((a, b) => a + b, 0) <= 120000, 'total wait is bounded to two minutes');
  assert.equal(h.polls.length, 7);
  assert.equal(h.posts(), 0);
  assert.equal(vm.runInNewContext('typeof diagnosisAttempt', h.ctx), 'function');
  const body = html.match(/async function diagnosisAfterAmbiguity[\s\S]*?\n\}/)[0];
  assert.doesNotMatch(body, /diagnosisAttempt\(|randomUUID|post\(|runDiagnoseRequest/, 'never mints a key or resubmits');
});

test('R1-9 a 202 DIAGNOSIS_PROCESSING answer polls instead of rendering; held and unresolved outcomes fail closed', async () => {
  const held = { data: { ...completed.data, safetyDisposition: 'DO_NOT_DRIVE' } };
  let h = lifecycleHarness([held]);
  let out = await settle(h, `{success:false,code:'DIAGNOSIS_PROCESSING',jobId:'${KEYED_ID}',status:'TESTING'}`);
  assert.equal(out.recovery.held, true);
  const missing = { data: { success: true, jobId: KEYED_ID, status: 'DIAGNOSING', attempt: { state: 'UNRESOLVED' } } };
  h = lifecycleHarness([missing]);
  out = await settle(h, "Object.assign(new Error('t'),{code:'DIAGNOSE_TIMEOUT'})");
  assert.equal(out.recovery.held, true, 'a missing disposition never reads as clear');
  assert.equal(out.recovery.status, 'DIAGNOSING · UNRESOLVED');
  // A server-side 409 UNRESOLVED answer is also recovered, not shown as a diagnosis.
  const r = vm.runInNewContext(`diagnosisCreationRecovery({status:409,data:{code:'DIAGNOSIS_ATTEMPT_UNRESOLVED',jobId:'${KEYED_ID}',status:'DIAGNOSING',safetyDisposition:'DO_NOT_DRIVE'}})`, h.ctx);
  assert.equal(r.held, true);
  assert.match(r.status, /UNRESOLVED/);
});

test('R1-9 no job recorded for the key: two misses stop polling and leave Retry Same Diagnosis for the same key', async () => {
  const h = lifecycleHarness([{ status: 404 }]);
  const out = await settle(h, "Object.assign(new Error('t'),{code:'DIAGNOSE_TIMEOUT'})");
  assert.equal(out.code, 'DIAGNOSIS_OUTCOME_PENDING');
  assert.match(out.message, /No job was recorded/);
  assert.equal(h.polls.length, 2);
  assert.equal(h.posts(), 0);
});

test('R1-9 definite answers and operator cancellation never poll', async () => {
  for (const outcome of [
    "Object.assign(new Error('bad'),{status:400,code:'INVALID_DIAGNOSIS_INPUT'})",
    "Object.assign(new Error('cap'),{status:503,code:'PROVIDER_CAPACITY'})",
    "Object.assign(new Error('aborted'),{name:'AbortError'})"
  ]) {
    const h = lifecycleHarness([completed]);
    const out = await settle(h, outcome);
    assert.notEqual(out.code, 'DIAGNOSIS_ATTEMPT_RECOVERED', outcome);
    assert.equal(h.polls.length, 0, outcome);
  }
});

test('R1-9 lifecycle handler routes timeouts, network loss and 202 through polling before settling the intent', () => {
  assert.ok(handler);
  const h = handler[0];
  assert.match(h, /d=await runDiagnoseRequest\(intent\.body,DIAGNOSE_TIMEOUT_MS,run\.signal\)\.catch\(err=>diagnosisAfterAmbiguity\(intent,err,run\.signal\)\);if\(isDiagnosisProcessing\(d\)\)\{[^}]*d=await diagnosisAfterAmbiguity\(intent,d,run\.signal\)\}settleDiagnosisIntent\(intent,\{ok:true,data:d\}\)/);
  assert.ok(h.indexOf('diagnosisCreationRecovery(e)') < h.indexOf('PROVIDER_CAPACITY'), 'recovery precedes the offline fallback');
});

// Command Center: one live click through a 202 answer.
function commandCenter(answer) {
  const els = new Map();
  const make = id => ({ id, value: '', textContent: '', innerHTML: '', className: '', disabled: false, dataset: { aiTranslated: '1' }, children: [], parentNode: null,
    append(...nodes) { nodes.forEach(n => { n.parentNode = this; this.children.push(n); if (n.id) els.set(n.id, n); }); }, appendChild(n) { this.append(n); },
    insertBefore(n) { this.append(n); }, remove() { els.delete(this.id); }, setAttribute() {}, scrollIntoView() {}, querySelector: () => null, classList: { add() {}, remove() {} } });
  const get = id => { if (!els.has(id)) els.set(id, make(id)); return els.get(id); };
  get('diagVin').value = '1FTFW1E50PFA00000';
  ['skskSafetyLockHost', 'diagnoseResult', 'btnDiagnose', 'diagNotes', 'diagCodes', 'diagMileage', 'diagSymptoms'].forEach(get);
  const requests = [];
  const polls = [];
  let capture = null;
  const ctx = {
    setTimeout: (fn, ms) => (Number(ms) <= 30000 ? setImmediate(fn) : setTimeout(fn, ms)), clearTimeout,
    crypto: { randomUUID: () => require('node:crypto').randomUUID() },
    window: { SKSKEscape: require('../public/js/sksk-escape.js') },
    document: { getElementById: id => els.get(id) || null, createElement: () => make(''), querySelector: () => null, querySelectorAll: () => [], addEventListener(type, fn) { if (type === 'click') capture = fn; } },
    sessionStorage: { setItem() {}, removeItem() {}, getItem: () => null },
    API_BASE: '', setLoading() {}, splitLines: v => String(v || '').split('\n').filter(Boolean), splitList: v => String(v || '').split(',').filter(Boolean),
    activeVehicleForVin: () => ({}), translateCustomerSpeak: async () => {}, renderDiagnose() {}, renderEstimate() {},
    fetchWithTimeout: (url, opts) => String(url).startsWith('/api/jobs/diagnosis-attempts/')
      ? (polls.push(url), Promise.resolve({ url, ok: true, status: 200, data: answer }))
      : new Promise(resolve => { requests.push({ url, body: JSON.parse(opts.body), respond(data, status = 200) { resolve({ url, ok: status < 400, status, data }); } }); }),
    readBody: async res => res.data
  };
  vm.runInNewContext(commandCenterJs, ctx);
  return {
    get, requests, polls, ctx,
    click() { capture({ target: { closest: sel => (sel === '#btnDiagnose' ? get('btnDiagnose') : null) }, preventDefault() {}, stopImmediatePropagation() {} }); },
    async settle() { for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r)); }
  };
}

test('R1-9 Command Center: 202 DIAGNOSIS_PROCESSING polls the same key and recovers the job without a second diagnose request', async () => {
  const h = commandCenter({ success: true, jobId: KEYED_ID, status: 'TESTING', attempt: { state: 'COMPLETED' }, safetyDisposition: 'NO_RECORDED_HOLD' });
  h.click(); await h.settle();
  assert.equal(h.requests.length, 1);
  const key = h.requests[0].body.requestId;
  h.requests[0].respond({ success: false, code: 'DIAGNOSIS_PROCESSING', jobId: KEYED_ID, status: 'DIAGNOSING', attempt: { state: 'PROCESSING' }, safetyDisposition: 'NO_RECORDED_HOLD' }, 202);
  await h.settle();
  assert.deepEqual(h.polls, ['/api/jobs/diagnosis-attempts/' + key]);
  assert.equal(h.requests.length, 1, 'no resubmission');
  assert.match(h.get('diagnoseResult').textContent, new RegExp('^This request already created ' + KEYED_ID + ' \\(TESTING\\)\\. No new diagnosis was run'));
  assert.equal(h.ctx.window.SKSKLegacyLifecycle.hasPendingDiagnosis(), false);
});

test('R1-9 Command Center: a held outcome found by polling locks DO NOT DRIVE', async () => {
  const h = commandCenter({ success: true, jobId: KEYED_ID, status: 'TESTING', attempt: { state: 'COMPLETED' }, safetyDisposition: 'DO_NOT_DRIVE' });
  h.click(); await h.settle();
  h.requests[0].respond({ success: false, code: 'DIAGNOSIS_PROCESSING', jobId: KEYED_ID, status: 'TESTING', attempt: { state: 'PROCESSING' }, safetyDisposition: 'DO_NOT_DRIVE' }, 202);
  await h.settle();
  assert.ok(h.ctx.document.getElementById('skskSafetyLock'), 'safety lock shown');
  assert.match(h.get('diagnoseResult').textContent, /^DO NOT DRIVE — This request already created/);
  assert.equal(h.requests.length, 1);
});
