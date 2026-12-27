'use strict';

// VIN decode + reconciliation with the entered vehicle. No live network: the vPIC
// decoder and global fetch are stubbed throughout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const express = require('express');

const identity = require('../src/services/vehicle.identity');

const SORENTO_VIN = 'KNDJC736385765089';
const SORENTO_DECODE = {
  year: '2008', make: 'KIA', model: 'Sorento', trim: 'BL', engine: '3.8L', engineCylinders: '6',
  engineConfiguration: 'V-Shaped', driveType: '4WD/4-Wheel Drive/4x4', bodyClass: 'Sport Utility Vehicle (SUV)/Multi-Purpose Vehicle (MPV)',
  transmissionStyle: 'Automatic'
};

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  };
}

test('engine normalization: litre spellings, cubic inches and cylinder layouts', () => {
  for (const value of ['5.0l', '5.0 L', '5.0', '302', 'V8 5.0', '5.0L V8', '5.0 liter']) {
    assert.equal(identity.parseEngine(value).litres, 5.0, value);
  }
  assert.equal(identity.normalizeEngineLabel('5.0l'), '5.0L');
  assert.equal(identity.normalizeEngineLabel('V8 5.0'), '5.0L V8');
  assert.equal(identity.normalizeEngineLabel('3.8L V6'), '3.8L V6');
  assert.equal(identity.normalizeEngineLabel('231'), '3.8L');
  assert.equal(identity.normalizeEngineLabel('350'), '5.7L');
  assert.equal(identity.normalizeEngineLabel('2.0T'), '2.0L');
  assert.equal(identity.normalizeEngineLabel('I4 2.4L'), '2.4L I4');
  assert.equal(identity.normalizeEngineLabel('6 cylinder'), '6-cyl');
  assert.deepEqual(identity.parseEngine('5.0l 4v'), { litres: 5.0, cylinders: null, layout: null }, 'valve count is not a cylinder count');
  assert.deepEqual(identity.parseEngine('Lambda'), { litres: null, cylinders: null, layout: null });
});

test('displacement compares at 0.1L tolerance and cylinders must agree', () => {
  const decoded = { ...SORENTO_DECODE, engine: '3.778L' };
  assert.deepEqual(identity.reconcileVehicle({ engine: '3.8' }, decoded).mismatches, []);
  assert.deepEqual(identity.reconcileVehicle({ engine: '3.7L' }, decoded).mismatches, []);
  assert.equal(identity.reconcileVehicle({ engine: '3.5L' }, decoded).mismatches[0].field, 'engine');
  assert.equal(identity.reconcileVehicle({ engine: '3.8L V8' }, decoded).mismatches[0].field, 'engine');
  assert.deepEqual(identity.reconcileVehicle({ engine: 'Lambda' }, decoded).mismatches, [], 'unparseable entry is not a mismatch');
  assert.deepEqual(identity.reconcileVehicle({ year: 2008, make: 'Kia', model: 'sorento lx' }, decoded).mismatches, []);
  assert.deepEqual(identity.reconcileVehicle({ make: 'Chevy', model: 'Silverado 1500' }, { make: 'CHEVROLET', model: 'Silverado' }).mismatches, []);
  assert.deepEqual(identity.reconcileVehicle({ model: 'F150' }, { make: 'FORD', model: 'F-150' }).mismatches, []);
  assert.deepEqual(identity.reconcileVehicle({ year: 2009, make: 'Hyundai', model: 'Santa Fe' }, decoded).mismatches.map(m => m.field), ['year', 'make', 'model']);
});

test('VIN check digit is validated locally', () => {
  assert.equal(identity.vinCheckDigit(SORENTO_VIN), '3');
  assert.equal(identity.validVinCheckDigit(SORENTO_VIN), true);
  assert.equal(identity.validVinCheckDigit('1HGBH41JXMN109186'), true, 'X check digit');
  assert.equal(identity.validVinCheckDigit('KNDJC735785123456'), false);
  assert.equal(identity.validVinFormat('KNDJC73638576508I'), false, 'I is not a VIN character');
});

