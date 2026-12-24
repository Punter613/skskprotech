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

function estimateCenterHarness({ secureCrypto = true, confirm = () => true } = {}) {
  const vm = require('node:vm');
  const elements = new Map(), requests = [], cards = [], alerts = [], rows = [];
  let printCount = 0, uuidCount = 0;
  function element() {
    const children = new Map();
    return {
      value: '', textContent: '', innerHTML: '', className: '', hidden: false, dataset: {}, listeners: {},
      querySelector: selector => { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); },
      querySelectorAll: () => [], appendChild() {}, addEventListener(type, fn) { this.listeners[type] = fn; }, remove() {}, scrollIntoView() {}
    };
  }
  const get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const context = vm.createContext({
    document: { getElementById: get, createElement: element, querySelectorAll: selector => selector === '.doc[data-estimate-id]' ? cards : selector === '[data-builder-item]' ? rows : [], querySelector: () => null },
    alert: msg => alerts.push(msg),
    window: { location: { search: '' }, print: () => { printCount++; }, confirm, crypto: secureCrypto ? { randomUUID: () => { uuidCount++; return '00000000-0000-4000-8000-' + String(uuidCount).padStart(12,'0'); } } : undefined },
    URLSearchParams,
    SKSKAuth: { request(url, opts) { return new Promise((resolve, reject) => {
      requests.push({ url, method: opts?.method || 'GET', body: opts?.body, respond(data, status = 200) { resolve({ ok: status < 400, status, text: async () => JSON.stringify(data) }); }, fail: reject });
    }); } }
  });
  vm.runInContext(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>', html.indexOf('<script>'))), context);
  return {
    get, requests, cards, alerts, makeRow() {const row=element();for(const sel of ['.partsCost','.laborHours','.supplies'])row.querySelector(sel).value='0';row.querySelector('.desc').value='Synthetic line';rows.push(row);return row;}, makeCard() { const card = element(); card.dataset = {estimateId:'QE-001',revision:'1'}; cards.push(card); return card; }, run: source => vm.runInContext(source, context),
    load: id => vm.runInContext(`loadLifecycle(${JSON.stringify(id)})`, context),
    printCount: () => printCount, uuidCount: () => uuidCount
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

const tick = () => new Promise(resolve => setImmediate(resolve));
async function selectCenter(h, id, disposition = 'NO_RECORDED_HOLD') {
  const pending=h.load(id);
  h.requests.at(-1).respond(loadedCenter(id,disposition));
  await pending;
  // PR-E: the builder never invents a rate; the shop enters its own.
  if(!h.get('laborRate').value)h.get('laborRate').value='65';
}
test('changing lifecycle resets revision draft and rejects stale card actions during and after lookup', async()=>{
  const h=estimateCenterHarness(), oldCard=h.makeCard();
  await selectCenter(h,'A','DO_NOT_DRIVE');
  oldCard.querySelector('.revise').listeners.click();
  const stalePresent=oldCard.querySelector('.present').listeners.click;h.cards.length=0;
  h.get('estimateTitle').value='A-only draft';h.get('laborRate').value='123';
  const pending=h.load('B');
  const hidden=h.get('builderCard').hidden;
  const during=h.requests.length;const ignored=stalePresent();await tick();
  const duringCount=h.requests.length;
  if(duringCount>during)h.requests.at(-1).respond({success:false,error:'stale pending action'},409);await ignored;
  assert.equal(duringCount,during,'prior card cannot dispatch during lookup');
  h.requests[1].respond(loadedCenter('B','NO_RECORDED_HOLD'));await pending;
  const before=h.requests.length;
  const oldAction=stalePresent();
  await tick();
  const after=h.requests.length;
  if(after>before){h.requests.at(-1).respond({success:false,error:'stale action'},409);await oldAction;}
  assert.equal(hidden,true,'prior builder hidden while selecting another lifecycle');
  assert.equal(h.run('revising'),null,'old revision cannot leak into another customer job');
  assert.equal(h.get('estimateTitle').value,'Preliminary customer estimate');
  assert.equal(h.get('laborRate').value,'','reset never invents a labor rate');
  assert.equal(after,before,'stale card cannot submit its old document id against B');
  assert.equal(h.run('current.lifecycleNumber'),'B');
});

test('late save response cannot reload or overwrite a newer pending selection',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A','DO_NOT_DRIVE');
  const save=h.get('saveEstimate').onclick();
  assert.equal(h.requests[1].url,'/api/jobs/estimate-center/A/quick');
  const pending=h.load('B');
  h.requests[1].respond({success:true,lifecycleNumber:'A',estimate:{documentNumber:'A-QE'}});
  await tick();
  const count=h.requests.length;
  if(count>3){h.requests[3].respond(loadedCenter('A','DO_NOT_DRIVE'));}
  h.requests[2].respond(loadedCenter('B','NO_RECORDED_HOLD'));
  await Promise.all([save,pending]);
  assert.equal(count,3,'late mutation must not supersede newer lookup');
  assert.equal(h.run('current.lifecycleNumber'),'B');
  assert.match(h.get('jobSafetyStatus').textContent,/Lifecycle B:/);
  assert.match(h.get('mutationStatus').textContent,/A-QE.*A/);
});

test('late create and return-visit responses are reported without replacing a newer selected job',async()=>{
  for(const action of ['createJob','createReturnVisit']){
    const h=estimateCenterHarness();await selectCenter(h,'A');
    const create=h.get(action).onclick();
    const pending=h.load('B');h.requests[2].respond(loadedCenter('B','DO_NOT_DRIVE'));await pending;
    const id=action==='createJob'?keyedJob:keyedVisit;
    h.requests[1].respond({success:true,lifecycleNumber:id,jobId:id,created:true});await tick();
    const count=h.requests.length;
    if(count>3)h.requests[3].respond(loadedCenter('NEW','NO_RECORDED_HOLD'));
    await create;
    assert.equal(count,3,action);
    assert.equal(h.run('current.lifecycleNumber'),'B',action);
    assert.match(h.get('jobSafetyStatus').textContent,/Lifecycle B: DO NOT DRIVE/);
    assert.ok(h.get('mutationStatus').textContent.includes(id));
  }
});

const keyedJob='SKSK-Q-0123456789ABCDEF0123456789ABCDEF';
const keyedVisit='SKSK-R-FEDCBA9876543210FEDCBA9876543210';
function keyedResponse(created=true){return {success:true,lifecycleNumber:keyedJob,jobId:keyedJob,created};}
function fillCreation(h){h.get('newName').value='Synthetic customer';h.get('newRequest').value='Stationary inspection';}

test('estimate-only lost acknowledgement retries exactly the original UUID and payload, including after a selection change',async()=>{
  const h=estimateCenterHarness();fillCreation(h);
  const first=h.get('createJob').onclick();
  const duplicate=h.get('createJob').onclick();
  assert.equal(h.requests.length,1);await duplicate;
  const body=JSON.parse(h.requests[0].body);
  assert.match(body.requestId||'',/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  h.requests[0].fail(new Error('Lost response'));await first;
  const selected=h.load('OTHER');h.requests[1].respond(loadedCenter('OTHER','DO_NOT_DRIVE'));await selected;
  const retry=h.get('createJob').onclick();
  assert.equal(h.requests[2].body,h.requests[0].body);assert.equal(h.uuidCount(),1);
  h.requests[2].respond(keyedResponse(false));await tick();
  h.requests[3].respond(loadedCenter(keyedJob,'NO_RECORDED_HOLD'));await retry;
  assert.match(h.get('createStatus').textContent,/SKSK-Q-/);
  const count=h.requests.length;await h.get('createJob').onclick();
  assert.equal(h.requests.length,count,'known success must not dispatch again');
});

test('changed fields cannot silently replace an unresolved estimate-only intention; explicit new request is confirmed',async()=>{
  let allow=false, confirmations=0;
  const h=estimateCenterHarness({confirm:()=>{confirmations++;return allow;}});fillCreation(h);
  const first=h.get('createJob').onclick();h.requests[0].fail(new Error('Network'));await first;
  h.get('newRequest').value='Different inspection';
  const changed=h.get('createJob').onclick();
  assert.equal(h.requests.length,1,'changed unresolved intake must not dispatch');await changed;
  h.get('newName').value='Another customer';
  h.get('startNewCreation').onclick();assert.equal(confirmations,1);
  await h.get('createJob').onclick();assert.equal(h.requests.length,1);
  allow=true;h.get('startNewCreation').onclick();assert.equal(confirmations,2);
  const next=h.get('createJob').onclick();
  assert.equal(h.requests.length,2);assert.notEqual(JSON.parse(h.requests[0].body).requestId,JSON.parse(h.requests[1].body).requestId);
  h.requests[1].respond(keyedResponse());await tick();h.requests[2].respond(loadedCenter(keyedJob));await next;
  assert.equal(h.uuidCount(),2);
});

test('valid create response remains resolved even if the following lifecycle read fails; deliberate new request works',async()=>{
  const h=estimateCenterHarness();fillCreation(h);
  const first=h.get('createJob').onclick();h.requests[0].respond(keyedResponse(),201);await tick();
  h.requests[1].fail(new Error('Lookup unavailable'));await first;
  assert.equal(h.get('createJob').disabled,true);
  const count=h.requests.length;await h.get('createJob').onclick();assert.equal(h.requests.length,count);
  h.get('startNewCreation').onclick();
  const next=h.get('createJob').onclick();assert.equal(h.requests.length,count+1);
  assert.notEqual(JSON.parse(h.requests[0].body).requestId,JSON.parse(h.requests[count].body).requestId);
  h.requests[count].fail(new Error('Stop test'));await next;
});

test('missing browser secure UUID fails closed before estimate-only dispatch',async()=>{
  const h=estimateCenterHarness({secureCrypto:false});fillCreation(h);
  const submit=h.get('createJob').onclick();assert.equal(h.requests.length,0);await submit;
  assert.match(h.get('createStatus').textContent,/secure/i);
});

test('an apparently successful legacy unkeyed response blocks automatic retry and exposes its lifecycle for reconciliation',async()=>{
  const h=estimateCenterHarness();fillCreation(h);
  const first=h.get('createJob').onclick();
  h.requests[0].respond({success:true,lifecycleNumber:'SKSK-LEGACY',jobId:'SKSK-LEGACY'},201);
  await tick();if(h.requests[1])h.requests[1].respond(loadedCenter('SKSK-LEGACY'));await first;
  const count=h.requests.length;const retry=h.get('createJob').onclick();assert.equal(h.requests.length,count);await retry;
  assert.match(h.get('createStatus').textContent,/SKSK-LEGACY/);
  assert.match(h.get('createStatus').textContent,/reconcil/i);
});

test('same-selection save dispatches once and refreshes only its captured lifecycle',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A');
  const first=h.get('saveEstimate').onclick(),duplicate=h.get('saveEstimate').onclick();
  const count=h.requests.length;
  h.requests[1].respond({success:true,lifecycleNumber:'A',estimate:{documentNumber:'A-QE'}});
  if(count>2)h.requests[2].respond({success:false,error:'duplicate'});
  await tick();
  const refresh=h.requests.find((r,i)=>i>1&&r.method==='GET');
  if(refresh)refresh.respond(loadedCenter('A','NO_RECORDED_HOLD'));
  await Promise.all([first,duplicate]);
  assert.equal(count,2,'duplicate write blocked');
  assert.equal(refresh?.url,'/api/jobs/estimate-center/A');
  assert.equal(h.run('current.lifecycleNumber'),'A');
});


test('document actions use captured lifecycle and revision, and old results cannot alter a new selection',async()=>{
  for(const action of ['saveDecisions','present']){
    const h=estimateCenterHarness(),card=h.makeCard();
    await selectCenter(h,'A','DO_NOT_DRIVE');
    const click=card.querySelector('.'+action).listeners.click;
    const pending=click();
    assert.equal(h.requests[1].url,'/api/jobs/estimate-center/A/quick/QE-001/1/'+(action==='present'?'present':'decisions'));
    if(action==='saveDecisions')assert.deepEqual(JSON.parse(h.requests[1].body),{decisions:[]});
    h.cards.length=0;
    await selectCenter(h,'B','NO_RECORDED_HOLD');
    h.requests[1].respond({success:true,lifecycleNumber:'A',estimate:{documentNumber:'A-QE'}});
    await pending;
    assert.equal(h.requests.length,3);
    assert.equal(h.run('current.lifecycleNumber'),'B');
    assert.match(h.get('mutationStatus').textContent,/A-QE.*A.*selection unchanged/);
    await click();
    assert.equal(h.requests.length,3);
  }
});

test('mismatched mutation response does not refresh any lifecycle; scoped failure is visible',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A','DO_NOT_DRIVE');
  const save=h.get('saveEstimate').onclick();
  h.requests[1].respond({success:true,lifecycleNumber:'OTHER',estimate:{documentNumber:'OTHER-QE'}});
  await save;
  assert.equal(h.requests.length,2);
  assert.equal(h.run('current.lifecycleNumber'),'A');
  assert.match(h.get('mutationStatus').textContent,/Save estimate for A: Invalid estimate mutation response/);
  assert.match(h.get('jobSafetyStatus').textContent,/Lifecycle A: DO NOT DRIVE/);
  assert.equal(h.get('saveEstimate').disabled,false);
});

