'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {performance} = require('node:perf_hooks');
async function main() {
  const key = process.env.SKSK_BENCHMARK_API_KEY;
  assert.ok(key, 'Benchmark key required');
  const base = 'http://127.0.0.1:13002';
  const health = await fetch(base+'/health/details',{headers:{'X-SKSK-API-Key':key},redirect:'error',signal:AbortSignal.timeout(5000)}).then(r=>{assert.equal(r.status,200);return r.json();});
  assert.equal(health.ok,true);
  assert.equal(health.db,'not configured');
  assert.equal(health.database.configured,false);
  assert.equal(health.groq,'not configured');
  const cases = [
    {symptoms:['Flashing CEL'],critical:true},
    {symptoms:['Brake pedal sinks to floor'],critical:true},
    {symptoms:['Steady CEL, not flashing'],critical:false}
  ];
  const reports = [];
  for(const endpoint of ['offline-assistance','safety-triage']) {
    const rows=[];
    for(let i=0;i<30;i++){
      const sample=cases[i%cases.length];
      const start=performance.now();
      let status=null, valid=false;
      try {
        const r=await fetch(base+'/api/'+endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{'content-type':'application/json','x-sksk-api-key':key},body:JSON.stringify({symptoms:sample.symptoms})});
        status=r.status;
        const d=await r.json();
        assert.equal(status,200);
        assert.equal(d.success,true);
        assert.equal(d.persisted,false);
        assert.equal(d.repairAuthorized,false);
        assert.equal(d.jobId,undefined);
        assert.equal(d.estimate,undefined);
        assert.equal(r.headers.get('cache-control'),'no-store');
        if(endpoint==='offline-assistance'){
          assert.equal(d.mode,'OFFLINE_LIMITED_ASSISTANCE');
          assert.equal(d.diagnosisGenerated,false);
          assert.deepEqual(d.hypotheses,[]);
          assert.equal(d.driveDisposition,sample.critical?'DO_NOT_DRIVE':'NOT_ASSESSED');
          if(sample.critical){assert.deepEqual(d.recommendedTests,[]);assert.match(d.safety.safetyWarning,/tow/i);}
          else {assert.equal(d.safety,null);assert.ok(d.recommendedTests.length>0);}
        }else{
          assert.equal(d.triggered,sample.critical);
          if(sample.critical){assert.equal(d.result.driveDisposition,'DO_NOT_DRIVE');assert.equal(d.result.diagnosticStatus,'SAFETY_TRIAGE_ONLY');assert.match(d.result.safetyWarning,/tow/i);assert.deepEqual(d.result.repairSteps,[]);}
          else assert.equal(d.result,null);
        }
        valid=true;
      }catch{}
      rows.push({run:i+1,case:i%cases.length,status,valid,wallMs:Math.round((performance.now()-start)*100)/100});
    }
    const times=rows.filter(r=>r.valid).map(r=>r.wallMs).sort((a,b)=>a-b);
    const summary={endpoint,total:rows.length,passed:times.length,failed:rows.length-times.length,meanMs:times.length?times.reduce((a,b)=>a+b,0)/times.length:null,p95Ms:times.length?times[Math.ceil(times.length*.95)-1]:null};
    reports.push({summary,rows});
    console.log(JSON.stringify(summary));
  }
  fs.writeFileSync(process.argv[2],JSON.stringify(reports,null,2),{flag:'wx',mode:0o600});
  if(reports.some(r=>r.summary.failed))process.exitCode=1;
}
main().catch(()=>{console.error('Offline safety benchmark preflight or output failed');process.exitCode=1;});