test('Brian\'s Sorento: entered 5.0L flags against the VIN and diagnosis uses 3.8L V6', async () => {
  const calls = [];
  const out = await identity.resolveVehicleIdentity(SORENTO_VIN.toLowerCase(), { year: 2008, make: 'Kia', model: 'Sorento', engine: '5.0l' }, {
    decode: async (vin, options) => { calls.push({ vin, options }); return SORENTO_DECODE; }
  });
  assert.deepEqual(calls.map(c => c.vin), [SORENTO_VIN]);
  assert.equal(calls[0].options.timeoutMs, identity.DEFAULT_DECODE_TIMEOUT_MS);
  assert.equal(identity.DEFAULT_DECODE_TIMEOUT_MS, 4000);
  assert.equal(out.vinDecoded, true);
  assert.deepEqual(out.vehicleIdentity.mismatches, [{ field: 'engine', supplied: '5.0L', decoded: '3.8L V6' }]);
  assert.equal(out.vehicleIdentity.basis, 'VIN');
  assert.equal(out.vehicleIdentity.vinDecoded, true);
  assert.equal(out.vehicleIdentity.checkDigitValid, true);
  assert.equal(out.resolvedVehicle.engine, '3.8L');
  assert.equal(out.resolvedVehicle.engineCylinders, '6');
  assert.match(out.resolvedVehicle.driveType, /4WD/);
  assert.equal(JSON.stringify(out.vehicleIdentity).includes(SORENTO_VIN), false, 'vehicleIdentity carries no VIN');
  assert.equal(identity.identityWarning(out.vehicleIdentity),
    'Entered engine 5.0L does not match VIN (3.8L V6). Diagnosis uses the VIN-decoded configuration; confirm the vehicle.');
});

test('an engine size carried only in the trim is reconciled and replaced', async () => {
  const out = await identity.resolveVehicleIdentity(SORENTO_VIN, { year: 2008, make: 'Kia', model: 'Sorento', trim: '5.0L V8' }, { decode: async () => SORENTO_DECODE });
  assert.equal(out.vehicleIdentity.mismatches[0].supplied, '5.0L V8');
  assert.equal(out.resolvedVehicle.trim, 'BL');
});

test('a matching VIN gives vehicleIdentity with no mismatches', async () => {
  for (const engine of ['3.8L V6', '3.8', '231', '']) {
    const out = await identity.resolveVehicleIdentity(SORENTO_VIN, { year: '2008', make: 'KIA', model: 'Sorento', engine }, { decode: async () => SORENTO_DECODE });
    assert.deepEqual(out.vehicleIdentity, { vinDecoded: true, mismatches: [], basis: 'VIN', vinFormatValid: true, checkDigitValid: true, decodeStatus: 'DECODED' }, engine);
    assert.equal(identity.identityWarning(out.vehicleIdentity), '');
    if (engine) assert.equal(out.suppliedForBoundary.engine, '3.8L', 'equivalent spellings reach the boundary in decoded form');
  }
});

test('decode timeout and decode errors fail open with no flag', async () => {
  const supplied = { year: 2008, make: 'Kia', model: 'Sorento', engine: '5.0l' };
  const started = Date.now();
  const timedOut = await identity.resolveVehicleIdentity(SORENTO_VIN, supplied, { timeoutMs: 30, decode: () => new Promise(() => {}) });
  assert.ok(Date.now() - started < 1000);
  assert.equal(timedOut.vinDecoded, false);
  assert.equal(timedOut.resolvedVehicle, null);
  assert.deepEqual(timedOut.vehicleIdentity.mismatches, []);
  assert.equal(timedOut.vehicleIdentity.decodeStatus, 'UNAVAILABLE');
  assert.match(timedOut.decodeError, /timed out/);

  for (const decode of [async () => { throw new Error('VIN decode failed: 503'); }, () => { throw new Error('sync boom'); }, async () => null, async () => ({})]) {
    const out = await identity.resolveVehicleIdentity(SORENTO_VIN, supplied, { decode });
    assert.equal(out.vinDecoded, false);
    assert.deepEqual(out.vehicleIdentity.mismatches, []);
    assert.equal(identity.identityWarning(out.vehicleIdentity), '');
  }
});