test('print refuses a document from the previously loaded lifecycle even after new lookup completes',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A','DO_NOT_DRIVE');
  h.run('globalThis.oldEstimate=current.quickEstimates[0];globalThis.oldInvoice=current.invoice');
  await selectCenter(h,'B','NO_RECORDED_HOLD');
  h.run('printEstimate(oldEstimate);printFinalInvoice(oldInvoice)');
  assert.equal(h.printCount(),0);
  h.run('printEstimate(current.quickEstimates[0]);printFinalInvoice(current.invoice)');
  assert.equal(h.printCount(),2);
});

test('invalid UI money is rejected before POST, with explicit field feedback',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A');
  const row=h.makeRow();
  for(const [field,value,pattern] of [
    [h.get('laborRate'),'bad',/labor rate/i],[h.get('taxRate'),'101',/tax rate/i],
    [row.querySelector('.partsCost'),'-1',/parts cost/i],[row.querySelector('.laborHours'),'',/labor hours/i],
    [row.querySelector('.supplies'),'0x10',/supplies/i]
  ]){
    const old=field.value;field.value=value;
    const count=h.requests.length;const pending=h.get('saveEstimate').onclick();await tick();
    const after=h.requests.length;
    if(after>count)h.requests.at(-1).respond({success:false,error:'invalid'},409);
    await pending;
    assert.equal(after,count,'invalid input must not POST');
    assert.match(h.get('builderStatus').textContent,pattern);
    field.value=old;
  }
});
test('builder preserves explicit zero labor, 100 percent tax and valid numeric line inputs',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A');
  const row=h.makeRow();h.get('laborRate').value='0';h.get('taxRate').value='100';
  row.querySelector('.partsCost').value='1.005';row.querySelector('.laborHours').value='2.5';
  const save=h.get('saveEstimate').onclick();const body=JSON.parse(h.requests[1].body);
  assert.equal(body.laborRate,0);assert.equal(body.taxRate,100);
  assert.equal(body.workItems[0].laborRate,0);assert.equal(body.workItems[0].partsCost,1.005);
  assert.equal(body.workItems[0].laborHours,2.5);
  h.requests[1].respond({success:true,lifecycleNumber:'A',estimate:{documentNumber:'A-QE'}});await tick();
  h.requests[2].respond(loadedCenter('A','NO_RECORDED_HOLD'));await save;
});


