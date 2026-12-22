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
  assert.match(handler[0],/if\(diagnosisInFlight\)return;diagnosisInFlight=true;\$\('diag'\)\.disabled=true/);
  assert.match(handler[0],/await runDiagnoseRequest\(intent\.body\)/);
  assert.match(handler[0],/finally\{diagnosisInFlight=false;\$\('diag'\)\.disabled=false;\$\('diag'\)\.textContent=diagnosisRetryLabel\(\)\}/);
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
  assert.match(nj,/if\(!diagnosisInFlight\)diagnosisIntent=null;reset\(\)/);
});
