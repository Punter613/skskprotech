'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => { if (previous) require.cache[resolved] = previous; else delete require.cache[resolved]; };
}

async function withServer(router, run) {
  const app = express(); app.use(express.json()); app.use('/api/diagnose', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

const MODEL_SAYS_FINE = JSON.stringify({
  urgency: 'monitor', safetyRisk: false, primaryCause: 'Brake noise requires confirmation',
  secondaryCauses: [], codeExplanations: {}, probability: [{ cause: 'Pad wear', likelihood: 100 }],
  knownIssues: [], repairSteps: ['Measure pad thickness'], proTips: [], recommendedTests: ['Measure pad thickness'],
  additionalChecks: [], estimatedRepairTime: '0.5 hour', notes: 'Confirm before repair.'
});

function stubs(capture, { patternHit = null, providerError = null, providerDelayMs = 0, providerText = MODEL_SAYS_FINE, localSafety = false, tsbFixtureEvidence = null } = {}) {
  const realWarmup = require('../src/services/vehicle.warmup');
  return [
    stubModule('../src/services/ai/aiClient', { aiChat: async payload => {
      capture.payload = payload; capture.calls = (capture.calls || 0) + 1;
      if (providerDelayMs) await new Promise(resolve => setTimeout(resolve, providerDelayMs));
      if (providerError) throw providerError;
      return { choices: [{ message: { content: Array.isArray(providerText) ? providerText[Math.min(capture.calls - 1,providerText.length - 1)] : providerText } }], model: 'test-model' };
    }}),
    stubModule('../src/services/vehicle.warmup', {
      resolveVehicleProfile: realWarmup.resolveVehicleProfile,
      waitForVehicleWarmup: async () => ({ status: 'READY' })
    }),
    stubModule('../src/services/vehicle.evidence', tsbFixtureEvidence || {
      collectVehicleEvidence: async () => ({ available: false, oem: { references: [] }, tsbs: { references: [] }, sources: [] }),
      selectRelevantTsbs: () => []
    }),
    stubModule('../src/services/pipeline.engine', { runDiagnosticPipeline: () => ({
      type: 'diagnostic_plan', steps: [], profile: null, vinBuildProfile: null, localSafetyTriggered: localSafety,
      safetyNotes: localSafety ? 'Local hydraulic safety finding' : '', matchedPatterns: [], assemblyData: null, confidence: { percentage: 30, rating: 'LOW' },
      symptomTelemetry: { hasMismatchedSignals: false, categories: {}, overlappingClassesCount: 0 }
    })}),
    stubModule('../src/knowledge/vehicle.risk.table', { getVehicleRiskProfile: () => null }),
    stubModule('../src/knowledge/failure.patterns', { findKnownPatterns: () => (patternHit ? [patternHit] : []) }),
  ];
}

async function post(body, opts) {
  const capture = {}, restores = stubs(capture, opts), routePath = require.resolve('../src/routes/diagnose');
  delete require.cache[routePath];
  try {
    const router = require('../src/routes/diagnose'); let out;
    if (opts?.deadlineMs) router.criticalDiagnosisLimits.deadlineMs = opts.deadlineMs;
    await withServer(router, async base => {
      const response = await fetch(`${base}/api/diagnose`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      });
      out = { status: response.status, body: await response.json(), capture };
    });
    return out;
  } finally {
    delete require.cache[routePath]; restores.reverse().forEach(restore => restore());
  }
}

const base = (vehicleExtra = {}, bodyExtra = {}) => ({
  vin: 'SHORT', mileage: 90000,
  vehicle: { year: 2015, make: 'Honda', model: 'Civic', ...vehicleExtra },
  customerStates: ['squealing when braking'], mechanicNotices: [], dtcEvidence: [], ...bodyExtra
});

function packetFrom(capture) {
  const msg = capture.payload.messages[1].content;
  return JSON.parse(msg.split('\n').slice(1).join('\n'));
}

test('critical measurements: AI sees them and TAG overrides monitor model answer', { concurrency: false }, async () => {
  const { status, body, capture } = await post(base({
    componentData: { brakes: { padThicknessMm: 1.5 }, tires: { treadDepth32nds: 1.5 } }
  }));
  assert.equal(status, 200);
  assert.equal(packetFrom(capture).deterministic.safetyTriggered, true);
  assert.match(packetFrom(capture).deterministic.safetyNotes, /brakes\.padThickness/);
  const values = packetFrom(capture).measurements.values;
  assert.equal(values.brakes.padThickness, 1.5);
  assert.equal(values.tires.treadDepth, 1.5);
  const r = body.result;
  assert.equal(r.tagStatus, 'CHECKED'); assert.equal(r.urgency, 'immediate'); assert.equal(r.safetyRisk, true);
  assert.deepEqual(r.tagOverrides.map(o => `${o.component}.${o.metric}`).sort(), ['brakes.padThickness', 'tires.treadDepth']);
  assert.ok(r.tagOverrides.every(o => o.severity === 'CRITICAL' && o.requiredAction === 'MANDATORY_REPLACE'));
});

test('no measurements: NO_MEASUREMENTS and model answer untouched', { concurrency: false }, async () => {
  const { body, capture } = await post(base());
  assert.equal(body.result.tagStatus, 'NO_MEASUREMENTS'); assert.equal(body.result.urgency, 'monitor');
  assert.equal(body.result.safetyRisk, false); assert.equal(body.result.tagOverrides, undefined);
  assert.deepEqual(packetFrom(capture).measurements.values, {});
  assert.equal(packetFrom(capture).deterministic.safetyTriggered, false);
  assert.equal(packetFrom(capture).deterministic.safetyNotes, '');
});

test('in-spec measurements: CHECKED with no overrides', { concurrency: false }, async () => {
  const { body } = await post(base({ componentData: { brakes: { padThicknessMm: 8 }, tires: { treadDepth32nds: 9 } } }));
  assert.equal(body.result.tagStatus, 'CHECKED'); assert.equal(body.result.urgency, 'monitor');
  assert.equal(body.result.tagOverrides, undefined);
});

test('componentData outside vehicle is ignored', { concurrency: false }, async () => {
  const { body } = await post(base({}, { componentData: { brakes: { padThicknessMm: 1.5 } } }));
  assert.equal(body.result.tagStatus, 'NO_MEASUREMENTS'); assert.equal(body.result.urgency, 'monitor');
});

test('local-pattern hypothesis reaches AI and independent critical measurement still triggers TAG', { concurrency: false }, async () => {
  const { body, capture } = await post(
    base({ componentData: { tires: { treadDepth32nds: 1.5 } } }),
    { patternHit: { patternName: 'Known pattern', primaryCause: 'Known cause', likelihood: 90, linkProtocol: 'x' } }
  );
  assert.ok(capture.payload, 'AI must run on a local-pattern hit');
  assert.equal(packetFrom(capture).deterministic.knownPatternHypotheses[0].source, 'KNOWN_PATTERN_HYPOTHESIS');
  assert.equal(body.result.urgency, 'immediate');
  assert.equal(body.result.tagStatus, 'CHECKED'); assert.equal(body.result.tagOverrides[0].component, 'tires');
  assert.equal(body.result.safetyRisk, true);
});


function assertHold(response) {
  assert.equal(response.status, 200);
  const result = response.body.result;
  assert.equal(result.driveDisposition, 'DO_NOT_DRIVE');
  assert.equal(result.diagnosisGenerated, false);
  assert.equal(result.primaryCause, '');
  assert.equal(result.safetyAuthority, 'DETERMINISTIC_PROVISIONAL_HOLD');
  assert.equal(result.diagnosticStatus, 'SAFETY_TRIAGE_ONLY');
  assert.equal(result.safetyTriage, 'DETERMINISTIC');
  assert.equal(result.safetyRisk, true);
  assert.equal(result.urgency, 'immediate');
  assert.equal(result.repairAuthorized, false);
  assert.match(result.safetyWarning, /professional.*inspection|inspection.*professional/i);
  assert.match(result.safetyWarning, /tow/i);
  for (const key of ['repairSteps','proTips','additionalChecks','probability','secondaryCauses']) assert.deepEqual(result[key], []);
  assert.deepEqual(result.codeExplanations, {});
  return result;
}

test('SAF-003: checked critical TAG survives provider quota as a deterministic safety-only hold', async () => {
  const out = await post(base({componentData:{brakes:{padThicknessMm:1.5}}}), {
    providerError:Object.assign(new Error('private provider detail'),{status:429})
  });
  const result=assertHold(out);
  assert.equal(result.tagStatus,'CHECKED');assert.equal(result.tagOverrides[0].value,1.5);
  assert.ok(!JSON.stringify(out.body).includes('private provider detail'));
  assert.equal(out.capture.calls,1);
});

test('SAF-003: local deterministic finding survives provider failure even without measurements', async () => {
  const out=await post(base(),{localSafety:true,providerError:new Error('unavailable')});
  const result=assertHold(out);
  assert.equal(result.tagStatus,'NO_MEASUREMENTS');assert.match(result.notes,/Local hydraulic safety finding/);
  assert.equal(out.capture.calls,1);
});

test('SAF-003: successful but unsafe model cannot release an established critical TAG hold',async()=>{
  const model=JSON.stringify({...JSON.parse(MODEL_SAYS_FINE),notes:'Drive home slowly',repairSteps:['Road test at speed'],codeExplanations:{P0300:'Drive on highway'},arbitraryAdvice:'Safe to drive'});
  const result=assertHold(await post(base({componentData:{tires:{treadDepth32nds:1.5}}}),{providerText:model}));
  assert.equal(result.tagOverrides[0].component,'tires');
  assert.doesNotMatch(JSON.stringify(result),/Drive home slowly|Road test at speed|Drive on highway|Safe to drive/);
});

test('SAF-003: established TAG hold is bounded by existing safety deadline',async()=>{
  const out=await post(base({componentData:{brakes:{padThicknessMm:1.5}}}),{providerDelayMs:250,deadlineMs:30});
  const result=assertHold(out);assert.equal(result.tagOverrides[0].value,1.5);
  assert.equal(out.capture.calls,1);
  await new Promise(resolve=>setTimeout(resolve,300));
});

test('SAF-003: invalid model candidate under TAG hold never retries or releases unsafe output',async()=>{
  const out=await post(base({componentData:{brakes:{padThicknessMm:1.5}}}),{providerText:JSON.stringify({primaryCause:'Manual inspection required',probability:[]})});
  assertHold(out);assert.equal(out.capture.calls,1);
});

test('SAF-003: high-only or absent TAG evidence does not establish a critical hold',async()=>{
  const out=await post(base({componentData:{brakes:{brakeFluidAgeMonths:30}}}));
  assert.equal(out.status,200);assert.notEqual(out.body.result.driveDisposition,'DO_NOT_DRIVE');
  assert.equal(out.body.result.primaryCause,'Brake noise requires confirmation');
  assert.equal(out.body.result.safetyRisk,false);
  assert.equal(out.body.result.tagStatus,'CHECKED');
  assert.ok(out.body.result.tagOverrides.some(o=>o.metric==='brakeFluid' && o.severity==='HIGH'));
  const noEvidence=await post(base(),{providerError:Object.assign(new Error('quota'),{status:429})});
  assert.equal(noEvidence.status,503);assert.equal(noEvidence.body.code,'PROVIDER_CAPACITY');
});

test('PR-F: a brake-fluid service date normalizes to a HIGH advisory on the live lane, never a hold or AI bypass',async()=>{
  // Replaces the retired main.orchestrator integration case on the real diagnose lane.
  const out=await post(base({componentData:{brakes:{brakeFluidServiceDate:'2020-01-01'}}}));
  assert.equal(out.status,200);
  assert.notEqual(out.body.result.driveDisposition,'DO_NOT_DRIVE');
  assert.equal(out.body.result.safetyRisk,false);
  assert.equal(out.body.result.tagStatus,'CHECKED');
  const fluid=out.body.result.tagOverrides.find(o=>o.metric==='brakeFluid');
  assert.ok(fluid,'derived brake-fluid age must reach TAG');
  assert.equal(fluid.severity,'HIGH');
  assert.ok(Number(fluid.value)>24);
  assert.equal(out.capture.calls,1,'HIGH-only evidence is advisory; the model still runs');
});

test('PR-F: a measured zero pad thickness stays numeric and holds on the live lane, even when the provider fails',async()=>{
  // Replaces the retired main.orchestrator zero-pad case on the real diagnose lane.
  for (const opts of [{}, {providerError:Object.assign(new Error('quota'),{status:429})}]) {
    const out=await post(base({componentData:{brakes:{padThicknessMm:0}}}),opts);
    assertHold(out);
    const pad=out.body.result.tagOverrides.find(o=>o.metric==='padThickness');
    assert.ok(pad,'zero pad thickness must reach TAG as data');
    assert.equal(pad.value,0);
    assert.equal(pad.severity,'CRITICAL');
  }
});

test('SAF-003: authority accepts only checked critical TAG and strict local boolean',()=>{
  const {hasDeterministicSafetyHold}=require('../src/core/orchestrator/safety.authority');
  assert.equal(hasDeterministicSafetyHold({localSafetyTriggered:'true',safetyRisk:true}),false);
  assert.equal(hasDeterministicSafetyHold({localSafetyTriggered:true}),true);
  for(const status of ['ERROR','NOT_CHECKED','NO_MEASUREMENTS']){
    assert.equal(hasDeterministicSafetyHold({tag:{status,overrides:[{severity:'CRITICAL'}]}}),false);
  }
  assert.equal(hasDeterministicSafetyHold({tag:{status:'CHECKED',overrides:[{severity:'CRITICAL'}]}}),true);
  assert.equal(hasDeterministicSafetyHold({tag:{status:'CHECKED',overrides:[{severity:'HIGH'}]}}),false);
});

test('SAF-003: combined reported and measured critical evidence retains hazard-specific warning',async()=>{
 const result=assertHold(await post(base({componentData:{brakes:{padThicknessMm:1.5}}},{customerStates:['brake pedal sinks to floor']})));
 assert.match(result.safetyWarning,/sinking brake pedal/i);
 assert.equal(result.tagOverrides[0].value,1.5);
});

test('SAF-001B: model-only risk signal is withheld under a distinct precautionary hold', async()=>{
 const model=JSON.stringify({...JSON.parse(MODEL_SAYS_FINE),safetyRisk:true,notes:'UNSAFE_PROVIDER_SENTINEL take a spin',recommendedTests:['UNSAFE_PROVIDER_SENTINEL'],driveDisposition:'OK_TO_DRIVE'});
 const out=await post(base(),{providerText:model});
 assert.equal(out.status,200);
 assert.equal(out.body.result.driveDisposition,'DO_NOT_DRIVE');
 assert.equal(out.body.result.safetyAuthority,'MODEL_SIGNAL_PRECAUTIONARY_HOLD');
 assert.equal(out.body.result.safetyTriage,'PRECAUTIONARY');
 assert.equal(out.body.result.diagnosisGenerated,false);
 assert.equal(out.body.result.primaryCause,'');
 assert.equal(out.body.result.repairAuthorized,false);
 assert.deepEqual(out.body.result.probability,[]);
 assert.doesNotMatch(JSON.stringify(out.body),/UNSAFE_PROVIDER_SENTINEL|OK_TO_DRIVE/);
 assert.equal(packetFrom(out.capture).deterministic.safetyTriggered,false);
 assert.equal(out.capture.calls,1);
});

test('SAF-001B: a risk signal without a candidate does not earn a retry',async()=>{
 const out=await post(base(),{providerText:JSON.stringify({safetyRisk:true,primaryCause:'Manual inspection required'})});
 assert.equal(out.status,200);
 assert.equal(out.body.result.driveDisposition,'DO_NOT_DRIVE');
 assert.equal(out.body.result.safetyAuthority,'MODEL_SIGNAL_PRECAUTIONARY_HOLD');
 assert.equal(out.capture.calls,1);
});


test('SAF-001B: every existing critical TAG metric maps to the approved conservative hold',async()=>{
 const orchestrator=require('../src/core/orchestrator/deterministic.orchestrator');
 const {TAG_CRITICAL_DISPOSITIONS,tagDrivingDisposition}=require('../src/core/orchestrator/safety.authority');
 const ids=[];
 for(const [component,rules] of Object.entries(orchestrator.SAFETY_RULES)){
   for(const [metric,rule] of Object.entries(rules)){
     if(rule?.severity !== 'CRITICAL')continue;
     const id=component+'.'+metric;ids.push(id);
     const value=rule.value!==undefined?rule.value:rule.min!==undefined?rule.min/2:rule.max+1;
     const out=await post(base({componentData:{[component]:{[metric]:value}}}));
     const result=assertHold(out);
     assert.ok(result.tagOverrides.some(o=>o.component===component&&o.metric===metric&&o.severity==='CRITICAL'),id);
     assert.equal(TAG_CRITICAL_DISPOSITIONS[id],'DO_NOT_DRIVE',id);
   }
 }
 assert.deepEqual(Object.keys(TAG_CRITICAL_DISPOSITIONS).sort(),ids.sort());
 assert.equal(ids.length,13);
 assert.equal(tagDrivingDisposition({status:'CHECKED',overrides:[{component:'future',metric:'newRule',severity:'CRITICAL'}]}),'DO_NOT_DRIVE');
 for(const status of ['ERROR','NOT_CHECKED','NO_MEASUREMENTS'])assert.equal(tagDrivingDisposition({status,overrides:[{severity:'CRITICAL'}]}),'NOT_ASSESSED');
 assert.equal(tagDrivingDisposition({status:'CHECKED',overrides:[{severity:'HIGH'}]}),'NOT_ASSESSED');
});

test('SAF-001B: deterministic evidence outranks an agreeing or contradictory model risk signal',async()=>{
 for(const safetyRisk of [true,false]){
   const providerText=JSON.stringify({...JSON.parse(MODEL_SAYS_FINE),safetyRisk,driveDisposition:'OK_TO_DRIVE'});
   const result=assertHold(await post(base({componentData:{brakes:{padThicknessMm:1.5}}},{customerStates:['brake pedal sinks to floor']}),{providerText}));
   assert.match(result.safetyWarning,/sinking brake pedal/i);
   assert.equal(result.tagOverrides[0].value,1.5);
 }
});

test('SAF-001B: second attempt risk signal remains a hold, even without a candidate',async()=>{
 const out=await post(base(),{providerText:[JSON.stringify({primaryCause:'Manual inspection required',safetyRisk:false}),JSON.stringify({primaryCause:'',safetyRisk:true})]});
 assert.equal(out.status,200);
 assert.equal(out.capture.calls,2);
 assert.equal(out.body.result.safetyAuthority,'MODEL_SIGNAL_PRECAUTIONARY_HOLD');
 assert.equal(out.body.result.driveDisposition,'DO_NOT_DRIVE');
 assert.equal(out.body.result.primaryCause,'');
});

test('SAF-001B: request and provider disposition labels cannot grant clearance or impersonate safety authority',async()=>{
 const out=await post(base({}, {safetyRisk:true,safetyAuthority:'DETERMINISTIC_REPORTED_HOLD',driveDisposition:'OK_TO_DRIVE',diagnosticSafetyHold:true}),{providerText:JSON.stringify({...JSON.parse(MODEL_SAYS_FINE),safetyAuthority:'DETERMINISTIC_REPORTED_HOLD',driveDisposition:'OK_TO_DRIVE',safetyTriage:'DETERMINISTIC',safetyWarning:'Clear to operate'})});
 assert.equal(out.status,200);
 assert.equal(out.body.result.driveDisposition,'NOT_ASSESSED');
 assert.equal(out.body.result.safetyAuthority,undefined);
 assert.equal(out.body.result.safetyTriage,undefined);
 assert.equal(out.body.result.safetyWarning,undefined);
 assert.equal(out.body.result.primaryCause,'Brake noise requires confirmation');
 assert.equal(packetFrom(out.capture).deterministic.safetyTriggered,false);
});

test('SAF-001B: malformed explicit model risk flags fail closed without releasing provider prose',async()=>{
 for(const safetyRisk of ['true','false',1,null,{value:true}]){
   const out=await post(base(),{providerText:JSON.stringify({...JSON.parse(MODEL_SAYS_FINE),safetyRisk,notes:'UNTRUSTED_RISK_FLAG_PROSE'})});
   assert.equal(out.status,500);
   assert.equal(out.body.code,'DIAG_GENERATION_PARSE_FAILED');
   assert.equal(out.body.result,undefined);
   assert.equal(out.capture.calls,1);
   assert.doesNotMatch(JSON.stringify(out.body),/UNTRUSTED_RISK_FLAG_PROSE/);
 }
});

const mazdaTsb = require('./fixtures/mazda-01-005-19.json');
function fixtureEvidence(rows) {
  // Replace only the authenticated database boundary. Both the real corpus
  // adapter and real evidence collector (including cache) execute.
  const corpusPath = require.resolve('../src/services/nhtsa.tsb.corpus');
  const evidencePath = require.resolve('../src/services/vehicle.evidence');
  const oldCorpus = require.cache[corpusPath], oldEvidence = require.cache[evidencePath];
  const restoreDb = stubModule('../src/db', { supabase: {
    from(table) {
      assert.equal(table, 'vehicle_tsb_corpus');
      let selected = [...rows()];
      const q = {
        select() { return q; },
        eq(key, value) { selected = selected.filter(row => row[key] === value); return q; },
        ilike(key, value) { selected = selected.filter(row => String(row[key]).toLowerCase() === String(value).toLowerCase()); return q; },
        limit(n) { return Promise.resolve({ data: selected.slice(0, n), error: null }); }
      };
      return q;
    }
  } });
  try {
    delete require.cache[corpusPath]; delete require.cache[evidencePath];
    return require(evidencePath);
  } finally {
    if (oldCorpus) require.cache[corpusPath] = oldCorpus; else delete require.cache[corpusPath];
    if (oldEvidence) require.cache[evidencePath] = oldEvidence; else delete require.cache[evidencePath];
    restoreDb();
  }
}

function reviewedMazdaRow(overrides = {}) {
  return { ...mazdaTsb.corpusRow, extracted_facts: { tsb_support_v1: { ...mazdaTsb.supportReview, ...overrides } } };
}

const mazdaCase = base({ year: 2018, make: 'Mazda', model: 'CX-5' }, {
  customerStates: ['Check engine light after refueling'],
  dtcEvidence: [{ code: 'P0456', source: 'SCAN_TOOL', verified: true }]
});

const mazdaProvider = JSON.stringify({
  ...JSON.parse(MODEL_SAYS_FINE), primaryCause: 'EVAP vent valve fault',
  secondaryCauses: ['Incomplete fuel cap sealing'],
  probability: [{ cause: 'EVAP vent valve fault', likelihood: 55 }, { cause: 'Incomplete fuel cap sealing', likelihood: 45 }],
  repairSteps: [], recommendedTests: ['Inspect fuel cap sealing', 'Check EVAP for leaks'], notes: 'Confirm using physical observations.'
});

function setFixtureFlag(value) {
  if (value == null) delete process.env.SKSK_TSB_INVESTIGATION_ENABLED;
  else process.env.SKSK_TSB_INVESTIGATION_ENABLED = value;
}

test('issue 211: exact Diagnose route disabled by default, reviewed evidence reorders advisory only, removal restores baseline', async () => {
  const old = process.env.SKSK_TSB_INVESTIGATION_ENABLED;
  const oldLemon = process.env.SKSK_LEMON_SOURCE_ENABLED;
  process.env.SKSK_LEMON_SOURCE_ENABLED = 'false';
  let rows = [reviewedMazdaRow()];
  const evidence = fixtureEvidence(() => rows);
  const opts = { providerText: mazdaProvider, tsbFixtureEvidence: evidence };
  try {
    setFixtureFlag(null);
    const disabled = await post(mazdaCase, opts);
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.result.tsbInvestigation, undefined);
    assert.equal(disabled.body.result.evidence.tsbs[0].bulletinNumber, mazdaTsb.provenance.bulletinNumber);
    assert.doesNotMatch(JSON.stringify(disabled.capture.payload), /tsb_support_v1|candidatePhrases|supportReview/);

    setFixtureFlag('true');
    const enabled = await post(mazdaCase, opts);
    assert.equal(enabled.status, 200);
    const { tsbInvestigation, ...normal } = enabled.body.result;
    assert.equal(tsbInvestigation.mode, 'TSB_INVESTIGATION_ONLY');
    assert.deepEqual(tsbInvestigation.candidates, [
      { cause: 'Incomplete fuel cap sealing', support: 'SUPPORTS', bulletins: [
        { bulletinNumber: '01-005/19', sourceUrl: mazdaTsb.provenance.sourceUrl }
      ] },
      { cause: 'EVAP vent valve fault' }
    ]);
    assert.deepEqual(normal, disabled.body.result);
    assert.deepEqual(enabled.capture.payload, disabled.capture.payload);
    assert.doesNotMatch(JSON.stringify(enabled.body), /tsbRankScore|tsbBoost|tsb_support_v1|supportReview/);

    // Same enabled collector, same case, immediately after removal: no
    // cached or inherited SUPPORTS authority survives.
    rows = [];
    const removed = await post(mazdaCase, opts);
    assert.equal(removed.body.result.tsbInvestigation, undefined);
    assert.deepEqual(removed.body.result.probability, disabled.body.result.probability);
    assert.deepEqual(removed.body.result.diagnosticConfidence, disabled.body.result.diagnosticConfidence);
    assert.equal(removed.body.result.primaryCause, disabled.body.result.primaryCause);
    assert.equal(removed.body.result.repairAuthorized, false);
  } finally {
    setFixtureFlag(old);
    if (oldLemon == null) delete process.env.SKSK_LEMON_SOURCE_ENABLED; else process.env.SKSK_LEMON_SOURCE_ENABLED = oldLemon;
  }
});