test('DOT-FIN-01: invoice rail honors server eligibility and prints canonical line cents under hold', async () => {
  const h = estimateCenterHarness();
  const data = loadedCenter('HELD', 'DO_NOT_DRIVE');
  data.jobStatus = 'TESTING';
  data.invoice = null;
  data.workOrderDocuments[0].workItems = [{ state: 'COMPLETED' }];
  data.finalInvoiceEligible = false;
  const pending = h.load('HELD');
  h.requests[0].respond(data);
  await pending;
  assert.doesNotMatch(h.get('commercialInvoice').className, /active|done/);
  h.run("updateCommercialRail({...current, finalInvoiceEligible:true})");
  assert.match(h.get('commercialInvoice').className, /active/);
  h.run("updateCommercialRail({...current,finalInvoiceEligible:true,workOrderDocuments:[{workItems:[{state:'COMPLETED'},{state:'BLOCKED'}]}]})");
  assert.doesNotMatch(h.get('commercialInvoice').className, /active|done/);
  h.run("updateCommercialRail({...current, finalInvoiceEligible:undefined})");
  assert.doesNotMatch(h.get('commercialInvoice').className, /active|done/);
  const finalized = loadedCenter('HELD', 'DO_NOT_DRIVE');
  finalized.jobStatus = 'TESTING';
  finalized.finalInvoiceEligible = false;
  finalized.invoice.total = 37.54;
  finalized.invoice.lineItems = [{ description: 'Stationary inspection', sourceWorkOrderId: 'WO-1', pricingSnapshot: { total: 37.54 } }];
  const reload = h.load('HELD');
  h.requests[1].respond(finalized);
  await reload;
  assert.match(h.get('commercialInvoice').className, /done/);
  assert.match(h.get('docs').innerHTML, /\$37\.54/);
  assert.doesNotMatch(h.get('docs').innerHTML, /\$0\.00<\/b>/);
  h.run('printFinalInvoice(current.invoice)');
  assert.match(h.get('printContent').innerHTML, /DO NOT DRIVE/);
  assert.match(h.get('printContent').innerHTML, /<td>\$37\.54<\/td>/);
  assert.match(h.get('printContent').innerHTML, /Final total:<\/b> \$37\.54/);
});