test('a bad check digit is flagged, not rejected, and the decode still runs', async () => {
  let decoded = 0;
  const out = await identity.resolveVehicleIdentity('KNDJC735785123456', { year: 2008, make: 'Kia', model: 'Sorento', engine: '3.8L' }, {
    decode: async () => { decoded += 1; return SORENTO_DECODE; }
  });
  assert.equal(decoded, 1);
  assert.equal(out.vehicleIdentity.checkDigitValid, false);
  assert.deepEqual(out.vehicleIdentity.mismatches, []);
  assert.match(identity.identityWarning(out.vehicleIdentity), /check digit is invalid/);
});

test('the vPIC request sends only the VIN', async () => {
  const vinPath = require.resolve('../src/services/vin');
  delete require.cache[vinPath];
  const { decodeVinNhtsa, clearVinDecodeCache } = require(vinPath);
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => ({ Results: [{ ModelYear: '2008', Make: 'KIA', Model: 'Sorento', DisplacementL: '3.8', EngineCylinders: '6', EngineConfiguration: 'V-Shaped' }] }) };
  };
  try {
    clearVinDecodeCache();
    const out = await identity.resolveVehicleIdentity(SORENTO_VIN, { engine: '5.0l' }, { decode: decodeVinNhtsa });
    assert.equal(requests.length, 1);
    const url = new URL(requests[0].url);
    assert.equal(url.host, 'vpic.nhtsa.dot.gov');
    assert.ok(url.pathname.endsWith(`/${SORENTO_VIN}`));
    assert.deepEqual([...url.searchParams.keys()], ['format']);
    assert.equal(requests[0].init.body, undefined);
    assert.equal(requests[0].init.headers, undefined);
    assert.deepEqual(out.vehicleIdentity.mismatches, [{ field: 'engine', supplied: '5.0L', decoded: '3.8L V6' }]);
  } finally {
    global.fetch = originalFetch;
    clearVinDecodeCache();
  }
});

// ---- Route level: /api/diagnose and the guest /api/test/diagnose share the router ----

function routeStubs(capture) {
  return [
    stubModule('../src/services/ai/aiClient', {
      aiChat: async payload => {
        capture.payload = payload;
        return JSON.stringify({
          urgency: 'soon', safetyRisk: false, primaryCause: 'Misfire source requires confirmation', secondaryCauses: [],
          codeExplanations: {}, probability: [{ cause: 'Ignition', likelihood: 100 }], knownIssues: [], repairSteps: ['Measure'],
          proTips: [], recommendedTests: ['Check misfire counts'], additionalChecks: [], estimatedRepairTime: '0.5 hour',
          notes: 'Confirm before repair.'
        });
      }
    }),
    stubModule('../src/services/vin', {
      decodeVinNhtsa: async vin => { capture.decodedVins.push(vin); if (capture.decodeFails) throw new Error('VIN decode timed out after 4000ms'); return SORENTO_DECODE; },
      clearVinDecodeCache() {},
      normalizeVin: v => String(v || '').trim().toUpperCase()
    }),
    stubModule('../src/services/vehicle.warmup', {
      resolveVehicleProfile: async (vin, vehicle = {}) => vehicle,
      waitForVehicleWarmup: async () => ({ status: 'READY' }),
      mergeVehicleProfile: (decoded, supplied) => ({ ...supplied, ...decoded })
    }),
    stubModule('../src/services/vehicle.evidence', {
      collectVehicleEvidence: async () => { capture.evidenceCalls = (capture.evidenceCalls || 0) + 1; return { available: false, oem: { references: [] }, tsbs: { references: [] }, sources: [], errors: [], sourceHealth: null, sourceStatusMessage: '' }; },
      selectRelevantTsbs: () => []
    }),
    stubModule('../src/services/pipeline.engine', {
      runDiagnosticPipeline: input => {
        capture.pipelineInput = input;
        return { profile: null, vinBuildProfile: null, localSafetyTriggered: false, safetyNotes: '', matchedPatterns: [], assemblyData: null,
          confidence: { percentage: 30, rating: 'LOW' }, symptomTelemetry: { hasMismatchedSignals: false, categories: {}, overlappingClassesCount: 0 } };
      }
    }),
    stubModule('../src/knowledge/vehicle.risk.table', { getVehicleRiskProfile: () => null }),
    stubModule('../src/knowledge/failure.patterns', { findKnownPatterns: () => [] }),
  ];
}

