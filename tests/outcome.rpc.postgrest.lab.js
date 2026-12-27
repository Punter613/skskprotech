'use strict';

// Optional native lab: only the private socket created by the shell harness.
// Uses the real Supabase SDK, authentication middleware and HTTP jobs router.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const { verifiedJobPayload } = require('./fixtures/verified.outcome.job');
const socket = process.env.SKSK_LAB_REST_SOCKET;
assert.match(socket || '', /^\/tmp\/sksk-outcome-pg\.[A-Za-z0-9]+\/rest\.sock$/);
assert.ok(fs.statSync(socket).isSocket());
const secret = process.env.SKSK_LAB_JWT_SECRET;
assert.match(secret || '', /^[a-f0-9]{64}$/);
function jwt(role) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ role, exp: Math.floor(Date.now()/1000)+300 })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(header+'.'+payload).digest('base64url');
  return header+'.'+payload+'.'+signature;
}
async function listen(server) {
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  return 'http://127.0.0.1:'+server.address().port;
}
async function close(server) {
  if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}
async function main() {
  const proxy = http.createServer((req,res) => {
    if (!req.url.startsWith('/rest/v1/')) { res.writeHead(404).end(); return; }
    const upstream = http.request({ socketPath:socket, path:req.url.slice('/rest/v1'.length),
      method:req.method, headers:req.headers }, response => {
      res.writeHead(response.statusCode,response.headers); response.pipe(res);
    });
    upstream.on('error',() => res.writeHead(502).end());
    req.pipe(upstream);
  });
  let appServer;
  try {
    process.env.SUPABASE_URL = await listen(proxy);
    process.env.SUPABASE_SERVICE_ROLE_KEY = jwt('service_role');
    const keys = { a:crypto.randomBytes(32).toString('hex'), b:crypto.randomBytes(32).toString('hex') };
    process.env.SKSK_API_KEYS = keys.a+','+keys.b;
    process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({ [keys.a]:'shop-a', [keys.b]:'shop-b' });
    const { supabase } = require('../src/db');
    const { requireApiAccess } = require('../src/middleware/api.access');
    const { invalidateJobCache } = require('../src/services/job.lifecycle');
    const router = require('../src/routes/jobs.protected');
    const app = express();
    app.use(express.json());
    app.use('/api/jobs', requireApiAccess, router);
    appServer = http.createServer(app);
    const base = await listen(appServer);
    const jobId = 'DB013-NATIVE-HTTP';
    const job = { ...verifiedJobPayload(jobId), shopId:'shop-a', revision:4 };
    let reply = await supabase.from('service_jobs').insert({ job_id:jobId,shop_id:job.shopId,status:job.status,payload:job });
    assert.equal(reply.error,null,JSON.stringify(reply.error));
    async function call(path,body,key=keys.a) {
      const response = await fetch(base+'/api/jobs/'+jobId+path, {
        method:body===undefined?'GET':'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+key},
        ...(body===undefined?{}:{body:JSON.stringify(body)})
      });
      return {status:response.status,body:await response.json()};
    }
    async function readDurable() {
      const {data,error}=await supabase.from('service_jobs').select('status,payload').eq('job_id',jobId).single();
      assert.equal(error,null,JSON.stringify(error));return data;
    }
    async function events() {
      const {data,error}=await supabase.from('job_outcome_events').select('fingerprint,event_type').eq('job_id',jobId);
      assert.equal(error,null,JSON.stringify(error));return data;
    }
    const rpcArgs={
      p_job_id:jobId,p_shop_id:'shop-a',p_expected_revision:4,p_event_type:'REPAIR_COMPLETED',
      p_verified_case_fingerprint:'lab-only',p_repair_resolution_fingerprint:null,p_estimate_fingerprint:null,
      p_invoiced_estimate_fingerprint:null,p_performed_repair:{completedBy:'fixture'},p_completion_event_fingerprint:null,
      p_outcome:null,p_supersedes_event_fingerprint:null,p_recorded_by:'fixture',p_schema_version:1,p_fingerprint:'denied-direct'
    };
    for (const role of ['anon','authenticated']) {
      const response=await fetch(process.env.SUPABASE_URL+'/rest/v1/rpc/record_job_outcome_event_v2',{
        method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+jwt(role)},body:JSON.stringify(rpcArgs)
      });
      assert.ok([401,403,404].includes(response.status),'Direct '+role+' call did not deny: '+response.status);
      await response.text();
    }
    assert.equal((await events()).length,0);
    assert.equal((await call('/repair-completed',{},keys.b)).status,404);
    const completed=await call('/repair-completed',{completedBy:'fixture',shopId:'shop-b',expectedRevision:999});
    assert.equal(completed.status,201,JSON.stringify(completed.body));
    let durable=await readDurable();
    assert.equal(durable.status,'REPAIR_COMPLETED');assert.equal(durable.payload.revision,5);
    // A second backend changes the durable revision while this instance has
    // a revision-5 cached snapshot. The real RPC, not the mock, rejects it.
    assert.equal((await call('',undefined)).body.job.revision,5);
    reply=await supabase.from('service_jobs').update({payload:{...durable.payload,revision:6}}).eq('job_id',jobId);
    assert.equal(reply.error,null,JSON.stringify(reply.error));
    const stale=await call('/outcome',{result:'wrong',symptomResolved:false,recordedBy:'fixture'});
    assert.equal(stale.status,409,JSON.stringify(stale.body));
    assert.equal(stale.body.code,'JOB_REVISION_CONFLICT');
    assert.equal((await events()).length,1);
    assert.equal((await readDurable()).payload.revision,6);
    const outcome=await call('/outcome',{result:'wrong',symptomResolved:false,recordedBy:'fixture'});
    assert.equal(outcome.status,201,JSON.stringify(outcome.body));
    assert.equal(outcome.body.learningIngested,true,JSON.stringify(outcome.body));
    const correction=await call('/outcome',{result:'correct',symptomResolved:true,recordedBy:'fixture',supersedesEventFingerprint:outcome.body.event.fingerprint});
    assert.equal(correction.status,201,JSON.stringify(correction.body));
    assert.equal(correction.body.learningIngested,true,JSON.stringify(correction.body));
    const { validateActiveFeedback } = require('../src/core/learning/active.feedback.projection');
    const stored = await supabase.from('feedback_examples').select('id,request_id,labels,metadata').eq('request_id',jobId);
    assert.equal(stored.error,null);
    const checked = await validateActiveFeedback(supabase,stored.data);
    assert.equal(checked.rows.length,1);
    assert.equal(checked.rows[0].labels.confirmedRepairCase.sourceEventFingerprint,correction.body.event.fingerprint);
    const retry = await call('/outcome-learning/reconcile',{sourceEventFingerprint:correction.body.event.fingerprint});
    assert.equal(retry.status,200,JSON.stringify(retry.body));
    assert.equal((await call('/outcome-learning/reconcile',{sourceEventFingerprint:outcome.body.event.fingerprint})).status,409);
    assert.equal((await call('/outcome-learning/reconcile',{sourceEventFingerprint:correction.body.event.fingerprint},keys.b)).status,404);
    assert.equal((await supabase.from('feedback_examples').select('id').eq('request_id',jobId)).data.length,2);
    invalidateJobCache(jobId,'shop-a');
    const readback=await call('',undefined);
    assert.equal(readback.body.job.revision,8);
    assert.equal(readback.body.status,'OUTCOME_CONFIRMED');
    const history=await call('/outcome-events',undefined);
    assert.equal(history.body.events.length,3);
    assert.equal(history.body.events.find(e=>e.fingerprint===correction.body.event.fingerprint).supersedesEventFingerprint,outcome.body.event.fingerprint);
    durable=await readDurable();
    assert.equal(durable.payload.status,'OUTCOME_CONFIRMED');
    assert.equal(durable.payload.revision,8);
    assert.equal((await events()).length,3);
    console.log('PASS: real HTTP jobs routes + auth middleware + Supabase SDK + PostgREST + PostgreSQL; direct client roles denied, cross-shop denied, stale snapshot rejected, correction read back.');
  } finally { await close(appServer); await close(proxy); }
}
main().catch(error => { console.error(error); process.exitCode=1; });
