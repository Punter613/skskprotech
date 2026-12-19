'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'estimate-center.html'), 'utf8');

test('estimate center supports lifecycle lookup and estimate-only lifecycle creation', () => {
  assert.match(html, /SKSK Lifecycle Number/);
  assert.match(html, /\/api\/jobs\/estimate-center\/job/);
  assert.match(html, /\/api\/jobs\/estimate-center\/\$\{encodeURIComponent\(id\)\}/);
  assert.match(html, /New Estimate-Only Lifecycle/);
});

test('estimate center makes preliminary quote boundary explicit', () => {
  assert.match(html, /Quoting a repair is not the same as proving it is needed/);
  assert.match(html, /Preliminary estimates never become diagnostic truth/);
  assert.match(html, /does not convert a preliminary estimate into a verified diagnosis/);
  assert.match(html, /PRELIMINARY \/ CUSTOMER ESTIMATE/);
});

test('estimate center supports per-line authorization, deferral, revision and print', () => {
  assert.match(html, /AUTHORIZED/);
  assert.match(html, /DEFERRED/);
  assert.match(html, /DECLINED/);
  assert.match(html, /Save Decisions/);
  assert.match(html, /Create Revision/);
  assert.match(html, /window\.print\(\)/);
  assert.match(html, /Total authorized today/);
  assert.match(html, /Customer signature \/ authorization/);
});

