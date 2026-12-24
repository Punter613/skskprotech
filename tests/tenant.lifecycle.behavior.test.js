'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const lifecycle = require('../src/services/job.lifecycle');
const outcomes = require('../src/services/job.outcome.events');

function resetStores() {
  global.__jobs = {};
  global.__jobOutcomeEvents = {};
}

test.beforeEach(resetStores);

test('shop B cannot read or mutate shop A lifecycle', async () => {
  const a = await lifecycle.createJob({ jobId: 'TENANT-JOB-1', customerName: 'A' }, 'shop-a');
  assert.equal(a.shopId, 'shop-a');
  assert.equal((await lifecycle.getJob(a.jobId, 'shop-a')).jobId, a.jobId);
  assert.equal(await lifecycle.getJob(a.jobId, 'shop-b'), null);
  assert.equal(await lifecycle.patchJob(a.jobId, { status: 'TESTING' }, 'shop-b'), null);
  assert.equal((await lifecycle.getJob(a.jobId, 'shop-a')).status, 'DIAGNOSING');
});

test('shop ownership cannot be reassigned by a scoped patch', async () => {
  const a = await lifecycle.createJob({ jobId: 'TENANT-JOB-2' }, 'shop-a');
  const updated = await lifecycle.patchJob(a.jobId, { shopId: 'shop-b', status: 'TESTING' }, 'shop-a');
  assert.equal(updated.shopId, 'shop-a');
  assert.equal(await lifecycle.getJob(a.jobId, 'shop-b'), null);
});

test('return visits stay inside the owning shop', async () => {
  const a = await lifecycle.createJob({ jobId: 'TENANT-JOB-3' }, 'shop-a');
  const child = await lifecycle.createReturnVisit(a.jobId, {}, 'shop-a');
  assert.ok(child);
  assert.equal(child.shopId, 'shop-a');
  assert.equal((await lifecycle.findReturnVisits(a.jobId, 'shop-a')).length, 1);
  assert.equal((await lifecycle.findReturnVisits(a.jobId, 'shop-b')).length, 0);
});

test('outcome-event service rejects a foreign shop before event storage', async () => {
  await lifecycle.createJob({ jobId: 'TENANT-JOB-4' }, 'shop-a');
  const event = {
    jobId: 'TENANT-JOB-4',
    eventType: 'REPAIR_COMPLETED',
    fingerprint: 'fp-1',
    performedRepair: {}
  };
  await assert.rejects(() => outcomes.recordOutcomeEvent(event, 'shop-b', 1), /not found/);
  assert.deepEqual(await outcomes.getJobOutcomeEvents('TENANT-JOB-4', 'shop-b'), []);
  assert.deepEqual(global.__jobOutcomeEvents, {});
});


test('successful in-memory outcome transition updates only the owning shop cache key', async () => {
  const job = await lifecycle.createJob({ jobId: 'TENANT-JOB-5', vin: '1FTFW1ET1EFA00011' }, 'shop-a'); // release needs a VIN (owner ruling Dec 23 2026)
  await lifecycle.patchJob(job.jobId, { status: 'TESTING' }, 'shop-a');
  await lifecycle.patchJob(job.jobId, { status: 'VERIFIED' }, 'shop-a');
  const event = {
    jobId: job.jobId,
    eventType: 'REPAIR_COMPLETED',
    fingerprint: 'fp-tenant-5',
    performedRepair: {}
  };
  await outcomes.recordOutcomeEvent(event, 'shop-a', (await lifecycle.getJob(job.jobId, 'shop-a')).revision);
  assert.equal((await lifecycle.getJob(job.jobId, 'shop-a')).status, 'REPAIR_COMPLETED');
  assert.equal(await lifecycle.getJob(job.jobId, 'shop-b'), null);
  assert.equal((await outcomes.getJobOutcomeEvents(job.jobId, 'shop-a')).length, 1);
  assert.equal((await outcomes.getJobOutcomeEvents(job.jobId, 'shop-b')).length, 0);
});


test('patchJob rejects lifecycle stage skips and backward commercial transitions', async () => {
  const job = await lifecycle.createJob({ jobId: 'PATCH-AUTH-1' });
  await assert.rejects(
    () => lifecycle.patchJob(job.jobId, { status: 'INVOICED', invoice: { forged: true } }),
    /Illegal job status transition: DIAGNOSING -> INVOICED/
  );
  assert.equal((await lifecycle.getJob(job.jobId)).status, 'DIAGNOSING');
  assert.equal((await lifecycle.getJob(job.jobId)).invoice, null);

  await lifecycle.patchJob(job.jobId, { status: 'TESTING' });
  await lifecycle.patchJob(job.jobId, { status: 'VERIFIED' });
  await lifecycle.patchJob(job.jobId, { status: 'ESTIMATED' });
  await lifecycle.patchJob(job.jobId, { status: 'INVOICED' });
  await assert.rejects(
    () => lifecycle.patchJob(job.jobId, { status: 'ESTIMATED' }),
    /Illegal job status transition: INVOICED -> ESTIMATED/
  );
  assert.equal((await lifecycle.getJob(job.jobId)).status, 'INVOICED');
});

