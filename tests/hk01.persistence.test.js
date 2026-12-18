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

test('legacy diagnosis read removes false authority without rewriting stored record',async()=>{
 global.__jobs={};
 const job=await createJob({vehicle:{year:2020,make:'Honda',model:'Civic'}});
 global.__jobs[job.jobId].diagnosis={result:{primaryCause:'Bearing',repairAuthorized:true,diagnosticStatus:'VERIFIED',invented:'x',secondaryCauses:['Hub',42],recommendedTests:[{},'Inspect']}};
 const r=(await getJob(job.jobId)).diagnosis.result;
 assert.equal(r.repairAuthorized,false);
 assert.equal(r.diagnosticStatus,'UNVERIFIED');
 assert.equal(Object.hasOwn(r,'invented'),false);
 assert.deepEqual(r.secondaryCauses,['Hub']);
 assert.deepEqual(r.recommendedTests,['Inspect']);
 assert.equal(global.__jobs[job.jobId].diagnosis.result.repairAuthorized,true);
});

test('legacy HTTP job read projects both response and embedded diagnosis',async()=>{
 global.__jobs={};
 const job=await createJob({vehicle:{year:2020,make:'Honda',model:'Civic'}});
 global.__jobs[job.jobId].diagnosis={result:{primaryCause:'Bearing',repairAuthorized:true,diagnosticStatus:'VERIFIED',unrecognized:'x'}};
 const app=require('express')();
 app.use('/jobs',require('../src/routes/jobs'));
 const server=app.listen(0,'127.0.0.1');
 try {
  await new Promise(resolve=>server.once('listening',resolve));
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/jobs/'+job.jobId);
  assert.equal(response.status,200);
  const body=await response.json();
  for(const r of [body.result,body.job.diagnosis.result]){
   assert.equal(r.repairAuthorized,false);
   assert.equal(r.diagnosticStatus,'UNVERIFIED');
   assert.equal(Object.hasOwn(r,'unrecognized'),false);
  }
 } finally {await new Promise(resolve=>server.close(resolve));}
});
