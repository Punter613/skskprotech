const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync('public/try.html','utf8');
test('tester separates evidence and hypotheses without substituting repair steps', async () => {
  const elements = new Map();
  const make = () => ({value:'',style:{},children:[],replaceChildren(){this.children=[]},append(x){this.children.push(x)},addEventListener(_,fn){this.submit=fn}});
  const get = id => {if(!elements.has(id))elements.set(id,make());return elements.get(id)};
  get('key').value='test'; get('symptoms').value='rough idle';
  const result={primaryCause:'candidate',repairSteps:['replace part'],injectedFieldProtocols:[{source:'KNOWN_PATTERN_HYPOTHESIS',patternName:'historical',possibleCause:'possible fault'}],dtcProvenance:{records:[{code:'P0300',source:'MANUAL_ENTRY',verified:false},{code:'P0171',source:'SCAN_TOOL',verified:true}]}};
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],{document:{getElementById:get,createElement:make},performance:{now:()=>0},AbortSignal,fetch:async url=>({ok:true,json:async()=>url === '/api/test/safety-triage' ? {success:true,triggered:false,result:null} : {success:true,result}})});
  await get('testerForm').submit({preventDefault(){}});
  assert.match(html,/Primary hypothesis — not confirmed/);
  assert.match(get('patterns').children[0].textContent,/historical — possible fault/);
  assert.match(get('excluded').children[0].textContent,/P0300.*not verified scan-tool evidence/);
  assert.equal(get('admitted').children[0].textContent,'P0171');
  assert.equal(get('tests').children[0].textContent,'None supplied');
  assert.equal(get('result').style.display,'block');
});

const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
function harness(fetchImpl, fields = {}) {
  const elements = new Map();
  const make = () => ({value:'',textContent:'',style:{},hidden:false,className:'',children:[],reset(){},replaceChildren(){this.children=[]},append(x){this.children.push(x)},addEventListener(_,fn){this.submit=fn}});
  const get = id => {if(!elements.has(id))elements.set(id,make());return elements.get(id)};
  get('key').value='test';
  for (const [id, value] of Object.entries(fields)) get(id).value = value;
  const calls = [];
  vm.runInNewContext(script,{document:{getElementById:get,createElement:make},performance:{now:()=>0},AbortSignal,fetch:async (url, init) => { calls.push({url, body: JSON.parse(init.body)}); return fetchImpl(url, calls); }});
  return { get, calls, submit: () => get('testerForm').submit({preventDefault(){}}) };
}
const warning = 'Stop driving and arrange towing';
const triageHit = {ok:true,json:async()=>({success:true,triggered:true,result:{safetyRisk:true,safetyWarning:warning}})};
const triageMiss = {ok:true,json:async()=>({success:true,triggered:false,result:null})};