async function withDiagnose(capture, run) {
  const restores = routeStubs(capture);
  const routePath = require.resolve('../src/routes/diagnose');
  const identityPath = require.resolve('../src/services/vehicle.identity');
  delete require.cache[routePath];
  delete require.cache[identityPath];
  const saved = { enabled: process.env.SKSK_GUEST_DIAGNOSE_ENABLED, keys: process.env.SKSK_GUEST_DIAGNOSE_KEYS };
  process.env.SKSK_GUEST_DIAGNOSE_ENABLED = 'true';
  process.env.SKSK_GUEST_DIAGNOSE_KEYS = 'demo-test-secret';
  const logs = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ['log', 'warn', 'error']) console[level] = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    const router = require('../src/routes/diagnose');
    const { requireGuestDiagnosisKey, validateTestDiagnosis } = require('../src/middleware/test.diagnose');
    const app = express();
    app.use(express.json());
    app.use('/api/diagnose', router);
    app.use('/api/test/diagnose', requireGuestDiagnosisKey, validateTestDiagnosis, router);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try { await run(`http://127.0.0.1:${server.address().port}`, logs); }
    finally { await new Promise(resolve => server.close(resolve)); }
  } finally {
    Object.assign(console, originals);
    if (saved.enabled === undefined) delete process.env.SKSK_GUEST_DIAGNOSE_ENABLED; else process.env.SKSK_GUEST_DIAGNOSE_ENABLED = saved.enabled;
    if (saved.keys === undefined) delete process.env.SKSK_GUEST_DIAGNOSE_KEYS; else process.env.SKSK_GUEST_DIAGNOSE_KEYS = saved.keys;
    for (const restore of restores.reverse()) restore();
    delete require.cache[routePath];
    delete require.cache[identityPath];
  }
}

const sorentoRequest = {
  vin: SORENTO_VIN, mileage: 180000,
  vehicle: { year: 2008, make: 'Kia', model: 'Sorento', engine: '5.0l' },
  symptoms: ['rough idle'], mechanicNotices: ['Observed a rough idle']
};

test('/api/diagnose flags the Sorento engine mismatch and reasons on the VIN configuration', { concurrency: false }, async () => {
  const capture = { decodedVins: [] };
  await withDiagnose(capture, async (base, logs) => {
    const response = await fetch(`${base}/api/diagnose`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sorentoRequest) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.result.vehicleIdentity.mismatches, [{ field: 'engine', supplied: '5.0L', decoded: '3.8L V6' }]);
    assert.equal(body.result.vehicleIdentity.vinDecoded, true);
    assert.equal(body.result.vehicleIdentity.basis, 'VIN');
    assert.ok(body.result.notes.startsWith('Entered engine 5.0L does not match VIN (3.8L V6). Diagnosis uses the VIN-decoded configuration; confirm the vehicle.'), body.result.notes);
    assert.equal(capture.pipelineInput.vehicle.engine, '3.8L');
    assert.equal(capture.pipelineInput.vehicle.engineCylinders, '6');
    const packet = capture.payload.messages[1].content;
    assert.match(packet, /3\.8L/);
    assert.doesNotMatch(packet, /5\.0l/i);
    assert.ok(body.traceLog.logs.some(line => line.startsWith('[VIN_IDENTITY_MISMATCH]')));
    assert.equal(body.traceLog.logs.some(line => line.includes(SORENTO_VIN)), false, 'trace never carries the VIN');
    assert.equal(logs.some(line => line.includes(SORENTO_VIN)), false, 'console never carries the VIN');
  });
});

