'use strict';
// Stored/reflected XSS guard for the shop UI (index, fleet, lifecycle, public/js).
// Server- and AI-derived text must never reach an HTML sink unescaped, and
// links built from server data must be absolute http(s) only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const SKSKEscape = require('../public/js/sksk-escape.js');
const { lintSource } = require('./helpers/html.sink.lint.js');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const inlineScripts = html => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n;\n');
const flush = () => new Promise(resolve => setImmediate(resolve));

const IMG = '<img src=x onerror=alert(1)>';
const BREAKOUT = '"><script>alert(2)</script>';
const PAYLOADS = [IMG, BREAKOUT];

function decodeEntities(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&middot;/g, '·').replace(/&amp;/g, '&');
}

// Asserts that the HTML contains only the template's own markup: every tag is
// in the expected set, every attribute is an expected (non-event) attribute,
// and each payload appears literally in the visible text.
function assertNoInjection(html, { tags, attrs = ['class', 'style', 'id', 'type', 'value', 'placeholder', 'colspan', 'href', 'target', 'rel', 'for', 'disabled'], literals = PAYLOADS }) {
  assert.equal(typeof html, 'string');
  assert.doesNotMatch(html, /<\s*(script|img|svg|iframe|object|embed)\b/i, 'payload must not create elements');
  const tagRe = /<\s*(\/?)\s*([a-zA-Z][\w-]*)([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(html))) {
    const name = m[2].toLowerCase();
    assert.ok(tags.includes(name), `unexpected element <${name}>`);
    if (m[1]) continue;
    const attrRe = /([^\s=/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g;
    let a;
    while ((a = attrRe.exec(m[3]))) {
      const attr = a[1].toLowerCase();
      assert.ok(!attr.startsWith('on'), `event handler attribute injected: ${attr}`);
      assert.ok(attrs.includes(attr), `unexpected attribute ${attr} on <${name}>`);
    }
  }
  const text = decodeEntities(html.replace(/<[^>]*>/g, ''));
  for (const literal of literals) assert.ok(text.includes(literal), `payload must be shown literally: ${literal}`);
}

// ── shared helper ─────────────────────────────────────────────────────────────
test('escapeHtml escapes & < > " \' and stringifies nullish safely', () => {
  assert.equal(SKSKEscape.escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
  assert.equal(SKSKEscape.escapeHtml(null), '');
  assert.equal(SKSKEscape.escapeHtml(undefined), '');
  assert.equal(SKSKEscape.escapeHtml(0), '0');
  assert.equal(SKSKEscape.escapeHtml(IMG), '&lt;img src=x onerror=alert(1)&gt;');
});

test('safeHttpUrl allows only absolute http(s) URLs (javascript:, data:, relative are dropped)', () => {
  for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', '  javascript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', 'file:///etc/passwd', '/relative/path', '//evil.example/x', 'not a url', '', null, undefined, {}]) {
    assert.equal(SKSKEscape.safeHttpUrl(bad), '', `must reject ${String(bad)}`);
  }
  assert.equal(SKSKEscape.safeHttpUrl('https://example.com/manual?a=1&b=2'), 'https://example.com/manual?a=1&b=2');
  assert.equal(SKSKEscape.safeHttpUrl(' http://example.com/x '), 'http://example.com/x');
});

test('every page that renders server text loads the shared helper before its inline script', () => {
  for (const file of ['public/index.html', 'public/fleet.html', 'public/lifecycle.html']) {
    const html = read(file);
    const helper = html.indexOf('<script src="/js/sksk-escape.js"></script>');
    assert.ok(helper >= 0, `${file} must load /js/sksk-escape.js`);
    assert.ok(helper < html.indexOf('<script>'), `${file} must load the helper before inline scripts`);
  }
  const index = read('public/index.html');
  assert.ok(index.indexOf('/js/sksk-escape.js') < index.indexOf('/js/diag-estimate-lifecycle.js'));
});

// ── index.html renderDiagnose / renderEstimate ────────────────────────────────
function indexRenderers() {
  const html = read('public/index.html');
  const start = html.indexOf('// ── RENDER ESTIMATE RESULT ──');
  const end = html.indexOf('// ── ESTIMATE ──', start);
  assert.ok(start >= 0 && end > start, 'render helpers must exist in index.html');
  const cards = { estimateResult: { className: '', innerHTML: '' }, diagnoseResult: { className: '', innerHTML: '' } };
  const ctx = { document: { getElementById: id => cards[id] || null }, escapeHtml: SKSKEscape.escapeHtml, SKSKLikelihood: require('../public/js/sksk-likelihood.js') };
  vm.runInNewContext(html.slice(start, end) + ';globalThis.api={renderDiagnose,renderEstimate};', ctx);
  return { cards, api: ctx.api };
}

const RESULT_TAGS = ['div', 'span'];

test('index renderDiagnose shows hostile AI/server text literally with no element or attribute injection', () => {
  const { cards, api } = indexRenderers();
  const hostile = PAYLOADS.join(' ');
  api.renderDiagnose({
    urgency: `soon" onmouseover="alert(3)`,
    safetyRisk: true,
    primaryCause: hostile,
    secondaryCauses: [IMG, BREAKOUT],
    codeExplanations: { [IMG]: BREAKOUT },
    probability: [{ cause: IMG, likelihood: `50%"><script>alert(4)</script>` }],
    knownIssues: [IMG, BREAKOUT],
    repairSteps: [BREAKOUT],
    proTips: [IMG],
    recommendedTests: [IMG, BREAKOUT],
    additionalChecks: [BREAKOUT],
    estimatedRepairTime: IMG,
    notes: hostile
  });
  const html = cards.diagnoseResult.innerHTML;
  assertNoInjection(html, { tags: RESULT_TAGS });
  assert.match(html, /class="result-badge badge-soononmouseoveralert3"/, 'urgency is reduced to a CSS token');
  assert.match(html, /style="width:0%"/, 'non-numeric likelihood cannot break out of the style attribute');
  assert.match(html, /🎯<\/span> Primary Cause<\/div>\s*<div class="result-text">&lt;img src=x onerror=alert\(1\)&gt; &quot;&gt;&lt;script&gt;/);
  assert.match(html, /SAFETY RISK/);
  assert.match(html, /Confirm With These Tests/);
  assert.match(html, /Known Issues — Watch For/);
});

test('index renderDiagnose keeps the normal visual structure for benign data', () => {
  const { cards, api } = indexRenderers();
  api.renderDiagnose({ urgency: 'Immediate', primaryCause: 'Ignition coil cyl 3', secondaryCauses: ['Plug wear'], probability: [{ cause: 'Coil', likelihood: 72 }], recommendedTests: ['Swap coil 3 with 1'], estimatedRepairTime: '1 hr' });
  const html = cards.diagnoseResult.innerHTML;
  assert.match(html, /<span class="result-badge badge-immediate">IMMEDIATE<\/span>/);
  assert.match(html, /<div class="result-text">Ignition coil cyl 3<\/div>/);
  // Ruling 8: an estimated likelihood always carries the shared wording.
  assert.match(html, /<span>Coil<\/span><span>72% likelihood without verified test<\/span>/);
  assert.match(html, /style="width:72%"/);
  assert.match(html, /<div class="list-item"><span class="li-icon">→<\/span>Swap coil 3 with 1<\/div>/);
  assert.match(html, /Est\. repair time: 1 hr<\/div>/);
  assert.equal(cards.diagnoseResult.className, 'result-card visible success');
});

test('index renderEstimate escapes every server/AI field', () => {
  const { cards, api } = indexRenderers();
  api.renderEstimate({
    priority: BREAKOUT, diagnosis: IMG, laborCost: BREAKOUT, partsCost: IMG, total: BREAKOUT,
    repairs: [IMG], probability: [{ cause: BREAKOUT, likelihood: 140 }], knownIssues: [IMG, BREAKOUT],
    repairSteps: [IMG], proTips: [BREAKOUT], additionalChecks: [IMG], notes: BREAKOUT
  });
  const html = cards.estimateResult.innerHTML;
  assertNoInjection(html, { tags: RESULT_TAGS });
  assert.match(html, /style="width:100%"/, 'likelihood is clamped');
  api.renderEstimate({ priority: 'High', diagnosis: 'Brake pads', laborCost: 120, partsCost: 80, total: 200 });
  assert.match(cards.estimateResult.innerHTML, /<span class="result-badge badge-high">HIGH PRIORITY<\/span>/);
  assert.match(cards.estimateResult.innerHTML, /<div class="money-val">\$200<\/div>/);
});

// ── public/js/diag-estimate-lifecycle.js (the live Diagnose handler on index) ──
function diagLifecycleHarness(diagnoseResponse) {
  const elements = new Map();
  const body = { children: [], appendChild(child) { this.children.push(child); } };
  const card = { className: '', innerHTML: '', textContent: '', querySelector: sel => (sel === '.result-body' ? body : null), scrollIntoView() {} };
  elements.set('diagnoseResult', card);
  elements.set('estimateResult', { className: '', innerHTML: '', scrollIntoView() {} });
  elements.set('diagSymptoms', { value: '', dataset: {} });
  let clickHandler = null;
  const document = {
    getElementById: id => elements.get(id) || null,
    createElement: () => ({ id: '', className: '', innerHTML: '', remove() {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => { if (type === 'click') clickHandler = fn; }
  };
  const store = new Map();
  const ctx = {
    crypto: { randomUUID: () => require('node:crypto').randomUUID() },
    window: { SKSKEscape },
    document,
    sessionStorage: { setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k), getItem: k => store.get(k) || null },
    API_BASE: '',
    fetchWithTimeout: async url => ({ url, ok: !url.endsWith('/api/diagnose') || !diagnoseResponse.error, status: diagnoseResponse.error ? 500 : 200 }),
    readBody: async res => (res.url.endsWith('/api/diagnose') ? diagnoseResponse : {}),
    setLoading() {}, splitLines: v => String(v || '').split('\n').filter(Boolean), splitList: v => String(v || '').split(',').filter(Boolean),
    activeVehicleForVin: () => ({}), translateCustomerSpeak: async () => {}, renderDiagnose() {}, renderEstimate() {}
  };
  vm.runInNewContext(read('public/js/diag-estimate-lifecycle.js'), ctx);
  assert.equal(typeof clickHandler, 'function');
  const button = {};
  return {
    card, body,
    async clickDiagnose() {
      clickHandler({ target: { closest: sel => (sel === '#btnDiagnose' ? button : null) }, preventDefault() {}, stopImmediatePropagation() {} });
      for (let i = 0; i < 5; i++) await flush();
    }
  };
}

test('diagnosis verification panel escapes job id and suggested test (attribute + text context)', async () => {
  const h = diagLifecycleHarness({ jobId: BREAKOUT, result: { recommendedTests: [IMG + BREAKOUT] } });
  await h.clickDiagnose();
  assert.equal(h.body.children.length, 1, 'verification panel appended');
  const html = h.body.children[0].innerHTML;
  assertNoInjection(html, { tags: ['div', 'span', 'label', 'input', 'textarea', 'button'], literals: [BREAKOUT] });
  const value = html.match(/<input id="skskTestName" type="text" value="([^"]*)"/);
  assert.ok(value, 'suggested test stays inside the value attribute');
  assert.equal(decodeEntities(value[1]), IMG + BREAKOUT);
});

test('diagnosis error card shows hostile server error text literally', async () => {
  const h = diagLifecycleHarness({ error: IMG + ' ' + BREAKOUT });
  await h.clickDiagnose();
  assert.equal(h.card.className, 'result-card visible error');
  assertNoInjection(h.card.innerHTML, { tags: ['div'] });
});

// ── fleet.html roster (audit SEC-06) ──────────────────────────────────────────
async function fleetHarness(request) {
  const els = new Map();
  const el = id => { if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', className: '', disabled: false, addEventListener() {} }); return els.get(id); };
  const ctx = {
    window: { location: { hostname: 'shop.example', origin: 'https://shop.example' }, SKSKEscape },
    document: { getElementById: el },
    SKSKAuth: { request }
  };
  vm.runInNewContext(inlineScripts(read('public/fleet.html')), ctx);
  for (let i = 0; i < 5; i++) await flush();
  return el;
}

test('fleet roster escapes VIN, model, status and forecast text from the server', async () => {
  const el = await fleetHarness(async () => ({
    ok: true,
    json: async () => ({ roster: [{ vin: IMG, year_make_model: BREAKOUT, mileage: BREAKOUT, status: `healthy ${IMG}`, next_predicted_failure: { primary_risk_component: BREAKOUT, predicted_failure_window: IMG } }] })
  }));
  const html = el('rosterBody').innerHTML;
  assertNoInjection(html, { tags: ['tr', 'td', 'strong', 'span'] });
  assert.match(html, /<span class="badge badge--ok">/);
});

test('fleet roster error message is escaped', async () => {
  const el = await fleetHarness(async () => { throw new Error(IMG + BREAKOUT); });
  assertNoInjection(el('rosterBody').innerHTML, { tags: ['tr', 'td'] });
});

// ── lifecycle.html Quick Ask service-manual links ─────────────────────────────
test('lifecycle Quick Ask drops javascript:, data: and relative manual URLs and escapes hostile text', async () => {
  const html = read('public/lifecycle.html');
  const line = html.split('\n').find(l => l.startsWith("$('quickAsk').onclick="));
  assert.ok(line, 'quick ask handler must exist');
  const els = new Map();
  const $ = id => { if (!els.has(id)) els.set(id, { value: '', innerHTML: '', textContent: '', dataset: {} }); return els.get(id); };
  $('quickQuestion').value = 'misfire';
  const ctx = {
    $, esc: SKSKEscape.escapeHtml, safeHttpUrl: SKSKEscape.safeHttpUrl, vehicleEpoch: 0, lastDiagnosis: null,
    vehicleIdentityKey: () => 'k', handleVehicleIdentityChange() {}, translatedSymptomContext: () => ({ translation: '', keywords: [] }), verifiedDtcContext: () => '', showWorkspace() {},
    post: async () => ({
      warnings: ['scan bound reached ' + IMG],
      commonConfirmedRepairs: [{ cause: BREAKOUT, observedRepairShare: 0.5, confirmedCases: 2, sampleSize: 4, evidenceStrength: IMG }],
      repairDiagnosisEvidence: [
        { title: IMG, url: 'javascript:alert(1)' },
        { title: 'data', url: 'data:text/html,<script>alert(1)</script>' },
        { title: 'relative', url: '/manual/1' },
        { title: 'spaced', url: ' JaVaScRiPt:alert(1)' },
        { title: 'good', url: 'https://manuals.example/a?x=1&y="2"', matchedKeywords: BREAKOUT, headings: IMG, relevanceExplanation: BREAKOUT, applicability: { explanation: IMG }, snippet: BREAKOUT }
      ],
      publishedEvidence: [{ bulletin_number: IMG, bulletin_date: BREAKOUT, subject: IMG, body_text: BREAKOUT }]
    })
  };
  vm.runInNewContext(line, ctx);
  await $('quickAsk').onclick();
  const out = $('quickAskOut').innerHTML;
  assertNoInjection(out, { tags: ['div', 'b', 'br', 'span', 'h3', 'p', 'a', 'strong'] });
  assert.doesNotMatch(out, /javascript:/i);
  assert.doesNotMatch(out, /data:text/i);
  assert.match(out, /Why relevant:/);
  const links = [...out.matchAll(/<a href="([^"]*)"/g)].map(m => decodeEntities(m[1]));
  assert.deepEqual(links, ['https://manuals.example/a?x=1&y=%222%22'], 'only the absolute https link survives');
});

// ── static guard: no unescaped value reaches an HTML sink ─────────────────────
const LINT_TARGETS = {
  'public/index.html': {},
  'public/fleet.html': {},
  'public/lifecycle.html': {
    // TagStatus.render(lastDiagnosis, esc) escapes every server field
    // (tests/tag.status.ui.test.js 'server-provided strings are escaped');
    // its fallback is a literal object.
    allow: { 'tagView.html': true }
  },
  'public/js/atomic-evidence-ui.js': {
    // Global from lifecycle.html, only ever assigned 1 or Math.max(1, Number(...)).
    numeric: ['currentDiagnosisRevision'],
    // Re-assigns the element's own current content unchanged.
    allow: { "document.getElementById('testOut').innerHTML": true }
  }
};
for (const f of fs.readdirSync(path.join(root, 'public/js'))) if (f.endsWith('.js') && !LINT_TARGETS[`public/js/${f}`]) LINT_TARGETS[`public/js/${f}`] = {};

function sourceFor(file) {
  const raw = read(file);
  return file.endsWith('.html') ? inlineScripts(raw) : raw;
}

test('static guard: every innerHTML/outerHTML/insertAdjacentHTML/document.write value is a literal or escaped', () => {
  let total = 0;
  const problems = [];
  for (const [file, opts] of Object.entries(LINT_TARGETS)) {
    const { sinks, problems: p } = lintSource(sourceFor(file), opts);
    total += sinks.length;
    problems.push(...p.map(x => `${file} ${x}`));
  }
  assert.ok(total >= 30, `expected to inspect the known HTML sinks, saw ${total}`);
  assert.deepEqual(problems, [], 'unescaped value reaches an HTML sink; wrap it in escapeHtml(...)');
});

test('static guard catches the unsafe patterns it is meant to catch', () => {
  const cases = [
    'el.innerHTML = `<div>${r.primaryCause}</div>`;',
    "el.innerHTML = '<b>' + data.name + '</b>';",
    'el.innerHTML = list.map(x => `<li>${x}</li>`).join("");',
    'el.innerHTML = `<p>${err.message || "failed"}</p>`;',
    'el.innerHTML = `<p>${ok ? r.notes : ""}</p>`;',
    'const frag = `<i>${raw}</i>`; el.innerHTML = `<p>${frag}</p>`;',
    'function badge(s){return `<span>${s}</span>`} el.innerHTML = badge(x);',
    'el.insertAdjacentHTML("beforeend", `<p>${r.notes}</p>`);',
    'document.write(`<p>${r.notes}</p>`);',
    'el.outerHTML = data.html;'
  ];
  for (const src of cases) assert.equal(lintSource(src, {}).problems.length, 1, `must flag: ${src}`);
  const safe = [
    'el.innerHTML = `<div>${escapeHtml(r.primaryCause)}</div>`;',
    'el.innerHTML = list.map(x => `<li>${escapeHtml(x)}</li>`).join("");',
    'el.innerHTML = `<p>${ok ? escapeHtml(r.notes) : ""}</p>`;',
    "el.innerHTML = '';",
    'el.innerHTML = `<b>${Number(n).toFixed(2)}</b> ${items.length} ${n===1?"":"s"}`;',
    'const frag = `<i>${esc(raw)}</i>`; el.innerHTML = `<p>${frag}</p>`;'
  ];
  for (const src of safe) assert.deepEqual(lintSource(src, {}).problems, [], `must accept: ${src}`);
});

test('static guard: every href/src built from data goes through safeHttpUrl and the escape helper', () => {
  for (const file of Object.keys(LINT_TARGETS)) {
    const src = sourceFor(file);
    for (const m of src.matchAll(/\b(href|src)\s*=\s*["']?\$\{([^}]*)\}/g)) {
      assert.match(m[2], /^\s*(escapeHtml|esc)\(safeHttpUrl\(/, `${file}: ${m[1]} must be escapeHtml(safeHttpUrl(...)), saw ${m[2]}`);
    }
  }
});

// Legacy index remains directly reachable during rollout. Exercise the actual
// capture handler and the inline Clear/New Job confirmation together.
function legacySafetyHarness({ cached = false, malformed = false, normal = false } = {}) {
  const els = new Map(), requests = [], store = new Map();
  let capture, confirmAnswer = false, triageResolve = null, currentMode = 'hold';
  const make = id => ({
    id, value:'', dataset:{}, className:'', textContent:'', innerHTML:'', children:[],
    classList:{add(){},remove(){}}, setAttribute(){}, focus(){}, scrollIntoView(){},
    addEventListener(type,fn){this[type]=fn;},
    append(...nodes){for(const n of nodes){n.parentNode=this;this.children.push(n);if(n.id)els.set(n.id,n);}},
    insertBefore(n){this.append(n);},
    remove(){els.delete(this.id);if(this.parentNode)this.parentNode.children=this.parentNode.children.filter(n=>n!==this);}
  });
  const get = id => els.get(id) || null;
  for(const id of ['skskSafetyLockHost','diagnoseResult','estimateResult','diagSymptoms','diagNotes','diagVin','btnDiagnose','btnClearJob','customerName']) els.set(id,make(id));
  const panel=make('diagnoseTab'), shell=make('legacyShell');
  panel.append(get('diagnoseResult'));
  shell.append(panel);
  if(cached)els.delete('skskSafetyLockHost');
  if(normal){
    const body=make('resultBody');
    get('diagnoseResult').querySelector=sel=>sel==='.result-body'?body:null;
    body.appendChild=node=>{body.append(node);for(const id of ['skskTestName','skskTestResult','skskRecordTest','skskVerifyFault','skskVerifyStatus','skskConfirmedCause'])els.set(id,make(id));};
  }
  get('diagSymptoms').value=normal?'Ordinary vibration':'brake pedal sinks';
  get('diagSymptoms').dataset.aiTranslated='1';
  const ctx = {
    crypto:{randomUUID:()=>require('node:crypto').randomUUID()},
    window:{SKSKEscape},document:{
      getElementById:get,createElement:()=>make(''),querySelector:sel=>sel==='.shell'?shell:null,querySelectorAll:()=>[],
      addEventListener(type,fn){if(type==='click')capture=fn;}
    },
    sessionStorage:{setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k),getItem:k=>store.get(k)||null},
    localStorage:{removeItem(){}},confirm:()=>confirmAnswer,resetField(){},clearResultCard(){},saveForm(){},
    API_BASE:'',setLoading:(button,on)=>{button.disabled=on},splitLines:v=>String(v||'').split('\n').filter(Boolean),splitList:()=>[],
    activeVehicleForVin:()=>({}),translateCustomerSpeak:async()=>{},renderDiagnose(){},renderEstimate(){},lastEstimate:null,
    fetchWithTimeout:async url=>{
      requests.push(url);
      if(url.endsWith('/api/safety-triage')&&currentMode==='deferred')return new Promise(resolve=>{triageResolve=()=>resolve({url,ok:true})});
      return {url,ok:true};
    },
    readBody:async res=>normal?(res.url.endsWith('/api/safety-triage')?{success:true,triggered:false}:res.url.endsWith('/tests')?{success:true,safetyDisposition:'DO_NOT_DRIVE'}:{success:true,jobId:'held-job',result:{diagnosisGenerated:true,primaryCause:'Unknown vibration',recommendedTests:['Stationary check']}}):res.url.endsWith('/api/safety-triage')?(malformed?{success:true}:{success:true,triggered:true,result:{safetyWarning:'Brake failure — arrange towing'}}):{success:true,jobId:'held-job',result:{driveDisposition:'DO_NOT_DRIVE',diagnosisGenerated:false}}
  };
  vm.runInNewContext(read('public/js/diag-estimate-lifecycle.js'),ctx);
  const inline=read('public/index.html');
  const start=inline.indexOf('function clearCurrentJob()');
  const end=inline.indexOf("document.getElementById('btnClearJob').addEventListener",start);
  assert.ok(start>=0&&end>start);
  vm.runInNewContext(inline.slice(start,end)+';globalThis.clearForTest=clearCurrentJob;',ctx);
  const click=id=>{
    let stopped=false;
    capture({target:{closest:sel=>sel==='#'+id?get(id):null},preventDefault(){},stopImmediatePropagation(){stopped=true;}});
    if(!stopped&&id==='btnClearJob')ctx.clearForTest();
  };
  return {get,requests,store,click,async settle(){for(let i=0;i<5;i++)await flush()},setConfirm(v){confirmAnswer=v;},defer(){currentMode='deferred'},resolve(){triageResolve();}};
}

test('legacy safety lock is outside tabs and survives cancelled Clear/New Job', async()=>{
  const h=legacySafetyHarness();
  h.click('btnDiagnose');await h.settle();
  const lock=h.get('skskSafetyLock');
  assert.ok(lock);
  assert.equal(h.get('skskSafetyLockText').textContent,'Brake failure — arrange towing');
  h.store.set('sksk_active_diag_job','held-job');
  h.click('btnClearJob');
  assert.equal(h.get('skskSafetyLock'),lock,'cancelled clear cannot remove warning');
  assert.equal(h.store.get('sksk_active_diag_job'),'held-job','cancelled clear cannot remove job context');
  assert.equal(lock.parentNode.id,'skskSafetyLockHost','global warning remains visible on all tabs');
  h.setConfirm(true);h.click('btnClearJob');
  assert.equal(h.get('skskSafetyLock'),null);
  assert.equal(h.store.has('sksk_active_diag_job'),false);
  assert.equal(h.get('btnDiagnose').disabled,false);
});

test('legacy safety hold blocks retry and duplicate diagnosis; in-flight clear cannot race warning', async()=>{
  const h=legacySafetyHarness();
  h.defer();
  h.click('btnDiagnose');h.click('btnDiagnose');
  const pendingCalls=h.requests.length;
  h.setConfirm(true);h.click('btnClearJob');
  h.resolve();await h.settle();
  assert.equal(pendingCalls,1,'single flight');
  const lock=h.get('skskSafetyLock');assert.ok(lock);
  const calls=h.requests.length;
  h.get('diagSymptoms').value='rough idle';
  h.click('btnDiagnose');await h.settle();
  assert.equal(h.requests.length,calls,'retry cannot dispatch while held');
  assert.equal(h.get('skskSafetyLock'),lock);
  assert.equal(h.get('btnDiagnose').disabled,true);
});


test('legacy safety banner falls back to the global shell with cached older HTML', async()=>{
  const h=legacySafetyHarness({cached:true});
  h.click('btnDiagnose');await h.settle();
  assert.equal(h.get('skskSafetyLock').parentNode.id,'legacyShell');
  assert.equal(h.get('btnDiagnose').disabled,true);
});

test('legacy malformed safety preflight fails closed before diagnosis', async()=>{
  const h=legacySafetyHarness({malformed:true});
  h.click('btnDiagnose');await h.settle();
  assert.deepEqual(h.requests,['/api/safety-triage']);
  assert.match(h.get('diagnoseResult').innerHTML,/Safety check unavailable/);
  assert.equal(h.get('btnDiagnose').disabled,false);
});


test('legacy dashboard locks after standalone evidence reports a persisted hold', async()=>{
  const h=legacySafetyHarness({normal:true});
  h.click('btnDiagnose');await h.settle();
  assert.equal(h.store.get('sksk_active_diag_job'),'held-job');
  h.get('skskTestName').value='Stationary check';
  h.get('skskTestResult').value='Brake pedal sinks to floor';
  await h.get('skskRecordTest').click();
  assert.ok(h.get('skskSafetyLock'));
  assert.equal(h.get('btnDiagnose').disabled,true);
  assert.equal(h.store.has('sksk_active_diag_job'),false);
  assert.equal(h.store.has('sksk_verified_diag_job'),false);
});
