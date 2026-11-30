'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {createFeedbackRouter,validate} = require('../src/routes/test.feedback');
const {requireGuestDiagnosisKey} = require('../src/middleware/test.diagnose');
const valid = {vehicle:{year:2017,make:'Kia',model:'Sorento'},complaint:'Rough idle',usefulTest:'Measure fuel pressure',excessiveCertainty:false};
test('feedback rejects unsupported identity and trust fields',()=>{
  for(const patch of [{status:'approved'},{customerName:'Name'},{vin:'KNDJC736385765089'},{complaint:'email person@example.com'},{complaint:'Call 330-555-1234'},{excessiveCertainty:'false'}]) assert.throws(()=>validate({...valid,...patch}));
  assert.deepEqual(validate(valid),valid);
});
test('guest-only feedback persists pending, never echoes private payload, fails closed on storage error',async()=>{
  process.env.SKSK_GUEST_DIAGNOSE_ENABLED='true';
  process.env.SKSK_GUEST_DIAGNOSE_KEYS='feedback-guest';
  process.env.SKSK_API_KEYS='feedback-shop';
  const rows=[];let fail=false;
  const app=express();app.use(express.json());
  app.use('/api/test/feedback',requireGuestDiagnosisKey,createFeedbackRouter(async row=>{if(fail)throw Error('private db error');rows.push(row);}));
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const post=(key,body=valid)=>fetch('http://127.0.0.1:'+server.address().port+'/api/test/feedback',{method:'POST',headers:{'Content-Type':'application/json','X-SKSK-API-Key':key},body:JSON.stringify(body)});
  try {
    for(const key of ['','wrong','feedback-shop']) assert.equal((await post(key)).status,401);
    assert.equal((await post('feedback-guest',{...valid,status:'approved'})).status,400);
    const response=await post('feedback-guest');assert.equal(response.status,201);
    const result=await response.json();assert.equal(result.status,'pending_review');assert.equal(rows.length,1);assert.deepEqual(rows[0],{id:result.id,feedback:valid,status:'pending_review'});
    fail=true;const unavailable=await post('feedback-guest');assert.equal(unavailable.status,503);assert.doesNotMatch(await unavailable.text(),/private db error/);
  } finally {await new Promise(resolve=>server.close(resolve));}
});
test('pending guest feedback cannot enter confirmed repair retrieval',()=>{
  const {activeTrustedExamples}=require('../src/core/knowledge/quick.ask.retriever');
  const {latestTrustedRepairs}=require('../src/services/common.vehicle.knowledge.builder');
  const row={id:'guest-test',metadata:{trusted:false,trustedForTraining:false,status:'pending_review'},labels:{guestFeedback:{...valid,confirmedRepair:'Replace pump'},confirmedRepairCase:null}};
  assert.deepEqual(activeTrustedExamples([row]),[]);
  assert.deepEqual(latestTrustedRepairs([row]),[]);
  assert.throws(()=>validate({...valid,usefulTest:undefined}));
});
test('feedback accepts an optional diagnose traceId and rejects malformed ones',()=>{
  const {validateTraceId}=require('../src/routes/test.feedback');
  assert.equal(validateTraceId({...valid,traceId:'TR-19ACB1F2E3D'}),'TR-19ACB1F2E3D');
  assert.equal(validateTraceId(valid),undefined);
  // traceId is metadata, not part of the graded feedback content.
  assert.deepEqual(validate({...valid,traceId:'TR-19ACB1F2E3D'}),valid);
  for(const traceId of ['','TR-','tr-19acb1f2e3d','TR-19acb1f2e3d','TR-XYZ12345','EST-19ACB1F2E3D','TR-19ACB1F2E3D ','TR-'+'A'.repeat(17),'TR-19ACB1F2E3D<script>',123,null,{},['TR-19ACB1F2E3D']])
    assert.throws(()=>validateTraceId({...valid,traceId}),undefined,JSON.stringify(traceId));
});
test('traceId is stored with the feedback row; malformed and unknown fields still 400; missing still works',async()=>{
  process.env.SKSK_GUEST_DIAGNOSE_ENABLED='true';
  process.env.SKSK_GUEST_DIAGNOSE_KEYS='feedback-guest';
  process.env.SKSK_API_KEYS='feedback-shop';
  const rows=[];
  const app=express();app.use(express.json());
  app.use('/api/test/feedback',requireGuestDiagnosisKey,createFeedbackRouter(async row=>{rows.push(row);}));
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const post=(body,key='feedback-guest')=>fetch('http://127.0.0.1:'+server.address().port+'/api/test/feedback',{method:'POST',headers:{'Content-Type':'application/json','X-SKSK-API-Key':key},body:JSON.stringify(body)});
  try {
    assert.equal((await post({...valid,traceId:'TR-19ACB1F2E3D'},'')).status,401);
    const ok=await post({...valid,traceId:'TR-19ACB1F2E3D'});assert.equal(ok.status,201);
    const body=await ok.json();assert.equal(body.status,'pending_review');assert.equal(body.traceId,undefined);
    assert.deepEqual(rows[0],{id:body.id,feedback:valid,status:'pending_review',traceId:'TR-19ACB1F2E3D'});
    for(const traceId of ['bad','TR-19acb1f2e3d','TR-'+'F'.repeat(40),42]) assert.equal((await post({...valid,traceId})).status,400);
    assert.equal((await post({...valid,traceId:'TR-19ACB1F2E3D',diagnosis:'client supplied'})).status,400);
    assert.equal((await post({...valid,traceLog:{traceId:'TR-19ACB1F2E3D'}})).status,400);
    assert.equal(rows.length,1);
    const legacy=await post(valid);assert.equal(legacy.status,201);
    assert.deepEqual(rows[1],{id:(await legacy.json()).id,feedback:valid,status:'pending_review'});
  } finally {await new Promise(resolve=>server.close(resolve));}
});
test('supabase adapter stores traceId in existing jsonb metadata, untrusted and pending',async()=>{
  const dbPath=require.resolve('../src/db');const adapterPath=require.resolve('../src/core/learning/feedback.supabase.adapter');
  const prevDb=require.cache[dbPath];const prevAdapter=require.cache[adapterPath];
  const inserts=[];
  const supabase={from:table=>({insert:async row=>{inserts.push({table,row});return {error:null};}})};
  require.cache[dbPath]={id:dbPath,filename:dbPath,loaded:true,exports:{supabase}};
  delete require.cache[adapterPath];
  try {
    const Adapter=require('../src/core/learning/feedback.supabase.adapter');
    await new Adapter().savePendingGuestFeedback({id:'a',feedback:valid,status:'pending_review',traceId:'TR-19ACB1F2E3D'});
    await new Adapter().savePendingGuestFeedback({id:'b',feedback:valid,status:'pending_review'});
    assert.equal(inserts[0].table,'feedback_examples');
    assert.deepEqual(inserts[0].row.metadata,{source:'guest_mechanic_feedback',status:'pending_review',trusted:false,trustedForTraining:false,traceId:'TR-19ACB1F2E3D'});
    assert.deepEqual(inserts[0].row.labels,{guestFeedback:valid,confirmedRepairCase:null});
    assert.equal('traceId' in inserts[1].row.metadata,false);
  } finally {
    if(prevDb)require.cache[dbPath]=prevDb;else delete require.cache[dbPath];
    if(prevAdapter)require.cache[adapterPath]=prevAdapter;else delete require.cache[adapterPath];
  }
});