test('guest /api/test/diagnose accepts the VIN and returns the same mismatch', { concurrency: false }, async () => {
  const capture = { decodedVins: [] };
  await withDiagnose(capture, async base => {
    const response = await fetch(`${base}/api/test/diagnose`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'X-SKSK-API-Key': 'demo-test-secret' },
      body: JSON.stringify({ vin: SORENTO_VIN, vehicle: { year: 2008, make: 'Kia', model: 'Sorento', engine: '5.0l' }, symptoms: ['rough idle'] })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(capture.decodedVins, [SORENTO_VIN]);
    assert.deepEqual(body.result.vehicleIdentity.mismatches, [{ field: 'engine', supplied: '5.0L', decoded: '3.8L V6' }]);
    assert.equal(capture.pipelineInput.vehicle.engine, '3.8L');
  });
});

test('HK-03 direct guest HTTP diagnosis checks complete raw text before any provider, without preflight', {concurrency:false}, async () => {
  const capture = {decodedVins:[]};
  await withDiagnose(capture, async base => {
    for (const intake of [
      {rawObservations:{symptoms:'transmission is slipping, engine revs but the car barely moves'}},
      {rawObservations:{mechanicNotices:'one\ntwo\nthree\nfour\nfive\nsmoke coming from under the hood'}},
      {rawObservations:{symptoms:'x'.repeat(250) + ' no brakes'}},
      {rawObservations:{symptoms:'check engine light flashing'}},
      {rawObservations:{mechanicNotices:'brake pedal sinks to the floor'}},
      {symptoms:['check engine light flashing']}
    ]) {
      const response = await fetch(`${base}/api/test/diagnose`, {
        method:'POST', headers:{'content-type':'application/json','X-SKSK-API-Key':'demo-test-secret'},
        body:JSON.stringify({vehicle:{year:2017,make:'Kia',model:'Sorento'},...intake})
      });
      assert.equal(response.status,200);
      const {result} = await response.json();
      assert.equal(result.driveDisposition,'DO_NOT_DRIVE');
      assert.equal(result.diagnosisGenerated,false);
      assert.equal(result.diagnosticStatus,'SAFETY_TRIAGE_ONLY');
      assert.equal(result.repairAuthorized,false);
      assert.deepEqual(result.repairSteps,[]);
      assert.match(result.safetyWarning,/tow/i);
      assert.equal(capture.payload,undefined,'provider not called');
      assert.equal(capture.pipelineInput,undefined,'pipeline not called');
      assert.deepEqual(capture.decodedVins,[]);
    }
  });
});

test('HK-02 direct guest and shop diagnosis return recalled critical packets without provider or pipeline', {concurrency:false}, async () => {
  const capture = {decodedVins:[]};
  await withDiagnose(capture, async base => {
    const phrases = ['engine caught fire','gas leaking under the car','temp gauge maxed out','oil light flickering at idle',"engine races and won't slow down",'lug nuts are loose','dropped out of gear','exhaust fumes in cabin','tire blew out','tie rod separated','car rolls in park','hood flew up','sparks from wiring'];
    for (const guest of [true,false]) {
      // Shop-only flashing-MIL/brake provider policy remains HK-05.
      for (const text of guest ? [...phrases,'my brakes stopped working'] : phrases) {
        const intake = guest ? {rawObservations:{symptoms:'ordinary report, '+text}} : {symptoms:[text]};
        const response = await fetch(base+(guest?'/api/test/diagnose':'/api/diagnose'), {
          method:'POST', headers:{'content-type':'application/json','X-SKSK-API-Key':'demo-test-secret'},
          body:JSON.stringify({vehicle:{year:2017,make:'Kia',model:'Sorento'},...intake})
        });
        assert.equal(response.status,200,text);
        const {result}=await response.json();
        assert.equal(result.driveDisposition,'DO_NOT_DRIVE',text);
        assert.equal(result.diagnosisGenerated,false,text);
        assert.equal(result.diagnosticStatus,'SAFETY_TRIAGE_ONLY',text);
        assert.equal(result.repairAuthorized,false,text);
        assert.deepEqual(result.repairSteps,[],text);
        assert.match(result.safetyWarning,/tow/i,text);
        assert.equal(capture.payload,undefined,'provider not called');
        assert.equal(capture.pipelineInput,undefined,'pipeline not called');
        assert.deepEqual(capture.decodedVins,[]);
      }
    }
  });
});