test('B3 revision builder retains row identity and heterogeneous rates when removing and adding rows', () => {
  const h = estimateCenterHarness();
  const appended = [];
  h.get('builderItems').appendChild = row => appended.push(row);
  h.run("loadBuilderFromEstimate({estimateId:'QE-001',revision:4,basis:'CUSTOMER_REQUEST',title:'Quote',workItems:[{itemId:'LI-001',laborRate:80,taxRate:0},{itemId:'LI-002',laborRate:120,taxRate:7.5}]})");
  assert.deepEqual(appended.map(row => row.dataset.itemId), ['LI-001', 'LI-002']);
  assert.match(appended[0].innerHTML, /class="taxRateOverride"[^>]*value="0"/);
  assert.match(appended[1].innerHTML, /class="laborRateOverride"[^>]*value="120"/);
  assert.match(appended[1].innerHTML, /class="taxRateOverride"[^>]*value="7.5"/);
  h.run('addBuilderItem()');
  assert.equal(appended[2].dataset.itemId, undefined);
  // These rows represent the exact two surviving/added DOM nodes, not indices
  // in the original estimate. Blank override fields use the current defaults.
  const retained = h.makeRow(), added = h.makeRow();
  retained.dataset.itemId = 'LI-002';
  retained.querySelector('.desc').value = 'Retained line';
  retained.querySelector('.laborRateOverride').value = '120';
  retained.querySelector('.taxRateOverride').value = '7.5';
  added.querySelector('.desc').value = 'New line';
  h.get('laborRate').value = '65';
  h.get('taxRate').value = '0';
  h.run("revising={revision:4,workItems:[{itemId:'LI-001',laborRate:80,taxRate:0},{itemId:'LI-002',laborRate:120,taxRate:7.5}]}");
  const body = JSON.parse(h.run('JSON.stringify(builderPayload())'));
  assert.equal(body.baseRevision, 4);
  assert.equal(body.workItems[0].itemId, 'LI-002');
  assert.equal(body.workItems[0].laborRate, 120);
  assert.equal(body.workItems[0].taxRate, 7.5);
  assert.equal(body.workItems[1].itemId, undefined);
  assert.equal(body.workItems[1].laborRate, 65);
  assert.equal(body.workItems[1].taxRate, 0);
  retained.querySelector('.laborRateOverride').value = '0';
  assert.equal(h.run('builderPayload().workItems[0].laborRate'), 0);
  retained.querySelector('.taxRateOverride').value = '101';
  assert.throws(() => h.run('builderPayload()'), /work item 1 tax rate/i);
});

