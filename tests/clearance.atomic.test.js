'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../src/db');
const shop = 'shop-atomic';
const code = 'Synthetic-code';
const actor = { type: 'supabase_user', userId: 'tech-1', shopId: shop, shopRole: 'owner' };
const vin = '1FTFW1EF5FFA00071';
const evidence = { correctiveAction: 'Synthetic correction', verifiedResult: 'Synthetic result' };
const version = '2026-12-27T00:00:00.000Z';
const salt = 'ab'.repeat(16);
const row = { shop_id: shop, code_hash: crypto.scryptSync(code, Buffer.from(salt,'hex'),64).toString('hex'),
  salt, holder: 'Owner', failed_attempts: 1, locked_until: null, updated_at: version };
const held = { jobId: 'held', shopId: shop, revision: 2, status: 'DIAGNOSING', vehicle: { vin },
  diagnosis: { result: { driveDisposition:'DO_NOT_DRIVE' }, revision:1, recordedAt:'fixture' }, safetyClearances: [] };
const clones = value => JSON.parse(JSON.stringify(value));

async function withRpc(fn) {
  let job=clones(held), codeRow=clones(row);
  const calls=[], audit=[];
  let failure=null, committedDespiteError=false;
  const client = {
    from(table) {
      assert.ok(['service_jobs','shop_clearance_codes'].includes(table));
      return { select(){return this;}, eq(){return this;}, async maybeSingle(){
        return {data: table==='service_jobs'?{payload:clones(job)}:clones(codeRow),error:null};
      }};
    },
    async rpc(name,args) {
      calls.push({name,args});
      if (failure && !committedDespiteError) return {data:null,error:failure};
      if (name==='commit_safety_hold_clearance_v1') {
        job={...job,revision:job.revision+1,safetyClearances:[...job.safetyClearances,clones(args.p_record)]};
        audit.push({event_id:args.p_record.clearanceId,event_type:'HOLD_CLEARED'});
      } else if (name==='commit_clearance_code_event_v1') {
        codeRow={...codeRow,...args.p_next,updated_at:'2026-12-27T00:01:00.000Z'};
        audit.push({event_id:args.p_event_id,event_type:args.p_event_type});
      } else throw Error('unexpected RPC');
      return failure?{data:null,error:failure}:{data:true,error:null};
    }
  };
  const savedDb=db.supabase, savedJobs=global.__jobs;
  const ids=['../src/services/job.lifecycle','../src/services/hold.clearance','../src/services/diagnostic.reassessment'];
  db.supabase=client; global.__jobs={};
  for(const id of ids)delete require.cache[require.resolve(id)];
  try {
    const c=require('../src/services/hold.clearance');
    await fn(c,{calls,audit,job:()=>job,codeRow:()=>codeRow,
      fail:(error,committed=false)=>{failure=error;committedDespiteError=committed;}});
  } finally {
    db.supabase=savedDb;global.__jobs=savedJobs;
    for(const id of ids)delete require.cache[require.resolve(id)];
  }
}
const input=c=>({code,evidence,attestation:c.ATTESTATION});
test('durable clear uses one version- and revision-bound RPC; no split table writes',async()=>{
  await withRpc(async(c,f)=>{
    const record=await c.clearSafetyHold('held',shop,input(c),actor);
    assert.equal(f.calls.length,1);
    const {name,args}=f.calls[0];
    assert.equal(name,'commit_safety_hold_clearance_v1');
    assert.equal(args.p_shop_id,shop);assert.equal(args.p_job_id,'held');
    assert.equal(args.p_expected_revision,2);assert.equal(args.p_expected_code_updated_at,version);
    assert.equal(args.p_record.clearanceId,record.clearanceId);
    assert.equal(f.audit[0].event_id,record.clearanceId);
    assert.equal(JSON.stringify(args).includes(code),false);
  });
});
test('durable clear on RPC failure or stale code never reports success or writes separate audit',async()=>{
  for(const [error,expected] of [[{code:'PT409',message:'JOB_REVISION_CONFLICT'},'JOB_REVISION_CONFLICT'],
    [{code:'PT409',message:'CLEARANCE_CODE_CONFLICT'},'CLEARANCE_CODE_CONFLICT'],
    [{code:'PGRST202',message:'missing RPC'},'SAFETY_HOLD_LOOKUP_FAILED']]){
    await withRpc(async(c,f)=>{
      f.fail(error);
      await assert.rejects(c.clearSafetyHold('held',shop,input(c),actor),e=>e.code===expected);
      assert.equal(f.audit.length,0);assert.equal(f.job().safetyClearances.length,0);
      assert.equal(f.calls.length,1);
    });
  }
});
test('ambiguous committed response remains unknown; fresh retry detects already-cleared without duplicate',async()=>{
  await withRpc(async(c,f)=>{
    f.fail({code:'NETWORK',message:'lost response'},true);
    await assert.rejects(c.clearSafetyHold('held',shop,input(c),actor),e=>e.code==='SAFETY_HOLD_LOOKUP_FAILED');
    assert.equal(f.audit.length,1);
    f.fail(null);
    await assert.rejects(c.clearSafetyHold('held',shop,input(c),actor),e=>e.code==='SAFETY_HOLD_ALREADY_CLEARED');
    assert.equal(f.calls.length,1);assert.equal(f.job().safetyClearances.length,1);
  });
});
test('change checks the original version; reset and failed attempts also use one audited RPC each',async()=>{
  await withRpc(async(c,f)=>{
    await c.setClearanceCode(shop,{code:'Replacement-code',currentCode:code,holder:'Owner'},actor);
    assert.equal(f.calls[0].args.p_event_type,'CHANGE');
    assert.equal(f.calls[0].args.p_expected_updated_at,version);
    assert.equal(f.calls.length,1);
    await c.resetClearanceCode(shop,{code:'Reset-code',holder:'Owner'},actor);
    assert.equal(f.calls[1].args.p_event_type,'RESET');
    await assert.rejects(c.clearSafetyHold('held',shop,input(c),actor),e=>e.code==='CLEARANCE_CODE_REJECTED');
    assert.equal(f.calls[2].args.p_event_type,'FAILED_ATTEMPT');
    assert.equal(f.calls.length,3);
  });
});
test('migration mirrors and invoker-only RPCs are pinned; no direct job/audit mutation fallback',()=>{
  const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
  const sql=read('db/migrations/019_atomic_clearance.sql');
  assert.equal(sql,read('supabase/migrations/20261227030000_atomic_clearance.sql'));
  assert.equal((sql.match(/security invoker set search_path = ''/g)||[]).length,2);
  assert.equal((sql.match(/revoke all on function.*from public, anon, authenticated/g)||[]).length,2);
  assert.equal((sql.match(/grant execute on function.*to service_role/g)||[]).length,2);
  const service=read('src/services/hold.clearance.js');
  assert.doesNotMatch(service,/appendCodeEvent|patchJob\(/);
  assert.match(read('.github/workflows/ci.yaml'),/run: bash scripts\/test-atomic-clearance-postgres\.sh/);
});

test('credential-free memory transaction rolls back audit when the job write rejects',async()=>{
  const savedDb=db.supabase,savedJobs=global.__jobs,savedCodes=global.__shopClearanceCodes,savedEvents=global.__clearanceCodeEvents;
  const ids=['../src/services/job.lifecycle','../src/services/hold.clearance','../src/services/diagnostic.reassessment'];
  db.supabase=null;global.__jobs={};global.__shopClearanceCodes={};global.__clearanceCodeEvents=[];
  for(const id of ids)delete require.cache[require.resolve(id)];
  try {
    const c=require('../src/services/hold.clearance');
    const jobs=require('../src/services/job.lifecycle');
    const j=await jobs.createJob({vin},shop);
    await jobs.patchJob(j.jobId,{diagnosis:held.diagnosis},shop);
    await c.setClearanceCode(shop,{code,holder:'Owner'},actor);
    Object.freeze(global.__jobs);
    await assert.rejects(c.clearSafetyHold(j.jobId,shop,input(c),actor),e=>e.code==='SAFETY_HOLD_LOOKUP_FAILED');
    assert.deepEqual(global.__clearanceCodeEvents.map(e=>e.event_type),['SET']);
    assert.equal((await jobs.getJob(j.jobId,shop,{fresh:true})).safetyClearances?.length||0,0);
  } finally {
    db.supabase=savedDb;global.__jobs=savedJobs;global.__shopClearanceCodes=savedCodes;global.__clearanceCodeEvents=savedEvents;
    for(const id of ids)delete require.cache[require.resolve(id)];
  }
});

test('real clearance HTTP route reports durable rejection vs committed success without leaking credentials',async()=>{
  await withRpc(async(c,f)=>{
    const express=require('express');
    const routeId=require.resolve('../src/routes/jobs');
    delete require.cache[routeId];
    const app=express();
    app.use(express.json());
    app.use('/api/jobs',(req,res,next)=>{req.shopId=shop;req.auth=actor;next();},require(routeId));
    const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    try {
      const url='http://127.0.0.1:'+server.address().port+'/api/jobs/held/safety-clearance';
      const post=()=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input(c))});
      f.fail({code:'PGRST202',message:'RPC unavailable'});
      const refused=await post();assert.equal(refused.status,503);
      const refusedBody=await refused.json();assert.equal(refusedBody.success,false);
      assert.equal(f.audit.length,0);assert.equal(f.job().safetyClearances.length,0);
      f.fail(null);
      const accepted=await post();assert.equal(accepted.status,201);
      const body=await accepted.json();assert.equal(body.safetyDisposition,'CLEARED');
      assert.equal(body.clearance.clearanceId,f.audit[0].event_id);
      for(const secret of [code,row.code_hash,row.salt])assert.equal(JSON.stringify(body).includes(secret),false);
      const repeat=await post();assert.equal(repeat.status,409);
      assert.equal(f.audit.length,1);
    } finally {
      await new Promise(resolve=>server.close(resolve));delete require.cache[routeId];
    }
  });
});