test('HK-03 safe raw intake still generates diagnosis using only bounded model context', {concurrency:false}, async () => {
  const capture = {decodedVins:[]};
  await withDiagnose(capture, async base => {
    const rawObservations = {symptoms:'rough idle, mild vibration\n'+'x'.repeat(300)+'\nthree\nfour\nFIFTH_LINE_PRIVATE_MARKER',mechanicNotices:'normal shift'};
    const response = await fetch(`${base}/api/test/diagnose`, {
      method:'POST',headers:{'content-type':'application/json','X-SKSK-API-Key':'demo-test-secret'},
      body:JSON.stringify({vehicle:{year:2017,make:'Kia',model:'Sorento'},rawObservations})
    });
    assert.equal(response.status,200);
    const body = await response.json();
    assert.equal(body.success,true);
    assert.ok(capture.payload,'provider called on normal intake');
    assert.deepEqual(capture.pipelineInput.symptoms,['rough idle, mild vibration','x'.repeat(240),'three','four','normal shift']);
    assert.doesNotMatch(JSON.stringify(capture.payload),/FIFTH_LINE_PRIVATE_MARKER/);
    assert.equal(capture.payload.messages[1].content.includes('x'.repeat(241)),false);
    assert.notEqual(body.result.driveDisposition,'DO_NOT_DRIVE');
  });
});

test('/api/diagnose fails open when the decode times out', { concurrency: false }, async () => {
  const capture = { decodedVins: [], decodeFails: true };
  await withDiagnose(capture, async base => {
    const response = await fetch(`${base}/api/diagnose`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sorentoRequest) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.deepEqual(body.result.vehicleIdentity.mismatches, []);
    assert.equal(body.result.vehicleIdentity.vinDecoded, false);
    assert.doesNotMatch(body.result.notes, /does not match VIN/);
    assert.equal(capture.pipelineInput.vehicle.engine, '5.0l', 'entered vehicle is used unchanged');
  });
});

// ---- Frontend: try.html shows the mismatch with textContent only ----

function runTry(result) {
  const html = fs.readFileSync('public/try.html', 'utf8');
  const elements = new Map();
  const make = () => ({ value: '', style: {}, children: [], reset() {}, replaceChildren() { this.children = []; }, append(x) { this.children.push(x); }, addEventListener(_, fn) { this.submit = fn; },
    set innerHTML(_) { throw new Error('innerHTML must not be used'); } });
  const get = id => { if (!elements.has(id)) elements.set(id, make()); return elements.get(id); };
  get('key').value = 'test'; get('vin').value = SORENTO_VIN; get('year').value = '2008'; get('make').value = 'Kia'; get('model').value = 'Sorento'; get('engine').value = '5.0l';
  get('codes').value = 'P0300';
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], { document: { getElementById: get, createElement: make }, performance: { now: () => 0 }, AbortSignal,
    fetch: async () => ({ ok: true, json: async () => ({ success: true, result }) }) });
  return { html, get };
}

