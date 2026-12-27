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
  const elements=new Map(),requests=[],rows={};
  const get=id=>{if(!elements.has(id))elements.set(id,{
    value:'',textContent:'',innerHTML:'',hidden:false,disabled:false,dataset:{},style:{},listeners:{},
    classList:{add(){},remove(){},toggle(){},contains(){return false}},
    addEventListener(event,listener){this.listeners[event]=listener},replaceChildren(){this.innerHTML=''},
    closest(){return{insertAdjacentElement(){}}}
  });return elements.get(id)};
  get('safetyLock').hidden=true;
  get('newJob').textContent='🧹 Clear / New Job';
  get('diag').textContent='🔍 Run Diagnosis';get('decodeVin').textContent='Decode';
  get('translateSymptoms').textContent='Translate';get('saveTests').textContent='Save';
  const ctx=vm.createContext({
    navigator:{},location:{hostname:'localhost'},AbortController,AbortSignal,setTimeout,clearTimeout,crypto:{randomUUID},
    window:{navigator:{},location:{href:''},addEventListener(){},scrollTo(){},SKSKEscape:require('../public/js/sksk-escape.js')},
    document:{getElementById:get,querySelector:()=>null,querySelectorAll:sel=>get('tests').innerHTML?(rows[sel]||[]):[],createElement:()=>({style:{}})},
    SKSKAuth:{request(url,opts){return new Promise(resolve=>requests.push({
      url,opts,body:opts.body?JSON.parse(opts.body):null,finish(data,status=200){resolve({ok:status<400,status,text:async()=>JSON.stringify(data)})}
    }))}}
  });
  const run=code=>vm.runInContext(code,ctx);
  run(script);if(useAtomic)run(atomic);
  const hydrate=(id='job-A',status='INVOICED',engine='5.0')=>{
    ctx.fixture={success:true,job:{jobId:id,status,revision:4,
      vehicle:{vin:'1FTFW1ET1EFA00001',year:2014,make:'Ford',model:'F150',engine,mileage:123456},
      customer:{name:'Old customer',phone:'5550100'},intake:{customerStates:['old complaint'],mechanicNotices:['old finding'],dtcEvidence:[{code:'P0171',source:'SCAN_TOOL'}]},
      diagnosis:{result:{primaryCause:'Old fault',recommendedTests:['Old pressure test'],diagnosisGenerated:true}},
      tests:[{id:'old-test',name:'Old test',result:'old evidence',evidenceRole:'CONFIRMS',confirmedFault:'Old fault'}],
      ...(status==='INVOICED'?{verifiedCase:{ok:true},verification:{confirmedCause:'Old fault'},estimate:{diagnosis:'Old fault',total:123}}:{})
    }};
    run('hydrateResumedJob(fixture)');
    get('resumeStatus').textContent='Resumed '+id;
  };
  return {get,run,requests,hydrate,rows,edit(id,value){get(id).value=value;get(id).listeners.input()},clear(){get('newJob').onclick();get('newJob').onclick()}};
}
const flush=()=>new Promise(r=>setImmediate(r));
test('in-flight diagnosis and Ask Brain responses are rejected after identity changes',()=>{
  assert.match(html,/requestEpoch!==vehicleEpoch\|\|requestVehicleKey!==vehicleIdentityKey\(\)\)return;const rawResult=d\.result\|\|\{\};/);
  assert.match(html,/catch\(e\)\{settleDiagnosisIntent\(intent,\{status:e\.status,data:e\.data\}\);if\(requestEpoch!==vehicleEpoch\|\|requestVehicleKey!==vehicleIdentityKey\(\)\)return;const recovered=diagnosisCreationRecovery\(e\);if\(recovered\)\{applyDiagnosisRecovery\(recovered,locked\|\|priorHold\);return\}if\(!locked\)/);
  assert.match(html,/if\(!offline\|\|offlineEpoch!==vehicleEpoch\|\|requestVehicleKey!==vehicleIdentityKey\(\)\)return;/);
  assert.match(html,/return\}safetyOnlyState\(\);showSafetyLock\(null,SAFETY_UNAVAILABLE\)/);
  assert.match(html,/requestEpoch!==vehicleEpoch\|\|requestVehicleKey!==vehicleIdentityKey\(\)\)return;if\(d\.mode==='VEHICLE_AGNOSTIC_GUIDANCE'/);
  assert.match(html,/function reset\(\)\{vehicleEpoch\+\+;diagnosisVehicleKey=null;/);
});

