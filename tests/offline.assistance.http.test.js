'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
test('offline assistance is bounded and independent', async () => {
 const app=express();app.use(express.json());app.use(require('../src/routes/offline.assistance'));
 const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 const post=async body=>{const r=await fetch('http://127.0.0.1:'+server.address().port,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});return [r.status,await r.json()];};
 try {
  for(const symptoms of [['Brake pedal sinks to floor'],['Flashing CEL'],['Flashing CEL','Brake pedal sinking'],...['engine light flashing','SES flashing','no brakes','brakes went out','pedal goes to floor','car on fire','fuel leaking','steam from hood','zero oil pressure','lost steering'].map(text=>[text])]){
   const [status,d]=await post({symptoms});assert.equal(status,200);assert.equal(d.driveDisposition,'DO_NOT_DRIVE');assert.equal(d.diagnosisGenerated,false);assert.equal(d.repairAuthorized,false);assert.equal(d.persisted,false);assert.deepEqual(d.recommendedTests,[]);assert.equal(d.safety.diagnosticConfidence,undefined);
  }
  for(const text of ['check engine light flickering','brake pedal slowly drops','smoke pouring from under the hood','gas pouring from tank','engine is overheating','steam from under the hood','temp gauge in the red','oil light is on','oil pressure dropped','steering wheel locked, cannot turn it']){
   const [status,d]=await post({symptoms:[text]});assert.equal(status,200,text);assert.equal(d.driveDisposition,'DO_NOT_DRIVE',text);assert.equal(d.diagnosisGenerated,false);assert.equal(d.repairAuthorized,false);assert.deepEqual(d.recommendedTests,[]);assert.match(d.safety.safetyWarning,/tow/i);
  }
  for(const text of ['transmission locked up','lost propulsion while driving','wheel coming off','missing several lug nuts']){
   const [status,d]=await post({symptoms:[text]});assert.equal(status,200,text);assert.equal(d.driveDisposition,'DO_NOT_DRIVE',text);assert.equal(d.diagnosisGenerated,false);assert.equal(d.repairAuthorized,false);assert.deepEqual(d.recommendedTests,[]);assert.match(d.safety.safetyWarning,/tow/i);
  }
  for(const text of ['stuck throttle','gas pedal stuck down','car accelerates on its own','accelerator pedal will not return']){
   const [status,d]=await post({symptoms:[text]});assert.equal(status,200,text);assert.equal(d.driveDisposition,'DO_NOT_DRIVE',text);assert.equal(d.diagnosisGenerated,false);assert.equal(d.repairAuthorized,false);assert.deepEqual(d.recommendedTests,[]);assert.match(d.safety.safetyWarning,/unintended acceleration/i);assert.match(d.safety.safetyWarning,/neutral/i);
  }
  for(const text of ['engine caught fire','my brakes stopped working','gas leaking under the car','temp gauge maxed out','oil light flickering at idle',"engine races and won't slow down",'lug nuts are loose','dropped out of gear','exhaust fumes in cabin','tire blew out','tie rod separated','car rolls in park','hood flew up','sparks from wiring']){
   const [status,d]=await post({symptoms:[text]});assert.equal(status,200,text);assert.equal(d.driveDisposition,'DO_NOT_DRIVE',text);assert.equal(d.diagnosisGenerated,false);assert.equal(d.repairAuthorized,false);assert.equal(d.persisted,false);assert.deepEqual(d.recommendedTests,[]);assert.match(d.safety.safetyWarning,/tow/i);
  }
  for(const text of ['no stuck throttle','throttle stuck last year and repaired','throttle position sensor code P0121','no exhaust fumes in cabin','tie rod play','tire pressure low','hood latch inspection','no sparks from wiring']){
   const [status,d]=await post({symptoms:[text]});assert.equal(status,200);assert.equal(d.driveDisposition,'NOT_ASSESSED',text);assert.equal(d.safety,null);
  }
  const [,normal]=await post({symptoms:['Steady CEL, not flashing'],codes:['P0300']});assert.equal(normal.driveDisposition,'NOT_ASSESSED');assert.equal(normal.dtcProvenance.verifiedCount,0);assert.equal(normal.jobId,undefined);
  const [,verified]=await post({dtcEvidence:[{code:'P0300',source:'SCAN_TOOL',verified:true}]});assert.equal(verified.dtcProvenance.verifiedCount,1);
  for(const body of [{codes:[{}]},{dtcEvidence:[{code:{},source:'SCAN_TOOL',verified:true}]},{jobId:'fake'}])assert.equal((await post(body))[0],400);
 } finally {await new Promise(resolve=>server.close(resolve));}
});
