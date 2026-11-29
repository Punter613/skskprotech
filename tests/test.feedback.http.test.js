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