test('programmatic VIN decode invalidates the old vehicle and drops stale responses',()=>{
  assert.match(html,/const decodeEpoch=vehicleEpoch;btn\.disabled=true/);
  assert.match(html,/if\(decodeEpoch!==vehicleEpoch\|\|\$\('vin'\)\.value\.trim\(\)\.toUpperCase\(\)!==vin\)return;/);
  assert.match(html,/\$\('engine'\)\.value=engineLabel;handleVehicleIdentityChange\(\)/);
  assert.match(html,/\$\('lockedCause'\)\.textContent='—'/);
  assert.match(html,/,'estimateOut','tests'\]\.forEach/);
});

const VIN_B='2HGFC2F59JH000001';
const review=(h,label)=>{
  const id=h.run('vehicleDraftQuarantines.flatMap(x=>x.items).find(x=>x.label.includes('+JSON.stringify(label)+'))?.id');
  assert.ok(id,'expected quarantined item: '+label);return id;
};
function draft(h){
 h.get('mPadMm').value='2.1';h.get('mBatteryV').value='11.2';h.get('extra').value='old unsaved finding';
 Object.assign(h.get('extra').dataset,{evidenceId:'old-id',evidenceJobId:'job-A'});
 Object.assign(h.get('symptoms').dataset,{aiTranslated:'1',aiTranslation:'old translation',aiKeywords:'["old keyword"]'});
 h.rows['.testResult']=[{value:'old unsaved measurement <img src=x onerror=alert(1)>',dataset:{name:'Pressure'}}];
 h.rows['.testConfirmedFault']=[{value:'old proposed fault'}];
}
test('switching vehicles revokes all authority and quarantines intake without any path to attach it to B',async()=>{
 const h=harness();h.hydrate();draft(h);const oldEpoch=h.run('vehicleEpoch');
 h.edit('vin',VIN_B);h.edit('year','2018');h.edit('make','Honda');h.edit('model','Civic');h.edit('engine','2.0');
 assert.equal(h.run('jobId'),null);assert.equal(h.run('lastDiagnosis'),null);assert.equal(h.run('lastEstimate'),null);
 assert.equal(h.run('savedTests.length'),0);assert.equal(h.run('testCount'),0);assert.ok(h.run('vehicleEpoch')>oldEpoch);
 for(const id of ['mileage','codes','symptoms','notes','extra','cause','conclusion','mPadMm','mBatteryV','customerName','customerPhone','resumeJobId'])assert.equal(h.get(id).value,'',id);
 assert.equal(h.get('dtcSource').value,'MANUAL_ENTRY');assert.deepEqual(h.get('symptoms').dataset,{});assert.deepEqual(h.get('extra').dataset,{});
 assert.equal(h.get('candidate').dataset.stale,'1');assert.equal(h.get('contextTruth').textContent,'UNVERIFIED');assert.match(h.get('contextVehicle').textContent,/2018 Honda Civic/);assert.equal(h.get('verify').disabled,true);for(const id of ['testCard','verifyCard','estimateCard','invoiceCard'])assert.equal(h.get(id).hidden,true,id);
 assert.match(h.get('vehicleDraftList').innerHTML,/1FTFW1ET1EFA00001/);assert.doesNotMatch(h.get('vehicleDraftList').innerHTML,/data-review-draft|old unsaved measurement/);
 assert.equal(h.run('reviewVehicleDraftItem('+review(h,'DTC')+')'),false);assert.equal(h.requests.length,0);
 h.get('quickQuestion').value='new question';const ask=h.run("$('quickAsk').onclick()");await flush();
 assert.equal(h.requests[0].url,'/api/quick-ask');assert.doesNotMatch(JSON.stringify(h.requests[0].body),/P0171|old complaint|old finding|old keyword/);
 h.requests[0].finish({commonConfirmedRepairs:[]});await ask;
 const diag=h.run("$('diag').onclick()");await flush();const req=h.requests.at(-1);
 assert.equal(req.url,'/api/diagnose');assert.equal(req.body.vehicle.vin,VIN_B);
 assert.doesNotMatch(JSON.stringify(req.body),/P0171|old complaint|old finding|123456|2\.1|11\.2|Old customer/);
 req.finish({success:true,jobId:'job-B',result:{primaryCause:'new fault',recommendedTests:['B test'],diagnosisGenerated:true}});await diag;
 h.rows['.testResult']=[];h.rows['.testConfirmedFault']=[];h.get('extra').value='fresh B evidence';const save=h.run("$('saveTests').onclick()");await flush();
 const batch=h.requests.at(-1);assert.equal(batch.url,'/api/jobs/job-B/tests/batch');assert.match(JSON.stringify(batch.body),/fresh B evidence/);assert.doesNotMatch(JSON.stringify(batch.body),/old unsaved|old-id|job-A/);
 batch.finish({tests:[],evidenceSavedCount:1});await save;
});
test('same-VIN decode enrichment preserves individual raw drafts, never authority or verification',async()=>{
 const h=harness();h.hydrate('job-A','TESTING','');draft(h);
 const decode=h.run("$('decodeVin').onclick()");await flush();
 h.requests[0].finish({vehicle:{vin:'1FTFW1ET1EFA00001',year:2014,make:'Ford',model:'F150',engine:'3.5L'}});await decode;
 assert.equal(h.get('engine').value,'3.5L');assert.equal(h.run('jobId'),null);assert.equal(h.get('tests').innerHTML,'');
 const row=review(h,'Draft test observation');const dtc=review(h,'DTC');
 assert.match(h.get('vehicleDraftList').innerHTML,/data-review-draft/);assert.match(h.get('vehicleDraftList').innerHTML,/&lt;img/);assert.doesNotMatch(h.get('vehicleDraftList').innerHTML,/<img/);
 assert.equal(h.run('reviewVehicleDraftItem('+row+')'),true);assert.match(h.get('notes').value,/not confirmation.*old unsaved measurement/);
 assert.equal(h.run('reviewVehicleDraftItem('+row+')'),false);assert.equal(h.get('mPadMm').value,'');
 assert.equal(h.run('reviewVehicleDraftItem('+dtc+')'),true);assert.equal(h.get('codes').value,'P0171');assert.equal(h.get('dtcSource').value,'MANUAL_ENTRY');
 assert.equal(h.run('verifiedDtcContext()'),'');assert.equal(h.run('savedTests.length'),0);assert.equal(h.get('verifyCard').hidden,true);
 assert.equal(h.requests.length,1,'review causes no API calls');
 h.get('mPadMm').value='9';assert.equal(h.run('reviewVehicleDraftItem('+review(h,'Brake pad')+')'),false);assert.equal(h.get('mPadMm').value,'9');
 h.run("jobId='new-lifecycle'");assert.equal(h.run('reviewVehicleDraftItem('+review(h,'Battery')+')'),false);
});
test('unsaved intake before diagnosis is isolated; incomplete or unknown VIN never re-enters',()=>{
 const h=harness();h.edit('make','Ford');h.get('notes').value='draft without proven VIN';h.edit('make','Honda');
 assert.equal(h.get('notes').value,'');assert.equal(h.run('reviewVehicleDraftItem('+review(h,'Mechanic observation')+')'),false);
 h.edit('make','Ford');assert.equal(h.run('reviewVehicleDraftItem('+review(h,'Mechanic observation')+')'),false);assert.equal(h.requests.length,0);
});
test('same VIN keeps previous safety hold visible; different VIN shows source hold without implying clearance',()=>{
 const h=harness();h.hydrate('job-A','TESTING');h.run("safetyLifecycleId='job-A';showSafetyLock('DO NOT DRIVE — fixture hold')");
 h.edit('engine','corrected');assert.equal(h.get('safetyLock').hidden,false);assert.match(h.get('safetyLockText').textContent,/fixture hold/);assert.equal(h.run('jobId'),null);
 h.edit('vin',VIN_B);assert.equal(h.get('safetyLock').hidden,true);assert.match(h.get('vehicleDraftList').innerHTML,/Previous safety hold.*1FTFW1ET1EFA00001/);
 assert.match(h.get('vehicleDraftList').innerHTML,/not been cleared/);assert.equal(h.requests.length,0);
 h.clear();assert.equal(h.run('vehicleDraftQuarantines.length'),0);assert.equal(h.run('vehiclePriorHolds.length'),0);
});
for(const response of [200,503])test('late evidence save '+response+' cannot attach to changed vehicle or revive its draft',async()=>{
 const h=harness();h.hydrate('job-A','TESTING');h.get('extra').value='old pending evidence';
 const save=h.run("$('saveTests').onclick()");await flush();
 const req=h.requests[0];assert.equal(req.url,'/api/jobs/job-A/tests/batch');
 h.edit('vin',VIN_B);h.get('extra').value='current fresh B draft';
 const before=h.get('testOut').innerHTML;
 req.finish(response===200?{tests:[{id:'old-test',result:'old pending evidence'}],evidenceSavedCount:1}:{error:'old failure'},response);await save;
 assert.equal(h.get('extra').value,'current fresh B draft');assert.equal(h.get('testOut').innerHTML,before);
 assert.equal(h.run('jobId'),null);assert.equal(h.run('savedTests.length'),0);assert.equal(h.run('reviewVehicleDraftItem('+review(h,'Additional mechanic finding')+')'),false);
});