test('B3 verified revision builder submits document-only changes and resets to ordinary quote mode', () => {
  const h = estimateCenterHarness();
  h.run("loadBuilderFromEstimate({estimateId:'QE-001',revision:2,basis:'VERIFIED_REPAIR',sourceVerifiedEstimateFingerprint:'fixture',title:'Verified quote',totals:{identified:450},workItems:[{itemId:'LI-001',laborRate:100,taxRate:0,laborCost:250,estimatedTotal:450}]})");
  assert.equal(h.get('builderItems').hidden, true);
  assert.equal(h.get('addItem').hidden, true);
  assert.equal(h.get('basis').disabled, true);
  assert.equal(h.get('laborRate').disabled, true);
  assert.equal(h.get('taxRate').disabled, true);
  h.get('estimateTitle').value = 'Reissued quote';
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(builderPayload())')), { baseRevision: 2, title: 'Reissued quote' });
  assert.match(h.get('builderStatus').textContent, /verified.*price.*450\.00/i);
  assert.equal(h.get('basis').value, 'VERIFIED_REPAIR');
  h.run('resetBuilder()');
  assert.equal(h.get('builderItems').hidden, false);
  assert.equal(h.get('addItem').hidden, false);
  assert.equal(h.get('basis').disabled, false);
  assert.equal(h.get('laborRate').disabled, false);
  assert.equal(h.get('taxRate').disabled, false);
  assert.equal(h.get('basis').value, 'CUSTOMER_REQUEST');
});