test('triggered safety triage is terminal and never exposes any diagnosis or feedback', async () => {
  const h = harness(url => {
    assert.equal(url, '/api/test/safety-triage');
    return triageHit;
  }, {symptoms:'transmission is slipping, engine revs but the car barely moves', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.deepEqual(h.calls.map(c => c.url), ['/api/test/safety-triage']);
  assert.equal(h.calls[0].body.symptoms[0], 'transmission is slipping, engine revs but the car barely moves');
  assert.equal(h.get('safetyLock').hidden, false);
  assert.equal(h.get('safetyLockText').textContent, warning);
  assert.notEqual(h.get('result').style.display, 'block');
  assert.equal(h.get('feedbackForm').hidden, true);
  assert.match(h.get('status').textContent, /DO NOT DRIVE/);
});

test('diagnose-side lock is terminal even if response contains provider prose or says diagnosis generated', async () => {
  for (const mode of ['safety-only','conflicting-prose','model-hold']) {
    const h = harness(url => {
      if (url === '/api/test/safety-triage') return triageMiss;
      const result = { safetyRisk:true, driveDisposition:'DO_NOT_DRIVE',
        safetyTriage: mode === 'model-hold' ? 'MODEL_REPORTED' : 'DETERMINISTIC',
        diagnosisGenerated:mode !== 'safety-only', safetyWarning:warning,
        primaryCause:'Drive it home gently', recommendedTests:['Road test at 45 mph'],
        notes:'Drive it home gently', secondaryCauses:['Drive for two hours'],
        evidence:{priorConfirmedCases:[{type:'PRIOR_CONFIRMED_CASE',cause:'Road test'}]} };
      return {ok:true,json:async()=>({success:true,result})};
    }, {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento'});
    await h.submit();
    assert.equal(h.get('safetyLock').hidden, false, mode);
    assert.equal(h.get('safetyLockText').textContent, warning, mode);
    assert.equal(h.get('safetyLockNote').textContent, 'Diagnosis unavailable right now; safety guidance above stands.', mode);
    assert.notEqual(h.get('result').style.display, 'block', mode);
    assert.equal(h.get('feedbackForm').hidden, true, mode);
    assert.equal(h.get('cause').textContent, '', mode);
    assert.equal(h.get('tests').children.length, 0, mode);
    assert.equal(h.get('priorCases').children.length, 0, mode);
    assert.match(h.get('status').textContent, /DO NOT DRIVE\. Diagnosis unavailable right now/, mode);
  }
});

test('failed safety preflight never makes the diagnosis request', async () => {
  for (const response of [
    () => { throw new Error('Safety service unavailable'); },
    () => ({ok:false,status:503,json:async()=>({success:false,error:'Safety service unavailable'})}),
    () => ({ok:true,status:200,json:async()=>({success:true,error:'Safety service unavailable'})})
  ]) {
    const h = harness(url => { assert.equal(url, '/api/test/safety-triage'); return response(); },
      {symptoms:'no brakes', year:'2017', make:'Kia', model:'Sorento'});
    await h.submit();
    assert.equal(h.calls.length, 1);
    assert.notEqual(h.get('result').style.display, 'block');
    assert.equal(h.get('feedbackForm').hidden, true);
    assert.match(h.get('status').textContent,/Safety service unavailable/);
  }
});

test('tester never writes server data with innerHTML and the lock has no dismiss control', () => {
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  const lock = html.match(/<section id="safetyLock"[\s\S]*?<\/section>/)[0];
  assert.doesNotMatch(lock, /<button|dismiss/i);
  assert.ok(html.indexOf('id="safetyLock"') < html.indexOf('id="result"'), 'lock renders above the diagnosis');
  assert.match(html, /X-SKSK-API-Key/);
});

// B22 (Brian ruling Dec 23 2026): the page sends the entered text; the server
// accepts commas and rounds tenths down, and rejects anything else.
test('blank mileage is omitted, entered mileage is sent as entered text for the server to parse', async () => {
  const ok = url => url === '/api/test/safety-triage' ? triageMiss : {ok:true,json:async()=>({success:true,result:{primaryCause:'x'}})};
  let h = harness(ok, {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.equal('mileage' in h.calls[1].body, false);
  h = harness(ok, {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento', mileage:'85000'});
  await h.submit();
  assert.equal(h.calls[1].body.mileage, '85000');
  h = harness(ok, {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento', mileage:' 85,000 '});
  await h.submit();
  assert.equal(h.calls[1].body.mileage, '85,000');
});

test('every raw character and comma survives both safety preflight and diagnosis; model limits are disclosed', async () => {
  const ok = url => url === '/api/test/safety-triage' ? triageMiss : {ok:true,json:async()=>({success:true,result:{primaryCause:'x'}})};
  const raw = 'a,b\nb\nc\nd\ne\nf';
  const notes = 'x'.repeat(250);
  const h = harness(ok, {symptoms:raw, notes, year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.deepEqual(h.calls[0].body, {symptoms:[raw],mechanicNotices:[notes]});
  assert.deepEqual(h.calls[1].body.rawObservations, {symptoms:raw,mechanicNotices:notes});
  assert.equal('symptoms' in h.calls[1].body,false,'no conflicting or truncated symptom array');
  assert.equal(h.get('inputNotice').hidden, false);
  assert.match(h.get('inputNotice').textContent, /2 symptom line\(s\).*omitted from model intake/);
  assert.match(h.get('inputNotice').textContent, /after 240 characters/);
});

test('offline fallback receives the same original unsplit observations', async () => {
  const raw = 'a,b\nb\nc\nd\ne\nf';
  const h = harness(url => {
    if (url === '/api/test/safety-triage') return triageMiss;
    if (url === '/api/test/diagnose') return {ok:false,status:503,json:async()=>({success:false,code:'PROVIDER_CAPACITY'})};
    assert.equal(url,'/api/test/offline-assistance');
    return {ok:true,json:async()=>({mode:'OFFLINE_LIMITED_ASSISTANCE',diagnosisGenerated:false,persisted:false,repairAuthorized:false,driveDisposition:'DO_NOT_DRIVE',safety:{safetyWarning:warning}})};
  }, {symptoms:raw, notes:'n1,n2', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.deepEqual(h.calls[2].body.symptoms,[raw]);
  assert.deepEqual(h.calls[2].body.mechanicNotices,['n1,n2']);
  assert.equal(h.get('safetyLock').hidden,false);
  assert.notEqual(h.get('result').style.display,'block');
});

test('API 400 validation errors are shown clearly', async () => {
  const h = harness(url => url === '/api/test/safety-triage' ? triageMiss : {ok:false,status:400,json:async()=>({success:false,error:'Invalid symptoms'})}, {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.match(h.get('status').textContent, /Request rejected \(HTTP 400\): Invalid symptoms/);
});

test('tester feedback carries the traceId of the displayed diagnosis', async () => {
  const elements = new Map();
  const make = () => ({value:'',style:{},children:[],reset(){},replaceChildren(){this.children=[]},append(x){this.children.push(x)},addEventListener(_,fn){this.submit=fn}});
  const get = id => {if(!elements.has(id))elements.set(id,make());return elements.get(id)};
  get('key').value='test'; get('year').value='2017'; get('make').value='Kia'; get('model').value='Sorento'; get('codes').value='P0300';
  const posts=[]; let traceLog={traceId:'TR-19ACB1F2E3D',logs:[]};
  const fetch=async (url,opts)=>{
    if(url==='/api/test/diagnose') return {ok:true,json:async()=>({success:true,result:{primaryCause:'candidate'},traceLog})};
    if(url==='/api/test/feedback'){posts.push(JSON.parse(opts.body));return {ok:true,json:async()=>({success:true,status:'pending_review'})};}
    throw new Error('Unexpected '+url);
  };
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],{document:{getElementById:get,createElement:make},performance:{now:()=>0},AbortSignal,fetch});
  await get('testerForm').submit({preventDefault(){}});
  assert.match(get('trace').textContent,/TR-19ACB1F2E3D/);
  assert.equal(get('feedbackForm').hidden,false);
  get('fbComplaint').value='Rough idle'; get('usefulTest').value='Measure fuel pressure';
  await get('feedbackForm').submit({preventDefault(){}});
  assert.equal(posts[0].traceId,'TR-19ACB1F2E3D');
  assert.equal(get('feedbackStatus').textContent,'Saved for owner review. Not verified knowledge.');
  // A newer diagnosis replaces the link; an unrecognised id is never sent.
  traceLog={traceId:'not-a-trace',logs:[]};
  await get('testerForm').submit({preventDefault(){}});
  get('fbComplaint').value='Rough idle'; get('usefulTest').value='Measure fuel pressure';
  await get('feedbackForm').submit({preventDefault(){}});
  assert.equal('traceId' in posts[1],false);
  assert.equal(posts[1].complaint,'Rough idle');
});

test('guest hold remains terminal for this page, even when retry input changes', async () => {
  for (const first of ['triage', 'diagnose', 'offline']) {
    let held = false;
    const h = harness(url => {
      if (held) throw new Error('The retained guest hold must not dispatch another request');
      if (url === '/api/test/safety-triage') return first === 'triage' ? triageHit : triageMiss;
      if (url === '/api/test/diagnose') return first === 'offline'
        ? {ok:false,status:503,json:async()=>({success:false,code:'PROVIDER_CAPACITY'})}
        : {ok:true,json:async()=>({success:true,result:{driveDisposition:'DO_NOT_DRIVE',safetyWarning:warning}})};
      assert.equal(url, '/api/test/offline-assistance');
      return {ok:true,json:async()=>({mode:'OFFLINE_LIMITED_ASSISTANCE',diagnosisGenerated:false,persisted:false,repairAuthorized:false,driveDisposition:'DO_NOT_DRIVE',safety:{safetyWarning:warning}})};
    }, {symptoms:'brake pedal sinks', year:'2017', make:'Kia', model:'Sorento'});
    await h.submit();
    assert.equal(h.get('safetyLock').hidden, false, first);
    const initialCalls = h.calls.length;
    held = true;
    h.get('symptoms').value = 'rough idle';
    h.get('vin').value = '1HGCM82633A004352';
    h.get('year').value = '2003';
    h.get('make').value = 'Honda';
    h.get('model').value = 'Accord';
    const retry = h.submit();
    assert.equal(h.get('safetyLock').hidden, false, 'pending retry cannot hide prior hold');
    await retry;
    assert.equal(h.calls.length, initialCalls, first);
    assert.equal(h.get('safetyLock').hidden, false, first);
    assert.equal(h.get('safetyLockText').textContent, warning, first);
    assert.equal(h.get('run').disabled, true, first);
    assert.notEqual(h.get('result').style.display, 'block', first);
    assert.equal(h.get('feedbackForm').hidden, true, first);
    await h.get('feedbackForm').submit({preventDefault(){}});
    assert.equal(h.calls.length, initialCalls, 'held diagnosis cannot submit feedback');
  }
});

test('duplicate submit cannot race a pending critical safety response', async () => {
  let resolveTriage;
  const h = harness(url => {
    assert.equal(url, '/api/test/safety-triage');
    return new Promise(resolve => { resolveTriage = resolve; });
  }, {symptoms:'brake pedal sinks', year:'2017', make:'Kia', model:'Sorento'});
  const first = h.submit();
  const resolveFirst = resolveTriage;
  const duplicate = h.submit();
  const count = h.calls.length;
  // Resolve both promises even on the old implementation, so the regression fails cleanly.
  resolveFirst(triageHit);
  resolveTriage(triageHit);
  await Promise.all([first,duplicate]);
  assert.equal(count, 1);
  assert.equal(h.get('safetyLock').hidden, false);
  assert.equal(h.get('run').disabled, true);
});

test('S2: entered measurements go to the diagnosis as vehicle.componentData; blanks are not sent', async () => {
  const ok = url => url === '/api/test/safety-triage' ? triageMiss : {ok:true,json:async()=>({success:true,result:{primaryCause:'x',tagStatus:'NO_MEASUREMENTS'}})};
  let h = harness(ok, {symptoms:'squeal when braking', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.equal('componentData' in h.calls[1].body.vehicle, false);
  assert.equal(h.get('tagRules').children[0].textContent, 'No measurements entered.');
  h = harness(ok, {symptoms:'squeal when braking', year:'2017', make:'Kia', model:'Sorento', mPadMm:'1.5', mTread32:' 4 ', mBatteryV:'12.6', mRotorMm:''});
  await h.submit();
  assert.deepEqual(h.calls[1].body.vehicle.componentData,
    {brakes:{padThicknessMm:1.5}, tires:{treadDepth32nds:4}, electrical:{batteryVoltageV:12.6}});
  assert.equal(h.calls[1].body.vehicle.make, 'Kia');
});

test('PR-A: checked yes/no findings and CO ppm are sent; unchecked boxes are not', async () => {
  const ok = url => url === '/api/test/safety-triage' ? triageMiss : {ok:true,json:async()=>({success:true,result:{primaryCause:'x',tagStatus:'CHECKED'}})};
  let h = harness(ok, {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.equal('componentData' in h.calls[1].body.vehicle, false);
  h = harness(ok, {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento', mCoPpm:'150'});
  for (const id of ['oSteeringLeak','oTransSlip','oExhaustPreCat']) h.get(id).checked = true;
  await h.submit();
  assert.deepEqual(h.calls[1].body.vehicle.componentData,
    {steering:{leak:true}, transmission:{slipDetected:true}, exhaust:{carbonMonoxidePpm:150, leakBeforeCatalytic:true}});
  assert.equal('componentData' in h.calls[0].body, false);
});

test('S2: measurements stay out of offline assistance and triage, and rule results render as text', async () => {
  let h = harness(url => {
    if (url === '/api/test/safety-triage') return triageMiss;
    if (url === '/api/test/diagnose') return {ok:false,status:503,json:async()=>({success:false,code:'PROVIDER_CAPACITY'})};
    return {ok:true,json:async()=>({mode:'OFFLINE_LIMITED_ASSISTANCE',diagnosisGenerated:false,persisted:false,repairAuthorized:false,driveDisposition:'MONITOR',notice:'offline'})};
  }, {symptoms:'squeal', year:'2017', make:'Kia', model:'Sorento', mBrakeFluidMonths:'30'});
  await h.submit();
  assert.deepEqual(h.calls[1].body.vehicle.componentData, {brakes:{brakeFluidAgeMonths:30}});
  assert.equal('componentData' in h.calls[0].body, false);
  assert.equal('componentData' in h.calls[2].body.vehicle, false);
  const result = {primaryCause:'x', tagStatus:'CHECKED', tagOverrides:[{component:'brakes',metric:'brakeFluid',detail:'brakes.brakeFluid: 30 > maximum 24months',requiredAction:'MANDATORY_FLUSH',severity:'HIGH'}]};
  h = harness(url => url === '/api/test/safety-triage' ? triageMiss : {ok:true,json:async()=>({success:true,result})},
    {symptoms:'squeal', year:'2017', make:'Kia', model:'Sorento', mBrakeFluidMonths:'30'});
  await h.submit();
  assert.equal(h.get('tagRules').children[0].textContent, 'brakes.brakeFluid: 30 > maximum 24months — flush (HIGH)');
  h = harness(url => url === '/api/test/safety-triage' ? triageMiss : {ok:true,json:async()=>({success:true,result:{primaryCause:'x',tagStatus:'ERROR'}})},
    {symptoms:'squeal', year:'2017', make:'Kia', model:'Sorento', mBrakeFluidMonths:'30'});
  await h.submit();
  assert.match(h.get('tagRules').children[0].textContent, /Measurement safety check unavailable/);
});

const advisory = {class:'grindingBrakes', message:'Grinding brakes reported: inspect pads and rotors before driving further.'};
test('advisories show in their own panel from triage and diagnosis, deduplicated, as text, without a lock', async () => {
  const h = harness(url => url === '/api/test/safety-triage'
    ? {ok:true,json:async()=>({success:true,triggered:false,result:null,advisories:[advisory]})}
    : {ok:true,json:async()=>({success:true,result:{primaryCause:'x',safetyAdvisories:[advisory,{class:'airbagLight',message:'<b>SRS</b> light on: have the airbag system scanned.'}]}})},
    {symptoms:'brakes grinding, airbag light on', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.equal(h.get('advisories').hidden, false);
  assert.deepEqual(h.get('advisoryList').children.map(li => li.textContent), [advisory.message, '<b>SRS</b> light on: have the airbag system scanned.']);
  assert.equal(h.get('safetyLockText').textContent, '', 'no lock');
  assert.equal(h.get('result').style.display, 'block');
  assert.equal(h.get('run').disabled, false);
});

test('triage advisories survive the offline fallback; none means the panel stays hidden', async () => {
  let h = harness(url => {
    if (url === '/api/test/safety-triage') return {ok:true,json:async()=>({success:true,triggered:false,result:null,advisories:[advisory]})};
    if (url === '/api/test/diagnose') return {ok:false,status:503,json:async()=>({success:false,code:'PROVIDER_CAPACITY'})};
    return {ok:true,json:async()=>({mode:'OFFLINE_LIMITED_ASSISTANCE',diagnosisGenerated:false,persisted:false,repairAuthorized:false,driveDisposition:'MONITOR',notice:'offline'})};
  }, {symptoms:'brakes grinding', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.equal(h.get('advisories').hidden, false);
  assert.equal(h.get('advisoryList').children[0].textContent, advisory.message);
  h = harness(url => url === '/api/test/safety-triage' ? triageMiss : {ok:true,json:async()=>({success:true,result:{primaryCause:'x'}})},
    {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.equal(h.get('advisories').hidden, true);
});

test('a diagnose-side hold clears advisories already shown; the lock carries the instruction', async () => {
  const h = harness(url => url === '/api/test/safety-triage'
    ? {ok:true,json:async()=>({success:true,triggered:false,result:null,advisories:[advisory]})}
    : {ok:true,json:async()=>({success:true,result:{driveDisposition:'DO_NOT_DRIVE',safetyTriage:'DETERMINISTIC',safetyWarning:warning,safetyAdvisories:[advisory]}})},
    {symptoms:'brakes grinding', year:'2017', make:'Kia', model:'Sorento', mPadMm:'1'});
  await h.submit();
  assert.equal(h.get('safetyLock').hidden, false);
  assert.equal(h.get('advisories').hidden, true);
  assert.equal(h.get('advisoryList').children.length, 0);
});


test('#210: guest failure and offline assistance retain sanitized trace and elapsed category, no candidate',async()=>{
  for(const category of ['INVALID_PROVIDER_RESPONSE','PROVIDER_TIMEOUT']){
    const capacity=category==='PROVIDER_TIMEOUT';
    const h=harness(url=>{
      if(url==='/api/test/safety-triage')return triageMiss;
      if(url==='/api/test/diagnose')return {ok:false,status:capacity?503:500,json:async()=>({success:false,code:capacity?'PROVIDER_CAPACITY':'DIAG_GENERATION_PARSE_FAILED',failureCategory:category,trace:'TR-0123456789ABCDEF',elapsedMs:1200,details:'PRIVATE_FIXTURE_TOKEN'})};
      return {ok:true,json:async()=>({mode:'OFFLINE_LIMITED_ASSISTANCE',diagnosisGenerated:false,persisted:false,repairAuthorized:false,notice:'Limited guidance'})};
    },{symptoms:'Rough idle',year:'2016',make:'BMW',model:'328i'});
    await h.submit();
    assert.match(h.get('status').textContent,capacity?/timed out/:/unusable response/);
    assert.match(h.get('status').textContent,/Trace TR-0123456789ABCDEF/);assert.match(h.get('status').textContent,/Server elapsed 1.2s/);
    assert.doesNotMatch(h.get('status').textContent,/PRIVATE_FIXTURE_TOKEN/);assert.notEqual(h.get('result').style.display,'block');assert.equal(h.get('feedbackForm').hidden,true);
  }
});


test('#210: failed offline fallback never renders a false result or feedback',async()=>{
  const h=harness(url=>{
    if(url==='/api/test/safety-triage')return triageMiss;
    if(url==='/api/test/diagnose')return {ok:false,status:503,json:async()=>({success:false,code:'PROVIDER_CAPACITY',failureCategory:'PROVIDER_TIMEOUT',trace:'TR-0123456789ABCDEF',elapsedMs:900})};
    throw new Error('PRIVATE_FIXTURE_TOKEN');
  },{symptoms:'Rough idle',year:'2016',make:'BMW',model:'328i'});
  await h.submit();
  assert.match(h.get('status').textContent,/timed out.*Limited assistance unavailable/);
  assert.doesNotMatch(h.get('status').textContent,/PRIVATE_FIXTURE_TOKEN/);
  assert.notEqual(h.get('result').style.display,'block');assert.equal(h.get('feedbackForm').hidden,true);
});
