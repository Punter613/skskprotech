const test=require('node:test');
const assert=require('node:assert/strict');
const {createJob,getJob,recordDiagnosis}=require('../src/services/job.lifecycle');
test('HK01 persistence rejects model authority and arbitrary properties',async()=>{
 global.__jobs={};
 const job=await createJob({customer:{name:'Fixture'},vehicle:{year:2020,make:'Honda',model:'Civic'}});
 await recordDiagnosis(job.jobId,{primaryCause:'Wheel bearing fault',probability:[{cause:'Wheel bearing fault',likelihood:80, inventedNested:true}],repairAuthorized:true,diagnosticStatus:'VERIFIED',verified:true,inventedField:'fixture'});
 const saved=await getJob(job.jobId);
 const r=saved.diagnosis.result;
 console.log('PERSISTED',JSON.stringify(r),'STATUS',saved.status);
 assert.equal(r.repairAuthorized,false);
 assert.notEqual(r.diagnosticStatus,'VERIFIED');
 assert.notEqual(r.verified,true);
 assert.equal(Object.hasOwn(r,'inventedField'),false);
 assert.equal(Object.hasOwn(r.probability[0],'inventedNested'),false);
});