test('patchJob preserves the intentional evidence-reassessment transition back to TESTING', async () => {
  const job = await lifecycle.createJob({ jobId: 'PATCH-AUTH-2' });
  await lifecycle.patchJob(job.jobId, { status: 'TESTING' });
  await lifecycle.patchJob(job.jobId, { status: 'VERIFIED' });
  await lifecycle.patchJob(job.jobId, { status: 'ESTIMATED' });
  const reassessing = await lifecycle.patchJob(job.jobId, { status: 'TESTING' });
  assert.equal(reassessing.status, 'TESTING');
});


test('estimate-only lifecycle may finalize without manufacturing diagnostic status', async () => {
  const job = await lifecycle.createJob({ jobId: 'PATCH-AUTH-3' });
  await lifecycle.patchJob(job.jobId, {
    intake: { ...job.intake, estimateOnly: true }
  });
  await assert.rejects(
    () => lifecycle.patchJob(job.jobId, { status: 'INVOICED', invoice: { type: 'FINAL_INVOICE', status: 'DRAFT' } }),
    /Illegal job status transition: DIAGNOSING -> INVOICED/
  );
  const invoiced = await lifecycle.patchJob(job.jobId, {
    status: 'INVOICED',
    invoice: { type: 'FINAL_INVOICE', status: 'FINAL' }
  });
  assert.equal(invoiced.status, 'INVOICED');
  assert.equal(invoiced.verification, null);
});

test('outcome transitions advance revision and reject stale lifecycle patches', async () => {
  const shop = 'shop-revision';
  const job = await lifecycle.createJob({jobId:'OUTCOME-REVISION',vin:'1FTFW1ET1EFA00012'},shop);
  await lifecycle.patchJob(job.jobId,{status:'TESTING'},shop);
  const verified = await lifecycle.patchJob(job.jobId,{status:'VERIFIED'},shop);
  await outcomes.recordOutcomeEvent({jobId:job.jobId,eventType:'REPAIR_COMPLETED',fingerprint:'completion'},shop,verified.revision);
  const completed = await lifecycle.getJob(job.jobId,shop);
  assert.equal(completed.revision,verified.revision+1);
  await assert.rejects(lifecycle.patchJob(job.jobId,{status:'VERIFIED'},shop,{expectedRevision:verified.revision}),{code:'JOB_REVISION_CONFLICT'});
  await outcomes.recordOutcomeEvent({jobId:job.jobId,eventType:'OUTCOME_RECORDED',fingerprint:'outcome'},shop,completed.revision);
  const confirmed = await lifecycle.getJob(job.jobId,shop);
  assert.equal(confirmed.revision,completed.revision+1);
  assert.equal(confirmed.status,'OUTCOME_CONFIRMED');
  await assert.rejects(lifecycle.patchJob(job.jobId,{status:'REPAIR_COMPLETED'},shop,{expectedRevision:completed.revision}),{code:'JOB_REVISION_CONFLICT'});
});

test('same-revision memory outcome writers cannot both append, including corrections', async () => {
  const shop = 'shop-race';
  const job = await lifecycle.createJob({ jobId: 'OUTCOME-RACE', vin: '1FTFW1ET1EFA00013' }, shop);
  await lifecycle.patchJob(job.jobId, { status: 'TESTING' }, shop);
  const verified = await lifecycle.patchJob(job.jobId, { status: 'VERIFIED' }, shop);
  await outcomes.recordOutcomeEvent({ jobId: job.jobId, eventType: 'REPAIR_COMPLETED', fingerprint: 'completion' }, shop, verified.revision);
  const completed = await lifecycle.getJob(job.jobId, shop);
  const event = { jobId: job.jobId, eventType: 'OUTCOME_RECORDED' };
  await assert.rejects(outcomes.recordOutcomeEvent(event, shop), { code: 'JOB_REVISION_CONFLICT' });
  const results = await Promise.allSettled(['one', 'two'].map(fingerprint =>
    outcomes.recordOutcomeEvent({ ...event, fingerprint }, shop, completed.revision)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected' && r.reason.code === 'JOB_REVISION_CONFLICT').length, 1);
  assert.equal((await outcomes.getJobOutcomeEvents(job.jobId, shop)).length, 2);
  assert.equal((await lifecycle.getJob(job.jobId, shop)).revision, completed.revision + 1);
});

test('outcome revision parser accepts only safe nonnegative integer snapshots', () => {
  assert.equal(outcomes.outcomeRevision({}), 0);
  assert.equal(outcomes.outcomeRevision({ revision: null }), 0);
  assert.equal(outcomes.outcomeRevision({ revision: 7 }), 7);
  for (const revision of ['7', -1, 1.5, true, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => outcomes.outcomeRevision({ revision }), { code: 'JOB_REVISION_CONFLICT' });
  }
});
