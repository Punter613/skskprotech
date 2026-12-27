'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const html=fs.readFileSync(path.join(__dirname,'../public/lifecycle.html'),'utf8');
const script=html.slice(html.indexOf('<script>')+8,html.indexOf('</script>',html.indexOf('<script>')));
const atomic=fs.readFileSync(path.join(__dirname,'../public/js/atomic-evidence-ui.js'),'utf8');
function harness(useAtomic=true){
  const elements=new Map(),requests=[];
  const get=id=>{if(!elements.has(id))elements.set(id,{
    value:'',textContent:'',innerHTML:'',hidden:false,disabled:false,dataset:{},style:{},listeners:{},
    classList:{add(){},remove(){},toggle(){},contains(){return false}},
    addEventListener(event,listener){this.listeners[event]=listener},replaceChildren(){this.innerHTML=''},
    closest(){return{insertAdjacentElement(){}}}
  });return elements.get(id)};
  get('newJob').textContent='🧹 Clear / New Job';
  get('diag').textContent='🔍 Run Diagnosis';get('decodeVin').textContent='Decode';
  get('translateSymptoms').textContent='Translate';get('saveTests').textContent='Save';
  const ctx=vm.createContext({
    navigator:{},location:{hostname:'localhost'},AbortController,AbortSignal,setTimeout,clearTimeout,crypto:{randomUUID},
    window:{navigator:{},location:{href:''},addEventListener(){},scrollTo(){},SKSKEscape:require('../public/js/sksk-escape.js')},
    document:{getElementById:get,querySelector:()=>null,querySelectorAll:()=>[],createElement:()=>({style:{}})},
    SKSKAuth:{request(url,opts){return new Promise(resolve=>requests.push({
      url,opts,body:opts.body?JSON.parse(opts.body):null,finish(data,status=200){resolve({ok:status<400,status,text:async()=>JSON.stringify(data)})}
    }))}}
  });
  const run=code=>vm.runInContext(code,ctx);
  run(script);if(useAtomic)run(atomic);
  const hydrate=(id='job-A',status='INVOICED')=>{
    ctx.fixture={success:true,job:{jobId:id,status,revision:4,
      vehicle:{vin:'1FTFW1ET1EFA00001',year:2014,make:'Ford',model:'F150',engine:'5.0',mileage:123456},
      customer:{name:'Old customer',phone:'5550100'},intake:{customerStates:['old complaint'],mechanicNotices:['old finding'],dtcEvidence:[{code:'P0171',source:'SCAN_TOOL'}]},
      diagnosis:{result:{primaryCause:'Old fault',recommendedTests:['Old pressure test'],diagnosisGenerated:true}},
      tests:[{id:'old-test',name:'Old test',result:'old evidence',evidenceRole:'CONFIRMS',confirmedFault:'Old fault'}],
      ...(status==='INVOICED'?{verifiedCase:{ok:true},verification:{confirmedCause:'Old fault'},estimate:{diagnosis:'Old fault',total:123}}:{})
    }};
    run('hydrateResumedJob(fixture)');
    get('resumeStatus').textContent='Resumed '+id;
  };
  return {get,run,requests,hydrate,clear(){get('newJob').onclick();get('newJob').onclick()}};
}
const flush=()=>new Promise(r=>setImmediate(r));
test('Clear / New Job uses a deliberate second tap, never a blocking native confirm',()=>{
  const block=html.slice(html.indexOf('function reset(){'),html.indexOf('function captureJobContext'));
  assert.doesNotMatch(block,/\bconfirm\s*\(/);
  const h=harness();h.hydrate();
  h.get('newJob').onclick();
  assert.equal(h.run('jobId'),'job-A');assert.equal(h.get('vin').value,'1FTFW1ET1EFA00001');
  assert.equal(h.requests.length,0);
  h.get('newJob').onclick();
  assert.equal(h.run('jobId'),null);assert.equal(h.get('vin').value,'');assert.equal(h.requests.length,0);
});
for(const status of ['TESTING','INVOICED']){
 test('fresh job clears all prior intake, evidence, pricing, truth and status after '+status,()=>{
  const h=harness();h.hydrate('job-A',status);
  const blank=['resumeJobId','customerName','customerPhone','vin','year','make','model','engine','mileage','codes','symptoms','notes','quickQuestion','extra','cause','conclusion','mPadMm','mRotorMm','mBrakeFluidMonths','mTread32','mSteeringIn','mBatteryV','mAlternatorV','labor','parts'];
  blank.forEach(id=>h.get(id).value='OLD');
  Object.assign(h.get('symptoms').dataset,{aiTranslation:'OLD',aiKeywords:'OLD',aiTranslated:'1'});
  Object.assign(h.get('extra').dataset,{evidenceId:'old-id',evidenceJobId:'job-A'});
  h.get('tests').innerHTML='OLD test rows';h.get('extra').disabled=true;h.get('lockedCause').textContent='OLD fault';
  for(const id of ['diagOut','quickAskOut','unverifiedOut','testOut','invoiceOut','estimateOut'])h.get(id).innerHTML='OLD';
  for(const id of ['resumeStatus','verifyStatus','estimateStatus','invoiceStatus','tagInputStatus']){h.get(id).textContent='OLD';h.get(id).className='status ok'}
  const epoch=h.run('vehicleEpoch');h.clear();
  assert.equal(h.run('vehicleEpoch'),epoch+1);assert.equal(h.run('diagnosisVehicleKey'),null);
  for(const id of blank)assert.equal(h.get(id).value,'',id);
  for(const id of ['diagOut','quickAskOut','unverifiedOut','testOut','invoiceOut','estimateOut','tests'])assert.equal(h.get(id).innerHTML,'',id);
  for(const id of ['testCard','verifyCard','estimateCard','invoiceCard'])assert.equal(h.get(id).hidden,true,id);
  for(const id of ['resumeStatus','verifyStatus','estimateStatus','invoiceStatus','tagInputStatus'])assert.doesNotMatch(h.get(id).textContent,/OLD/,id);
  assert.equal(h.get('lockedCause').textContent,'—');assert.equal(h.get('candidate').dataset.stale,'1');
  assert.equal(h.get('jobBadge').textContent,'NEW JOB');assert.equal(h.get('contextTruth').textContent,'UNVERIFIED');assert.equal(h.get('dtcSource').value,'MANUAL_ENTRY');assert.equal(h.get('verify').disabled,true);
  assert.equal(h.get('extra').disabled,false);assert.deepEqual(h.get('extra').dataset,{});assert.deepEqual(h.get('symptoms').dataset,{});
  assert.equal(h.run('jobId===null&&lastDiagnosis===null&&lastEstimate===null&&testCount===0&&savedTests.length===0&&currentDiagnosisRevision===1&&furthestStage===0'),true);
  assert.equal(h.requests.length,0,'reset does not alter the server');
 });
}
for(const [outcome,status] of [[{success:true,jobId:'old-job',result:{primaryCause:'OLD'}},200],[{error:'old acknowledgement lost'},503]]){
 test('confirmed clear aborts old browser diagnosis and fences its late '+status+' result/finally',async()=>{
  const h=harness();h.get('make').value='Ford';
  const old=h.run("$('diag').onclick()");await flush();assert.equal(h.requests.length,1);
  const first=h.requests[0];assert.equal(first.url,'/api/diagnose');h.get('newJob').onclick();
  assert.equal(h.get('diag').disabled,true);assert.match(h.get('diagStatus').textContent,/may already have created a job/);
  h.get('newJob').onclick();assert.equal(first.opts.signal.aborted,true);assert.equal(h.run('diagnosisIntent'),null);
  assert.equal(h.get('diag').disabled,false);
  h.get('make').value='Honda';const next=h.run("$('diag').onclick()");await flush();
  assert.equal(h.requests.length,2);assert.notEqual(h.requests[1].body.requestId,first.body.requestId);
  first.finish(outcome,status);await old;
  assert.equal(h.get('diag').disabled,true);assert.equal(h.run('diagnosisInFlight'),true);assert.equal(h.run('jobId'),null);
  assert.equal(h.run('diagnosisIntent.body.requestId'),h.requests[1].body.requestId);
  h.requests[1].finish({success:true,jobId:'new-job',result:{primaryCause:'NEW',recommendedTests:['New test'],diagnosisGenerated:true}});await next;
  assert.equal(h.run('jobId'),'new-job');assert.equal(h.get('diag').disabled,false);assert.match(h.get('diagOut').innerHTML,/NEW/);
 });
}
test('clear during safety triage never dispatches the abandoned diagnosis',async()=>{
 const h=harness();h.get('symptoms').value='old complaint';const old=h.run("$('diag').onclick()");await flush();
 assert.equal(h.requests[0].url,'/api/safety-triage');h.clear();h.requests[0].finish({triggered:true,result:{safetyWarning:'OLD WARNING'}});await old;
 assert.equal(h.requests.length,1);assert.equal(h.get('safetyLock').hidden,true);assert.equal(h.get('diag').disabled,false);
});
const cases=[
 {id:'decodeVin',prepare:h=>{h.get('vin').value='1FTFW1ET1EFA00001'},response:{vehicle:{vin:'1FTFW1ET1EFA00001',year:2014,make:'Ford',model:'F150'}}},
 {id:'translateSymptoms',prepare:h=>{h.get('symptoms').value='fixture complaint'},response:{status:'TRANSLATED',translated:'fixture translation'}},
 {id:'saveTests',prepare:h=>{h.get('extra').value='Measured physical evidence'},response:{tests:[],evidenceSavedCount:0}},
 {id:'unverifiedDiagnosis',prepare:h=>{h.get('extra').value='Measured physical evidence'},response:{diagnosisState:'UNVERIFIED_DIAGNOSIS',diagnosisRevision:2,unverifiedDiagnosis:{mostLikelyCause:'fixture new'}}},
 {id:'saveTests',useAtomic:false,prepare:h=>{h.get('extra').value='Measured physical evidence'},response:{test:{id:'fixture'}}}
];
for(const c of cases)test(c.id+(c.useAtomic===false?' fallback':'')+' stale completion cannot restore controls owned by the next job',async()=>{
 const h=harness(c.useAtomic!==false);h.hydrate('job-A','TESTING');c.prepare(h);
 const old=h.run("$('"+c.id+"').onclick()");await flush();assert.equal(h.requests.length,1);assert.equal(h.get(c.id).disabled,true);
 h.clear();assert.equal(h.get(c.id).disabled,false);h.hydrate('job-B','TESTING');c.prepare(h);
 const latest=h.run("$('"+c.id+"').onclick()");await flush();assert.equal(h.requests.length,2);const label=h.get(c.id).textContent;
 h.requests[0].finish(c.response);await old;assert.equal(h.get(c.id).disabled,true);assert.equal(h.get(c.id).textContent,label);assert.equal(h.run('jobId'),'job-B');
 if(c.useAtomic===false)assert.equal(h.get('extra').disabled,true,'old finally cannot unlock the new evidence submission');
 h.requests[1].finish(c.response);await latest;assert.equal(h.get(c.id).disabled,false);
});
