'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const html=fs.readFileSync(path.join(__dirname,'../public/lifecycle.html'),'utf8');
const helper=html.match(/const DIAGNOSE_TIMEOUT_MS=[\s\S]*?(?=\$\('diag'\)\.onclick)/);
assert.ok(helper,'diagnosis timeout helper must exist');
function harness(post,extra={}){
  const ctx={AbortController,setTimeout,clearTimeout,post,Error,JSON,Number,String,...extra};
  vm.runInNewContext(helper[0],ctx);
  return ctx;
}
test('timeout is named, aborts the actual request signal and permits retry',async()=>{
  let attempts=0,aborts=0;
  const ctx=harness((url,payload,opts)=>{
    attempts++;
    assert.equal(url,'/api/diagnose');
    assert.ok(opts.signal,'signal must reach post wrapper');
    if(attempts===2)return Promise.resolve({jobId:'RECOVERED'});
    return new Promise((resolve,reject)=>{
      opts.signal.addEventListener('abort',()=>{aborts++;const err=new Error('aborted');err.name='AbortError';reject(err)},{once:true});
    });
  });
  const first=await vm.runInNewContext('runDiagnoseRequest({},5).then(()=>null,e=>({message:e.message,code:e.code}))',ctx);
  assert.equal(first.code,'DIAGNOSE_TIMEOUT');
  assert.match(first.message,/server may have created a job/i);
  assert.equal(aborts,1,'timeout must abort request, not merely unlock UI');
  const second=await vm.runInNewContext('runDiagnoseRequest({},5)',ctx);
  assert.equal(second.jobId,'RECOVERED');
  assert.equal(attempts,2);
});
test('network failure remains distinguishable from timeout',async()=>{
  const ctx=harness(()=>Promise.reject(new Error('network offline')));
  const error=await vm.runInNewContext('runDiagnoseRequest({},50).then(()=>null,e=>e.message)',ctx);
  assert.equal(error,'network offline');
});
test('lifecycle handler has an in-flight guard, releases it in finally, and preserves epoch checks',()=>{
  const handler=html.match(/\$\('diag'\)\.onclick=async\(\)=>\{[^\n]+/);
  assert.ok(handler);
  assert.match(handler[0],/if\(diagnosisInFlight\)return;handleVehicleIdentityChange\(\);diagnosisInFlight=true;\$\('diag'\)\.disabled=true/);
  assert.match(handler[0],/await runDiagnoseRequest\(intent\.body,DIAGNOSE_TIMEOUT_MS,run\.signal\)/);
  assert.match(handler[0],/finally\{if\(diagnosisController===run\)\{diagnosisController=null;diagnosisInFlight=false;\$\('diag'\)\.disabled=false;\$\('diag'\)\.textContent=diagnosisRetryLabel\(\);renderVehicleDraftQuarantine\(\)\}\}/);
  assert.match(handler[0],/requestEpoch!==vehicleEpoch\|\|requestVehicleKey!==vehicleIdentityKey\(\)/);
});
test('post forwards options, including AbortSignal, into SKSKAuth.request',()=>{
  assert.match(html,/async function post\(path,body,options=\{\}\)/);
  assert.match(html,/body:JSON\.stringify\(body\),\.\.\.options/);
});

// B1 diagnostic browser idempotency (#366).
const uuids=['0f8fad5b-d9cb-469f-a165-70867728950e','7c9e6679-7425-40de-944b-e07fc1f90ae7'];
function keyed(){let n=0;return harness(()=>{throw new Error('unused')},{crypto:{randomUUID:()=>uuids[n++]}})}
test('a diagnosis intention carries one secure request ID and preserves the exact original intake',()=>{
  const ctx=keyed();
  const first=vm.runInNewContext('diagnosisAttempt({vin:"1",symptoms:["no brakes"]})',ctx);
  assert.equal(first.body.requestId,uuids[0]);
  assert.deepEqual(JSON.parse(JSON.stringify(first.body)),{vin:'1',symptoms:['no brakes'],requestId:uuids[0]});
  const again=vm.runInNewContext('diagnosisAttempt({vin:"1",symptoms:["no brakes"]})',ctx);
  assert.equal(again,first,'an unresolved retry must reuse the same key and body');
  const changed=vm.runInNewContext('(()=>{try{diagnosisAttempt({vin:"2"});return null}catch(e){return e.code}})()',ctx);
  assert.equal(changed,'DIAGNOSIS_INTENT_PENDING','changed intake cannot silently replace an unresolved request');
});
test('no insecure fallback when randomUUID is unavailable or malformed',()=>{
  for(const crypto of [undefined,{randomUUID:()=>'not-a-uuid'},{randomUUID:()=>{throw new Error('x')}}]){
    const ctx=harness(()=>{},{crypto});
    const code=vm.runInNewContext('(()=>{try{diagnosisAttempt({});return null}catch(e){return e.code}})()',ctx);
    assert.equal(code,'DIAGNOSIS_KEY_UNAVAILABLE');
    assert.equal(vm.runInNewContext('diagnosisIntent',ctx),null);
  }
});
test('ambiguous outcomes keep the intention; identified or definite outcomes retire it',()=>{
  const cases=[
    [{},false],                                                     // network failure / timeout
    [{status:429,data:{error:'rate'}},false],
    [{status:503,data:{code:'PERSISTENCE_WRITE_FAILED'}},false],    // lost acknowledgement possible
    [{status:502,data:{error:'<html>'}},false],
    [{status:503,data:{code:'PROVIDER_CAPACITY',jobId:'SKSK-D-'+'A'.repeat(32)}},true],
    [{status:409,data:{code:'DIAGNOSIS_CREATION_ALREADY_EXISTS',jobId:'SKSK-D-'+'B'.repeat(32)}},true],
    [{status:409,data:{code:'DIAGNOSIS_CREATION_KEY_REUSED'}},true],
    [{status:400,data:{code:'INVALID_DIAGNOSIS_CREATION_KEY'}},true],
    [{ok:true,data:{jobId:'SKSK-D-'+'C'.repeat(32)}},true]
  ];
  for(const [outcome,retired] of cases){
    const ctx=keyed();
    ctx.outcome=outcome;
    vm.runInNewContext('globalThis.intent=diagnosisAttempt({vin:"1"})',ctx);
    vm.runInNewContext('settleDiagnosisIntent(intent,outcome)',ctx);
    assert.equal(vm.runInNewContext('diagnosisIntent===null',ctx),retired,JSON.stringify(outcome));
  }
});
test('a stale attempt cannot retire a newer intention',()=>{
  const ctx=keyed();
  vm.runInNewContext('globalThis.old={snapshot:"x",body:{}};globalThis.intent=diagnosisAttempt({vin:"1"})',ctx);
  assert.equal(vm.runInNewContext('settleDiagnosisIntent(old,{ok:true})',ctx),false);
  assert.equal(vm.runInNewContext('diagnosisIntent===intent',ctx),true);
});
test('409 recovery exposes identity and fails closed on safety; never a diagnosis candidate',()=>{
  const ctx=harness(()=>{});
  const id='SKSK-D-'+'0123456789ABCDEF'.repeat(2);
  const run=data=>vm.runInNewContext('diagnosisCreationRecovery(err)',Object.assign(ctx,{err:{status:409,data}}));
  const clear=run({code:'DIAGNOSIS_CREATION_ALREADY_EXISTS',jobId:id,status:'testing',safetyDisposition:'NO_RECORDED_HOLD',result:{primaryCause:'stale'}});
  assert.deepEqual(JSON.parse(JSON.stringify(clear)),{jobId:id,status:'TESTING',held:false,safetyWarning:''});
  assert.equal(run({code:'DIAGNOSIS_CREATION_ALREADY_EXISTS',jobId:id,status:'TESTING',safetyDisposition:'DO_NOT_DRIVE',safetyWarning:'DO NOT DRIVE.'}).held,true);
  assert.equal(run({code:'DIAGNOSIS_CREATION_ALREADY_EXISTS',jobId:id,status:'TESTING'}).held,true,'missing disposition must not read as clear');
  assert.equal(run({code:'DIAGNOSIS_CREATION_ALREADY_EXISTS',jobId:'SKSK-20261221-ABC123'}),null,'legacy identity is not keyed recovery');
  assert.equal(run({code:'DIAGNOSIS_CREATION_KEY_REUSED'}),null);
  assert.equal(vm.runInNewContext('diagnosisCreationRecovery({status:500,data:{code:"DIAGNOSIS_CREATION_ALREADY_EXISTS",jobId:"'+id+'"}})',ctx),null);
});
test('diagnosis handler routes 409 recovery before error and offline paths and keeps prior holds',()=>{
  const handler=html.match(/\$\('diag'\)\.onclick=async\(\)=>\{[^\n]+/)[0];
  const recovery=handler.indexOf('diagnosisCreationRecovery(e)');
  assert.ok(recovery>0);
  assert.ok(recovery<handler.indexOf("PROVIDER_CAPACITY"),'409 recovery must precede the offline fallback');
  assert.ok(handler.indexOf('settleDiagnosisIntent(intent,{status:e.status,data:e.data})')<handler.indexOf('if(requestEpoch!==vehicleEpoch',handler.indexOf('catch(e){settle')),'settle before epoch drop');
  assert.match(handler,/applyDiagnosisRecovery\(recovered,locked\|\|priorHold\)/);
  const apply=html.match(/function applyDiagnosisRecovery[\s\S]*?\n\}/)[0];
  assert.doesNotMatch(apply,/post\(|runDiagnoseRequest|clearSafetyLock|hydrateResumedJob|getJson/,'recovery must not redispatch, auto-resume or release a hold');
  assert.match(apply,/\$\('resumeJobId'\)\.value=r\.jobId/);
  assert.doesNotMatch(html,/localStorage\.setItem\([^)]*(?:requestId|diagnosisIntent)/);
  assert.doesNotMatch(html,/sessionStorage[^;]*diagnosisIntent/);
});
test('Clear / New Job warns before discarding an unresolved diagnosis request',()=>{
  const nj=html.match(/\$\('newJob'\)\.onclick=[^\n]+/)[0];
  assert.match(nj,/diagnosisIntent\?'An unconfirmed diagnosis request may already have created a job/);
  assert.match(nj,/diagnosisController=null;diagnosisInFlight=false;diagnosisIntent=null;reset\(\);abandoned\?\.abort\(\)/);
});

// B1 Command Center diagnostic idempotency (#367): public/js/diag-estimate-lifecycle.js
// is the live Diagnose handler on index.html (capture-phase intercept).
const commandCenterJs=fs.readFileSync(path.join(__dirname,'../public/js/diag-estimate-lifecycle.js'),'utf8');
const UUID_V4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CC_KEYED_ID='SKSK-D-'+'FEDCBA9876543210'.repeat(2);
function commandCenter({symptoms=''}={}){
  const els=new Map();
  const make=id=>({id,value:'',textContent:'',innerHTML:'',className:'',disabled:false,dataset:{aiTranslated:'1'},children:[],parentNode:null,
    append(...nodes){nodes.forEach(n=>{n.parentNode=this;this.children.push(n);if(n.id)els.set(n.id,n)})},appendChild(n){this.append(n)},
    insertBefore(n){this.append(n)},remove(){els.delete(this.id)},setAttribute(){},scrollIntoView(){},querySelector:()=>null,classList:{add(){},remove(){}}});
  const get=id=>{if(!els.has(id))els.set(id,make(id));return els.get(id)};
  get('diagSymptoms').value=symptoms;get('diagVin').value='1FTFW1E50PFA00000';['skskSafetyLockHost','diagnoseResult','btnDiagnose','diagNotes','diagCodes','diagMileage'].forEach(get);
  const requests=[],writes=[],polls=[];let capture=null;
  const store=new Map();
  // Stride R1: attempt-status polls are answered here (default: no job
  // recorded) and kept out of `requests`; backoff timers run immediately.
  const control={attemptStatus:()=>({status:404,data:{success:false,code:'DIAGNOSIS_ATTEMPT_NOT_FOUND'}})};
  const ctx={
    setTimeout:(fn,ms,...a)=>Number(ms)<=30000?setImmediate(fn,...a):setTimeout(fn,ms,...a),clearTimeout,
    crypto:{randomUUID:()=>require('node:crypto').randomUUID()},
    window:{SKSKEscape:require('../public/js/sksk-escape.js')},
    document:{getElementById:id=>els.get(id)||null,createElement:()=>make(''),querySelector:()=>null,querySelectorAll:()=>[],addEventListener(type,fn){if(type==='click')capture=fn}},
    sessionStorage:{setItem:(k,v)=>{writes.push([k,v]);store.set(k,v)},removeItem:k=>store.delete(k),getItem:k=>store.get(k)||null},
    API_BASE:'',setLoading(){},splitLines:v=>String(v||'').split('\n').filter(Boolean),splitList:v=>String(v||'').split(',').filter(Boolean),
    activeVehicleForVin:()=>({}),translateCustomerSpeak:async()=>{},renderDiagnose(){},renderEstimate(){},
    fetchWithTimeout:(url,opts,ms)=>String(url).startsWith('/api/jobs/diagnosis-attempts/')?(polls.push(url),Promise.resolve((({status,data})=>({url,ok:status<400,status,data}))(control.attemptStatus(url,polls.length))))
      :new Promise((resolve,reject)=>{requests.push({url,ms,body:JSON.parse(opts.body),
      respond(data,status=200){resolve({url,ok:status<400,status,data})},fail(err){reject(err)}})}),
    readBody:async res=>res.data
  };
  vm.runInNewContext(commandCenterJs,ctx);
  const flush=()=>new Promise(r=>setImmediate(r));
  return{get,requests,writes,ctx,polls,control,
    click(){capture({target:{closest:sel=>sel==='#btnDiagnose'?get('btnDiagnose'):null},preventDefault(){},stopImmediatePropagation(){}})},
    async settle(){for(let i=0;i<40;i++)await flush()}};
}
test('Command Center diagnosis sends one secure key, a 12-minute budget, and retries the identical body after an ambiguous failure',async()=>{
  const h=commandCenter();
  h.click();await h.settle();
  const first=h.requests[0];
  assert.equal(first.url,'/api/diagnose');
  assert.match(first.body.requestId,UUID_V4);
  assert.equal(first.ms,12*60*1000);
  const abort=new Error('aborted');abort.name='AbortError';
  first.fail(abort);await h.settle();
  // Stride R1: the timeout polls the attempt status for the same key first.
  assert.deepEqual(h.polls,['/api/jobs/diagnosis-attempts/'+first.body.requestId,'/api/jobs/diagnosis-attempts/'+first.body.requestId]);
  assert.equal(h.requests.length,1,'polling never resubmits');
  assert.match(h.get('diagnoseResult').innerHTML,/No job was recorded for this diagnosis request\. Press Diagnose again with the same details/);
  assert.equal(h.ctx.window.SKSKLegacyLifecycle.hasPendingDiagnosis(),true);
  h.click();await h.settle();
  assert.deepEqual(h.requests[1].body,first.body,'retry resends the identical keyed body');
  h.requests[1].respond({success:false,code:'DIAGNOSIS_CREATION_ALREADY_EXISTS',jobId:CC_KEYED_ID,status:'diagnosing',safetyDisposition:'NO_RECORDED_HOLD',error:'exists'},409);
  await h.settle();
  assert.equal(h.requests.length,2,'recovery makes no provider or offline request');
  assert.match(h.get('diagnoseResult').textContent,new RegExp('^This request already created '+CC_KEYED_ID+' \\(DIAGNOSING\\)\\. No new diagnosis was run\\. Open the Lifecycle page and use Resume Job'));
  assert.equal(h.ctx.document.getElementById('skskSafetyLock'),null,'NO_RECORDED_HOLD is not a clearance and adds no hold on its own');
  assert.equal(h.ctx.window.SKSKLegacyLifecycle.hasPendingDiagnosis(),false);
  assert.deepEqual(h.writes.filter(([,v])=>v),[],'no job id or request key reaches browser storage');
});
test('Command Center 409 with a recorded or missing disposition fails closed to DO NOT DRIVE',async()=>{
  for(const extra of [{safetyDisposition:'DO_NOT_DRIVE',safetyWarning:'DO NOT DRIVE. No clearance is recorded.'},{}]){
    const h=commandCenter();
    h.click();await h.settle();
    h.requests[0].respond({success:false,code:'DIAGNOSIS_CREATION_ALREADY_EXISTS',jobId:CC_KEYED_ID,status:'TESTING',error:'exists',...extra},409);
    await h.settle();
    assert.ok(h.ctx.document.getElementById('skskSafetyLock'),'safety lock shown');
    assert.equal(h.get('btnDiagnose').disabled,true);
    assert.match(h.get('diagnoseResult').textContent,/^DO NOT DRIVE — This request already created .* Estimate locked\.$/);
    if(extra.safetyWarning)assert.equal(h.get('skskSafetyLockText').textContent,extra.safetyWarning);
  }
});
test('Command Center keeps a triage hold when recovery reports NO_RECORDED_HOLD',async()=>{
  const h=commandCenter({symptoms:'no brakes'});
  h.click();await h.settle();
  assert.equal(h.requests[0].url,'/api/safety-triage');
  h.requests[0].respond({success:true,triggered:true,result:{safetyWarning:'Brake failure — arrange towing'}});await h.settle();
  h.requests[1].respond({success:false,code:'DIAGNOSIS_CREATION_ALREADY_EXISTS',jobId:CC_KEYED_ID,status:'TESTING',safetyDisposition:'NO_RECORDED_HOLD',error:'exists'},409);
  await h.settle();
  assert.equal(h.get('skskSafetyLockText').textContent,'Brake failure — arrange towing');
  assert.match(h.get('diagnoseResult').textContent,/^DO NOT DRIVE — /);
});
test('Command Center blocks a changed intake while a request is unresolved, and identified outcomes retire it',async()=>{
  const h=commandCenter();
  h.click();await h.settle();
  h.requests[0].respond({success:false,code:'PERSISTENCE_WRITE_FAILED',error:'Persistent job storage is unavailable'},503);await h.settle();
  h.get('diagVin').value='2FTFW1E50PFA00000';
  h.click();await h.settle();
  assert.equal(h.requests.length,1,'no second creation with a different intake');
  assert.match(h.get('diagnoseResult').innerHTML,/previous diagnosis request may already have created a job/);
  h.get('diagVin').value='1FTFW1E50PFA00000';
  h.click();await h.settle();
  assert.equal(h.requests[1].body.requestId,h.requests[0].body.requestId);
  h.requests[1].respond({success:false,code:'PROVIDER_CAPACITY',jobId:CC_KEYED_ID,error:'Diagnosis temporarily unavailable'},503);await h.settle();
  assert.equal(h.ctx.window.SKSKLegacyLifecycle.hasPendingDiagnosis(),false,'a recorded failed lifecycle ends the intention');
  assert.equal(h.requests[2].url,'/api/offline-assistance');
});
test('Command Center Clear Job warns about an unresolved request and discards it only when confirmed',()=>{
  const index=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
  assert.match(index,/confirm\(\(window\.SKSKLegacyLifecycle\?\.hasPendingDiagnosis\?\.\(\) \? 'An unconfirmed diagnosis request may already have created a job\./);
  const clear=commandCenterJs.match(/function clearConfirmedJob\(\) \{[\s\S]*?\n  \}/)[0];
  assert.match(clear,/if \(diagnosisInFlight\) return;[\s\S]*diagnosisIntent = null;/);
  assert.doesNotMatch(commandCenterJs,/setSession\([^)]*(?:requestId|diagnosisIntent)/);
  // The inline index.html Diagnose listener stays shadowed by the keyed capture-phase handler.
  assert.match(commandCenterJs,/const diagnoseButton = event\.target\.closest\?\.\('#btnDiagnose'\);\s*if \(diagnoseButton\) \{\s*event\.preventDefault\(\);\s*event\.stopImmediatePropagation\(\);\s*runProtectedDiagnosis\(diagnoseButton\);/);
  assert.match(commandCenterJs,/}, true\);\n\}\)\(\);\s*$/);
});
