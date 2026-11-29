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
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],{document:{getElementById:get,createElement:make},performance:{now:()=>0},AbortSignal,fetch:async()=>({ok:true,json:async()=>({success:true,result})})});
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

test('triggered safety triage shows a DO NOT DRIVE lock, then still renders the diagnosis under it', async () => {
  const diagnosis = {safetyRisk:true,urgency:'immediate',driveDisposition:'DO_NOT_DRIVE',safetyTriage:'DETERMINISTIC',diagnosticStatus:'SAFETY_FIRST_DIAGNOSIS',diagnosisGenerated:true,safetyWarning:warning,
    primaryCause:'Ignition coil misfire',recommendedTests:['Swap coil and read misfire counters at idle','Road test at 45 mph'],secondaryCauses:['Plug wear','Hesitates on the highway'],notes:'Check coil. Drive it home gently.'};
  let lockedBeforeDiagnose = null;
  const h = harness((url, calls) => {
    if (url === '/api/test/safety-triage') return triageHit;
    assert.equal(url, '/api/test/diagnose');
    lockedBeforeDiagnose = h.get('safetyLock').hidden === false && h.get('safetyLockText').textContent === warning;
    return {ok:true,json:async()=>({success:true,result:diagnosis,traceLog:{traceId:'TR-1'}})};
  }, {symptoms:'check engine light flashing', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.deepEqual(h.calls.map(c => c.url), ['/api/test/safety-triage','/api/test/diagnose'], 'triage no longer returns early');
  assert.equal(lockedBeforeDiagnose, true, 'safety lock shows before the AI call');
  assert.equal(h.get('safetyLock').hidden, false, 'lock persists after the diagnosis renders');
  assert.equal(h.get('safetyLockText').textContent, warning);
  assert.equal(h.get('risk').textContent, 'DO NOT DRIVE');
  assert.equal(h.get('cause').textContent, 'Ignition coil misfire');
  assert.deepEqual(h.get('tests').children.map(c => c.textContent), ['Swap coil and read misfire counters at idle']);
  assert.deepEqual(h.get('alternatives').children.map(c => c.textContent), ['Plug wear']);
  assert.equal(h.get('notesOut').textContent, 'Check coil.');
  assert.equal(h.get('result').style.display, 'block');
  assert.equal(h.get('feedbackForm').hidden, false);
  assert.match(h.get('status').textContent, /DO NOT DRIVE/);
});

test('safety lock stays when the diagnosis is unavailable (diagnosisGenerated false or provider failure)', async () => {
  for (const mode of ['safety-only', 'throw', 'http503']) {
    const h = harness(url => {
      if (url === '/api/test/safety-triage') return triageHit;
      if (mode === 'throw') throw new Error('Provider offline');
      if (mode === 'http503') return {ok:false,status:503,json:async()=>({success:false,error:'Diagnosis temporarily unavailable'})};
      return {ok:true,json:async()=>({success:true,result:{safetyRisk:true,driveDisposition:'DO_NOT_DRIVE',safetyTriage:'DETERMINISTIC',diagnosisGenerated:false,safetyWarning:warning}})};
    }, {symptoms:'brake pedal sinks to the floor', year:'2017', make:'Kia', model:'Sorento'});
    await h.submit();
    assert.equal(h.get('safetyLock').hidden, false, mode);
    assert.equal(h.get('safetyLockText').textContent, warning, mode);
    assert.equal(h.get('safetyLockNote').textContent, 'Diagnosis unavailable right now; safety guidance above stands.', mode);
    assert.notEqual(h.get('result').style.display, 'block', mode);
    assert.equal(h.get('feedbackForm').hidden, true, mode);
    assert.match(h.get('status').textContent, /DO NOT DRIVE\. Diagnosis unavailable right now/, mode);
  }
});

test('tester never writes server data with innerHTML and the lock has no dismiss control', () => {
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  const lock = html.match(/<section id="safetyLock"[\s\S]*?<\/section>/)[0];
  assert.doesNotMatch(lock, /<button|dismiss/i);
  assert.ok(html.indexOf('id="safetyLock"') < html.indexOf('id="result"'), 'lock renders above the diagnosis');
  assert.match(html, /X-SKSK-API-Key/);
});

test('blank mileage is omitted, entered mileage is sent as a number', async () => {
  const ok = url => url === '/api/test/safety-triage' ? triageMiss : {ok:true,json:async()=>({success:true,result:{primaryCause:'x'}})};
  let h = harness(ok, {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.equal('mileage' in h.calls[1].body, false);
  h = harness(ok, {symptoms:'rough idle', year:'2017', make:'Kia', model:'Sorento', mileage:'85000'});
  await h.submit();
  assert.equal(h.calls[1].body.mileage, 85000);
});

test('extra symptom lines beyond the tester limit are reported, not silently dropped; all lines are safety-checked', async () => {
  const ok = url => url === '/api/test/safety-triage' ? triageMiss : {ok:true,json:async()=>({success:true,result:{primaryCause:'x'}})};
  const h = harness(ok, {symptoms:'a\nb\nc\nd\ne\nf', notes:'n1', year:'2017', make:'Kia', model:'Sorento'});
  await h.submit();
  assert.equal(h.calls[0].body.symptoms.length, 6, 'safety triage sees every line');
  assert.equal(h.calls[1].body.symptoms.length, 4);
  assert.equal(h.get('inputNotice').hidden, false);
  assert.match(h.get('inputNotice').textContent, /2 symptom line\(s\).*not sent/);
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
