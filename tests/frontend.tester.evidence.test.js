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

test('tester displays explicit stop-driving warning on success and provider failure', async () => {
  const elements = new Map();
  const make = () => ({value:'',style:{},children:[],reset(){},replaceChildren(){this.children=[]},append(x){this.children.push(x)},addEventListener(_,fn){this.submit=fn}});
  const get = id => {if(!elements.has(id))elements.set(id,make());return elements.get(id)};
  get('key').value='test'; get('symptoms').value='flashing CEL';
  const warning='Stop driving and arrange towing';
  let fail=false;
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],{document:{getElementById:get,createElement:make},performance:{now:()=>0},AbortSignal,fetch:async url=>{if(url!=='/api/test/safety-triage'){if(fail)throw new Error('Provider offline');throw new Error('Unexpected diagnosis request')}return {ok:true,json:async()=>({success:true,triggered:true,result:{safetyRisk:true,safetyWarning:warning}})}}});
  await get('testerForm').submit({preventDefault(){}});
  assert.equal(get('risk').textContent,warning);
  fail=true;
  await get('testerForm').submit({preventDefault(){}});
  assert.match(get('risk').textContent,/Stop driving/);
  assert.equal(get('feedbackForm').hidden,true);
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