test('try.html renders the VIN mismatch warning at the top of the result with textContent', async () => {
  const { html, get } = runTry({ primaryCause: 'candidate', vehicleIdentity: { vinDecoded: true, basis: 'VIN', mismatches: [{ field: 'engine', supplied: '<b>5.0L</b>', decoded: '3.8L V6' }] } });
  await get('testerForm').submit({ preventDefault() {} });
  assert.equal(get('identityWarning').textContent, 'Entered engine <b>5.0L</b> does not match VIN (3.8L V6). Diagnosis uses the VIN-decoded configuration; confirm the vehicle.');
  assert.equal(get('identityWarning').hidden, false);
  const resultSection = html.slice(html.indexOf('<section id="result"'));
  assert.ok(resultSection.indexOf('id="identityWarning"') < resultSection.indexOf('id="cause"'), 'warning sits above the hypothesis');
  assert.match(html, /<p id="identityWarning"[^>]*hidden><\/p>/);
});

test('try.html hides the warning when the VIN matches', async () => {
  const { get } = runTry({ primaryCause: 'candidate', vehicleIdentity: { vinDecoded: true, basis: 'VIN', mismatches: [] } });
  await get('testerForm').submit({ preventDefault() {} });
  assert.equal(get('identityWarning').textContent, '');
  assert.equal(get('identityWarning').hidden, true);
});


test('#209: shop and guest share the safety-first essential identity boundary', { concurrency: false }, async () => {
  const capture = { decodedVins: [] };
  await withDiagnose(capture, async base => {
    for (const route of ['/api/diagnose','/api/test/diagnose']) {
      const post = async body => {
        capture.payload = undefined; capture.evidenceCalls = 0;
        const response = await fetch(base+route, {method:'POST',headers:{'content-type':'application/json','X-SKSK-API-Key':'demo-test-secret'},body:JSON.stringify(body)});
        return {status:response.status,body:await response.json()};
      };
      for (const vehicle of [{}, {make:'Kia'}, {year:2008,make:'Kia',model:'unknown'}]) {
        const out=await post({vehicle,symptoms:['rough idle']});
        assert.equal(out.status,400,route+JSON.stringify(out));
        assert.equal(out.body.code,'VEHICLE_IDENTITY_REQUIRED');
        assert.equal(out.body.diagnosisGenerated,false);
        assert.equal(out.body.repairAuthorized,false);
        assert.equal(out.body.result,undefined);
        assert.equal(capture.payload,undefined);
        assert.equal(capture.evidenceCalls,0);
      }
      capture.decodeFails=true;
      const unresolvable=await post({vin:SORENTO_VIN,vehicle:{},symptoms:['rough idle']});
      assert.equal(unresolvable.status,400);
      assert.equal(unresolvable.body.code,'VEHICLE_IDENTITY_REQUIRED');
      assert.equal(capture.payload,undefined);
      capture.decodeFails=false;
      for(const body of [{vehicle:{year:2008,make:'Kia',model:'Sorento'},symptoms:['rough idle']},{vin:SORENTO_VIN,vehicle:{},symptoms:['rough idle']}]) {
        const out=await post(body);
        assert.equal(out.status,200,route+JSON.stringify(out));
        assert.ok(capture.payload,route+' did not admit complete identity');
      }
      for(const body of [{vehicle:{},symptoms:['Brake pedal sinks to the floor']},{vehicle:{componentData:{brakes:{padThicknessMm:1.5}}},symptoms:['rough idle']}]) {
        const out=await post(body);
        assert.equal(out.status,200,route+JSON.stringify(out));
        assert.equal(out.body.result.driveDisposition,'DO_NOT_DRIVE');
        assert.equal(out.body.result.diagnosisGenerated,false);
        assert.equal(out.body.result.repairAuthorized,false);
        assert.equal(out.body.result.primaryCause,'');
        assert.equal(capture.payload,undefined);
        assert.equal(capture.evidenceCalls,0);
      }
      const advisory=await post({vehicle:{},symptoms:['Brakes grinding']});
      assert.equal(advisory.status,400);
      assert.match(JSON.stringify(advisory.body.safetyAdvisories),/grind/i);
      assert.equal(capture.payload,undefined);
    }
  });
});