test('issue 211: actual Diagnose route excludes unreviewed, invalid-scope, source, DTC, and unrelated candidates; safety wins', async () => {
  const old = process.env.SKSK_TSB_INVESTIGATION_ENABLED, oldLemon = process.env.SKSK_LEMON_SOURCE_ENABLED;
  process.env.SKSK_LEMON_SOURCE_ENABLED = 'false'; setFixtureFlag('true');
  let rows = [reviewedMazdaRow()];
  const evidence = fixtureEvidence(() => rows);
  const opts = { providerText: mazdaProvider, tsbFixtureEvidence: evidence };
  try {
    for (const row of [
      mazdaTsb.corpusRow,
      reviewedMazdaRow({ year: 2017 }),
      reviewedMazdaRow({ scope: 'ENGINE_RESTRICTED' }),
      reviewedMazdaRow({ engine: 'unknown' }),
      reviewedMazdaRow({ documentUrl: 'https://static.nhtsa.gov.example.net/odi/tsbs/2019/MC-10153312-9999.pdf' }),
      reviewedMazdaRow({ bulletinNumber: 'WROTE_THIS' }),
      reviewedMazdaRow({ candidatePhrases: ['not in the bulletin'] }),
      reviewedMazdaRow({ requiredScanDtcs: ['P0300'] }),
      { ...reviewedMazdaRow(), source: 'LEMON_MANUALS' },
      { ...reviewedMazdaRow(), source_url: 'https://example.test/forged.pdf' }
    ]) {
      rows = [row];
      const out = await post(mazdaCase, opts);
      assert.equal(out.status, 200);
      assert.equal(out.body.result.tsbInvestigation, undefined);
    }
    rows = [reviewedMazdaRow()];
    for (const input of [
      { ...mazdaCase, vehicle: { ...mazdaCase.vehicle, year: 2012 } },
      { ...mazdaCase, vehicle: { ...mazdaCase.vehicle, make: 'Honda' } },
      { ...mazdaCase, dtcEvidence: [{ code: 'P0456', source: 'MANUAL_ENTRY', verified: false }] },
      { ...mazdaCase, dtcEvidence: [] }
    ]) {
      const out = await post(input, opts);
      assert.equal(out.status, 200);
      assert.equal(out.body.result.tsbInvestigation, undefined);
    }
    const unrelated = await post(mazdaCase, { ...opts, providerText: JSON.stringify({
      ...JSON.parse(mazdaProvider), primaryCause: 'EVAP vent valve fault',
      probability: [{ cause: 'Fuel cap sealing is not the fault', likelihood: 45 }, { cause: 'EVAP vent valve fault', likelihood: 55 }]
    }) });
    assert.equal(unrelated.body.result.tsbInvestigation, undefined);
    const held = await post({ ...mazdaCase, customerStates: ['Brake pedal sinks to the floor'] }, opts);
    assert.equal(held.body.result.driveDisposition, 'DO_NOT_DRIVE');
    assert.equal(held.body.result.tsbInvestigation, undefined);
    assert.equal(held.capture.calls || 0, 0);
    const forged = await post(mazdaCase, { ...opts, providerText: JSON.stringify({
      ...JSON.parse(mazdaProvider), probability: [{ cause: 'Alternator', likelihood: 100 }],
      tsbInvestigation: { mode: 'TSB_INVESTIGATION_ONLY', candidates: [{ cause: 'Alternator', support: 'SUPPORTS' }] }
    }) });
    assert.equal(forged.body.result.tsbInvestigation, undefined);
  } finally {
    setFixtureFlag(old);
    if (oldLemon == null) delete process.env.SKSK_LEMON_SOURCE_ENABLED; else process.env.SKSK_LEMON_SOURCE_ENABLED = oldLemon;
  }
});