test('#209: generic Ask Brain is read-only, labeled, and ignored after identity changes', async () => {
  const h=harness();
  h.get('quickQuestion').value='unknown vehicle question';
  const response={mode:'VEHICLE_AGNOSTIC_GUIDANCE',vehicleAgnostic:true,diagnosisGenerated:false,repairAuthorized:false,guidance:['Enter year, make and model.'],safetyWarning:'DO NOT DRIVE.'};
  const first=h.run("$('quickAsk').onclick()");await flush();
  h.requests[0].finish(response);await first;
  assert.match(h.get('quickAskOut').textContent,/VEHICLE-AGNOSTIC GUIDANCE/);
  assert.match(h.get('quickAskOut').textContent,/DO NOT DRIVE/);
  assert.equal(h.run('jobId'),null);
  assert.equal(h.run('lastDiagnosis'),null);
  const late=h.run("$('quickAsk').onclick()");await flush();
  h.edit('make','Ford');
  const before=h.get('quickAskOut').textContent;
  h.requests[1].finish({...response,guidance:['OLD RESPONSE MUST NOT APPEAR']});await late;
  assert.equal(h.get('quickAskOut').textContent,before);
});

test('#209: identity rejection leaves intake but no diagnostic or commercial authority', async () => {
  const h=harness();
  h.get('make').value='Ford';
  h.get('symptoms').value='Cranks but does not start';
  const pending=h.run("$('diag').onclick()");await flush();
  const req=h.requests.at(-1);
  if(req.url==='/api/safety-triage'){req.finish({success:true,triggered:false,advisories:[]});await flush();}
  const diag=h.requests.at(-1);assert.equal(diag.url,'/api/diagnose');
  diag.finish({success:false,code:'VEHICLE_IDENTITY_REQUIRED',error:'Vehicle identity required: enter year, make and model.',diagnosisGenerated:false,repairAuthorized:false,tagStatus:'NO_MEASUREMENTS',tagOverrides:[],safetyAdvisories:[{class:'fixture',message:'Grind warning'}]},400);await pending;
  assert.equal(h.run('jobId'),null);
  assert.equal(h.run('lastDiagnosis'),null);
  assert.equal(h.get('symptoms').value,'Cranks but does not start');
  assert.match(h.get('diagStatus').textContent,/year, make and model/);
  assert.match(h.get('diagOut').textContent,/Grind warning/);
  for(const id of ['verifyCard','estimateCard','invoiceCard'])assert.equal(h.get(id).hidden,true,id);
});