test('SAF-001C an explicitly contradictory same-lifecycle no-hold refresh is not safety clearance', async () => {
  const h=estimateCenterHarness();
  const loaded=h.load('HELD');h.requests[0].respond(loadedCenter('HELD','DO_NOT_DRIVE'));await loaded;
  const refresh=h.load('HELD');h.requests[1].respond(loadedCenter('HELD','NO_RECORDED_HOLD'));await refresh;
  assert.match(h.get('jobSafetyStatus').textContent,/Last loaded lifecycle HELD: DO NOT DRIVE/);
  assert.match(h.get('jobSafetyStatus').textContent,/current status unavailable/);
  assert.equal(h.run('current'),null);
  assert.equal(h.get('docsCard').hidden,true);
  assert.equal(h.get('printContent').innerHTML,'');
  assert.equal(h.printCount(),0);
  const restored=h.load('HELD');h.requests[2].respond(loadedCenter('HELD','DO_NOT_DRIVE'));await restored;
  assert.equal(h.run('current.lifecycleNumber'),'HELD');
  h.run('printEstimate(current.quickEstimates[0])');
  assert.match(h.get('printContent').innerHTML,/DO NOT DRIVE/);
});

test('SAF-001C a failed distinct-lifecycle lookup retains only the last selected held record as stale', async () => {
  const h=estimateCenterHarness();
  const loaded=h.load('HELD');h.requests[0].respond(loadedCenter('HELD','DO_NOT_DRIVE'));await loaded;
  const missing=h.load('OTHER');h.requests[1].respond({success:false,error:'Not found'},404);await missing;
  assert.match(h.get('jobSafetyStatus').textContent,/Last loaded lifecycle HELD: DO NOT DRIVE/);
  assert.match(h.get('jobSafetyStatus').textContent,/current status unavailable/);
  assert.equal(h.run('current'),null);
  assert.equal(h.get('docsCard').hidden,true);
  const next=h.load('OTHER');h.requests[2].respond(loadedCenter('OTHER','NO_RECORDED_HOLD'));await next;
  assert.match(h.get('jobSafetyStatus').textContent,/Lifecycle OTHER: No safety hold is recorded/);
  assert.match(h.get('jobSafetyStatus').textContent,/not a safe-to-drive determination/);
  assert.doesNotMatch(h.get('jobSafetyStatus').textContent,/HELD|DO NOT DRIVE/);
});