test('estimate center uses the shared auth bridge before any commercial request', () => {
  const bridge = html.indexOf('<script src="/js/sksk-auth.js"></script>');
  assert.ok(bridge >= 0 && bridge < html.indexOf('async function request('));
  assert.doesNotMatch(html, /\bfetch\s*\(/);
});

test('estimate center request sends stored shop key and preserves POST body on bounded recovery', async () => {
  const vm = require('node:vm');
  const stored = new Map([['skskApiKey', 'synthetic-old']]);
  const calls = [];
  let prompts = 0;
  const statuses = [200, 401, 200, 403];
  const window = {
    sessionStorage: {
      getItem: key => stored.get(key),
      setItem: (key, value) => stored.set(key, value),
      removeItem: key => stored.delete(key)
    },
    prompt: () => { prompts++; return 'synthetic-new'; },
    fetch: async (url, options) => {
      calls.push({ url, method: options.method, body: options.body, key: options.headers.get('X-SKSK-API-Key') });
      const status = statuses.shift();
      assert.ok(status, 'unexpected retry');
      return new Response(JSON.stringify(status === 403 ? { error: 'Tenant override is not authorized.' } : { success: status === 200 }), { status });
    }
  };
  const context = vm.createContext({ window, Headers });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/sksk-auth.js'), 'utf8'), context);
  context.SKSKAuth = window.SKSKAuth;
  const wrapper = html.slice(html.indexOf('async function request('), html.indexOf('function setStatus('));
  vm.runInContext(wrapper, context);
  const url = '/api/jobs/estimate-center/SKSK-TEST';
  assert.equal((await context.request(url)).success, true);
  const body = JSON.stringify({ workItems: [{ description: 'Synthetic test' }] });
  assert.equal((await context.request(url + '/quick', { method: 'POST', body })).success, true);
  await assert.rejects(context.request(url), /Tenant override is not authorized/);
  assert.equal(prompts, 1);
  assert.deepEqual(calls.map(call => call.key), ['synthetic-old', 'synthetic-old', 'synthetic-new', 'synthetic-new']);
  assert.equal(calls[1].body, body);
  assert.equal(calls[2].body, body);
  assert.equal(calls[2].method, 'POST');
  assert.equal(calls[2].url, url + '/quick');
});

function estimateCenterHarness() {
  const vm = require('node:vm');
  const elements = new Map(), requests = [];
  let printCount = 0;
  function element() {
    const children = new Map();
    return {
      value: '', textContent: '', innerHTML: '', className: '', hidden: false, dataset: {},
      querySelector: selector => { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); },
      querySelectorAll: () => [], appendChild() {}, addEventListener() {}, remove() {}
    };
  }
  const get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const context = vm.createContext({
    document: { getElementById: get, createElement: element, querySelectorAll: () => [], querySelector: () => null },
    window: { location: { search: '' }, print: () => { printCount++; } },
    URLSearchParams,
    SKSKAuth: { request(url) { return new Promise((resolve, reject) => {
      requests.push({ url, respond(data, status = 200) { resolve({ ok: status < 400, status, text: async () => JSON.stringify(data) }); }, fail: reject });
    }); } }
  });
  vm.runInContext(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>', html.indexOf('<script>'))), context);
  return {
    get, requests, run: source => vm.runInContext(source, context),
    load: id => vm.runInContext(`loadLifecycle(${JSON.stringify(id)})`, context),
    printCount: () => printCount
  };
}

function loadedCenter(id, disposition) {
  return {
    success: true, lifecycleNumber: id, customer: {}, vehicle: {},
    ...(disposition === undefined ? {} : { safetyDisposition: disposition }),
    quickEstimates: [{ estimateId: 'QE-001', documentNumber: 'QE-001-R1', revision: 1, status:'AUTHORIZED', workItems: [], totals: {} }],
    workOrders: {}, workOrderDocuments: [{ workOrderId: 'WO-1', status:'COMPLETED', workItems: [] }],
    invoice: { documentNumber: 'FI-1', status:'FINAL', lineItems: [], total: 0 },
    safetyWarning: '<script>synthetic untrusted prose</script>'
  };
}

test('held lifecycle shows an authoritative warning on screen and printed estimate/final invoice despite commercial completion', async () => {
  const h = estimateCenterHarness();
  const pending = h.load('HELD');
  h.requests[0].respond(loadedCenter('HELD', 'DO_NOT_DRIVE'));
  await pending;
  assert.equal(h.get('jobSafetyStatus').hidden, false);
  assert.match(h.get('jobSafetyStatus').textContent, /Lifecycle HELD: DO NOT DRIVE/);
  assert.match(h.get('jobSafetyStatus').textContent, /completed work or billing does not clear it/);
  assert.doesNotMatch(h.get('jobSafetyStatus').textContent, /synthetic untrusted prose/);
  assert.match(h.get('commercialInvoice').className, /done/);
  h.run('printEstimate(current.quickEstimates[0])');
  assert.match(h.get('printContent').innerHTML, /PRELIMINARY \/ CUSTOMER ESTIMATE/);
  assert.match(h.get('printContent').innerHTML, /DO NOT DRIVE/);
  assert.doesNotMatch(h.get('printContent').innerHTML, /synthetic untrusted prose/);
  h.run('printFinalInvoice(current.invoice)');
  assert.match(h.get('printContent').innerHTML, /FINAL INVOICE/);
  assert.match(h.get('printContent').innerHTML, /DO NOT DRIVE/);
  assert.equal(h.printCount(), 2);
});

test('loading a new lifecycle cannot let a late prior response overwrite current safety status', async () => {
  const h = estimateCenterHarness();
  const first = h.load('NORMAL');
  const second = h.load('HELD');
  h.requests[1].respond(loadedCenter('HELD','DO_NOT_DRIVE'));
  await second;
  h.requests[0].respond(loadedCenter('NORMAL','NO_RECORDED_HOLD'));
  await first;
  assert.equal(h.run('current.lifecycleNumber'),'HELD');
  assert.match(h.get('jobSafetyStatus').textContent,/Lifecycle HELD: DO NOT DRIVE/);
  assert.equal(h.get('lifeBadge').textContent,'HELD');
});

test('failed same-lifecycle reload keeps last recorded hold explicitly stale and prevents stale printing', async () => {
  const h = estimateCenterHarness();
  const loaded = h.load('HELD');
  h.requests[0].respond(loadedCenter('HELD','DO_NOT_DRIVE'));
  await loaded;
  h.run('printEstimate(current.quickEstimates[0])');
  const refresh = h.load('HELD');
  assert.match(h.get('jobSafetyStatus').textContent,/DO NOT DRIVE/);
  assert.equal(h.get('printContent').innerHTML,'');
  h.run('printEstimate(current.quickEstimates[0])');
  assert.equal(h.printCount(),1,'printing disabled while newer data is pending');
  h.requests[1].fail(new Error('network offline'));
  await refresh;
  assert.match(h.get('jobSafetyStatus').textContent,/Last loaded lifecycle HELD: DO NOT DRIVE/);
  assert.match(h.get('jobSafetyStatus').textContent,/current status unavailable/);
  assert.equal(h.get('docsCard').hidden,true);
  assert.equal(h.run('current'),null);
  const again = h.load('HELD');
  h.requests[2].fail(new Error('still offline'));
  await again;
  assert.match(h.get('jobSafetyStatus').textContent,/Last loaded lifecycle HELD: DO NOT DRIVE/);
});

test('a distinct lifecycle with no recorded hold or pre-upgrade missing disposition never asserts driving clearance', async () => {
  const h = estimateCenterHarness();
  const held = h.load('HELD');
  h.requests[0].respond(loadedCenter('HELD','DO_NOT_DRIVE'));
  await held;
  const normal = h.load('NORMAL');
  h.requests[1].respond(loadedCenter('NORMAL','NO_RECORDED_HOLD'));
  await normal;
  assert.match(h.get('jobSafetyStatus').textContent,/Lifecycle NORMAL: No safety hold is recorded/);
  assert.match(h.get('jobSafetyStatus').textContent,/not a safe-to-drive determination/);
  assert.doesNotMatch(h.get('jobSafetyStatus').textContent,/HELD|DO NOT DRIVE/);
  h.run('printFinalInvoice(current.invoice)');
  assert.match(h.get('printContent').innerHTML,/not a safe-to-drive determination/);
  const legacy = h.load('LEGACY');
  h.requests[2].respond(loadedCenter('LEGACY',undefined));
  await legacy;
  assert.match(h.get('jobSafetyStatus').textContent,/Safety status unavailable/);
  h.run('printEstimate(current.quickEstimates[0])');
  assert.match(h.get('printContent').innerHTML,/Safety status unavailable/);
});

test('missing safety projection on same lifecycle cannot erase an already recorded hold', async () => {
  const h = estimateCenterHarness();
  const held = h.load('HELD');
  h.requests[0].respond(loadedCenter('HELD','DO_NOT_DRIVE'));
  await held;
  const oldBackend = h.load('HELD');
  h.requests[1].respond(loadedCenter('HELD',undefined));
  await oldBackend;
  assert.match(h.get('jobSafetyStatus').textContent,/Last loaded lifecycle HELD: DO NOT DRIVE/);
  assert.match(h.get('jobSafetyStatus').textContent,/current status unavailable/);
  assert.equal(h.run('current'),null,'no commercial display or printing from incomplete refresh');
  assert.equal(h.get('docsCard').hidden,true);
});