test('return-visit positive hold acknowledgement survives failed child readback',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A','NO_RECORDED_HOLD');
  const pending=h.get('createReturnVisit').onclick();
  h.requests[1].respond({success:true,created:true,lifecycleNumber:keyedVisit,jobId:keyedVisit,safetyDisposition:'DO_NOT_DRIVE'});
  await tick();
  assert.equal(h.requests[2].url,'/api/jobs/estimate-center/'+keyedVisit);
  assert.match(h.get('jobSafetyStatus').textContent,new RegExp('Lifecycle '+keyedVisit+': DO NOT DRIVE','i'));
  h.requests[2].respond({success:false,error:'lookup failed'},503);
  await pending;
  assert.match(h.get('jobSafetyStatus').textContent,new RegExp('Lifecycle '+keyedVisit+': DO NOT DRIVE','i'));
  assert.equal(h.get('docsCard').hidden,true);
  assert.equal(h.get('builderCard').hidden,true);
});

test('return-visit contradictory acknowledgement cannot remove a known parent hold',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A','DO_NOT_DRIVE');
  const pending=h.get('createReturnVisit').onclick();
  h.requests[1].respond({success:true,created:true,lifecycleNumber:keyedVisit,jobId:keyedVisit,safetyDisposition:'NO_RECORDED_HOLD'});
  await pending;
  assert.equal(h.requests.length,2);
  assert.equal(h.run('current.lifecycleNumber'),'A');
  assert.match(h.get('jobSafetyStatus').textContent,/Lifecycle A: DO NOT DRIVE/);
  assert.match(h.get('mutationStatus').textContent,/safety status inconsistent/);
});


test('B1: invoice integrity failure suppresses invoice display and printing without hiding the hold', async () => {
  const h = estimateCenterHarness();
  const pending = h.load('HELD');
  const data = loadedCenter('HELD', 'DO_NOT_DRIVE');
  // Defensive UI check even if an inconsistent response includes a document.
  data.invoiceIntegrityError = 'FINAL_INVOICE_INTEGRITY_FAILED';
  data.finalInvoiceEligible = false;
  h.requests[0].respond(data);
  await pending;
  assert.match(h.get('jobSafetyStatus').textContent, /DO NOT DRIVE/);
  assert.match(h.get('docs').innerHTML, /Invoice integrity check failed/);
  assert.doesNotMatch(h.get('docs').innerHTML, /printFinal|FI-1/);
  assert.doesNotMatch(h.get('commercialInvoice').className, /done|active/);
  h.run('printFinalInvoice(current.invoice)');
  assert.equal(h.printCount(), 0);
});

// B1 Estimate Center return-visit retry boundary (#369).
function visitResponse(created=true,disposition='NO_RECORDED_HOLD'){return {success:true,created,lifecycleNumber:keyedVisit,jobId:keyedVisit,...(disposition==='MISSING'?{}:{safetyDisposition:disposition})};}
const RV_PATH=id=>'/api/jobs/estimate-center/'+id+'/return-visit';

test('return-visit lost acknowledgement retries the exact original UUID and body for the same parent, even after a reload',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A');
  const first=h.get('createReturnVisit').onclick();
  const duplicate=h.get('createReturnVisit').onclick();
  assert.equal(h.requests.length,2,'single flight');await duplicate;
  assert.equal(h.requests[1].url,RV_PATH('A'));
  const body=JSON.parse(h.requests[1].body);
  assert.match(body.requestId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  h.requests[1].fail(new Error('Lost response'));await first;
  assert.equal(h.get('createReturnVisit').textContent,'🔁 Retry Same Return Visit');
  const reload=h.load('A');const data=loadedCenter('A','NO_RECORDED_HOLD');data.vehicle={mileage:99999};h.requests[2].respond(data);await reload;
  const retry=h.get('createReturnVisit').onclick();
  assert.equal(h.requests[3].url,RV_PATH('A'));
  assert.equal(h.requests[3].body,h.requests[1].body,'original submission preserved');
  assert.equal(h.uuidCount(),1);
  h.requests[3].respond(visitResponse(false));await tick();
  h.requests[4].respond(loadedCenter(keyedVisit,'NO_RECORDED_HOLD'));await retry;
  assert.match(h.get('returnVisitStatus').textContent,new RegExp('^Recovered existing return visit '+keyedVisit));
  assert.match(h.get('mutationStatus').textContent,/Prior lifecycle A remains unchanged/);
  assert.equal(h.get('createReturnVisit').disabled,true,'known success cannot dispatch again');
  const count=h.requests.length;await h.get('createReturnVisit').onclick();
  assert.equal(h.requests.length,count);
  h.get('startNewReturnVisit').onclick();
  assert.equal(h.get('createReturnVisit').disabled,false,'confirmed intention ends without a dialog');
});

test('an unresolved return visit for one parent blocks another parent until explicitly confirmed',async()=>{
  let allow=false,asks=0;
  const h=estimateCenterHarness({confirm:()=>{asks++;return allow}});await selectCenter(h,'A');
  const first=h.get('createReturnVisit').onclick();
  h.requests[1].respond({success:false,error:'Return-visit storage is unavailable',code:'PERSISTENCE_WRITE_FAILED'},503);await first;
  await selectCenter(h,'B');
  const count=h.requests.length;
  await h.get('createReturnVisit').onclick();
  assert.equal(h.requests.length,count,'no creation for another parent while one may exist');
  assert.match(h.get('returnVisitStatus').textContent,/A return visit for A may already exist/);
  h.get('startNewReturnVisit').onclick();
  assert.equal(asks,1);
  assert.equal(h.get('startNewReturnVisit').hidden,false,'declined confirmation keeps the intention');
  allow=true;h.get('startNewReturnVisit').onclick();
  assert.equal(h.get('startNewReturnVisit').hidden,true);
  const next=h.get('createReturnVisit').onclick();
  assert.equal(h.requests.at(-1).url,RV_PATH('B'));
  assert.notEqual(JSON.parse(h.requests.at(-1).body).requestId,JSON.parse(h.requests[1].body).requestId);
  h.requests.at(-1).respond(visitResponse(true));await tick();
  h.requests.at(-1).respond(loadedCenter(keyedVisit,'NO_RECORDED_HOLD'));await next;
});

test('a legacy return-visit identity is not evidence of keyed creation and blocks another attempt',async()=>{
  const h=estimateCenterHarness();await selectCenter(h,'A');
  const pending=h.get('createReturnVisit').onclick();
  h.requests[1].respond({success:true,lifecycleNumber:'SKSK-20261221-ABC123',jobId:'SKSK-20261221-ABC123',safetyDisposition:'NO_RECORDED_HOLD'});await pending;
  assert.equal(h.requests.length,2);
  assert.match(h.get('returnVisitStatus').textContent,/did not confirm retry-safe return-visit creation/);
  assert.equal(h.get('createReturnVisit').disabled,true);
});

test('a keyed return-visit replay with a missing disposition is a hold, and a replayed hold shows DO NOT DRIVE',async()=>{
  for(const disposition of ['MISSING','DO_NOT_DRIVE','SOMETHING_ELSE']){
    const h=estimateCenterHarness();await selectCenter(h,'A','NO_RECORDED_HOLD');
    const pending=h.get('createReturnVisit').onclick();
    h.requests[1].respond(visitResponse(false,disposition));await tick();
    assert.match(h.get('jobSafetyStatus').textContent,new RegExp('Lifecycle '+keyedVisit+': DO NOT DRIVE'),String(disposition));
    h.requests[2].respond({success:false,error:'lookup failed'},503);await pending;
    assert.match(h.get('jobSafetyStatus').textContent,new RegExp('Last loaded lifecycle '+keyedVisit+': DO NOT DRIVE'));
  }
});

test('return-visit intention never reaches browser storage',()=>{
  const script=html.slice(html.indexOf('<script>')+8,html.indexOf('</script>',html.indexOf('<script>')));
  assert.doesNotMatch(script,/(?:localStorage|sessionStorage)[^;]*(?:returnVisitIntent|requestId)/);
});
