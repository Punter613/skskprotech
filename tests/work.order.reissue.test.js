'use strict';

// Ruling 10 (Brian, Dec 26 2026): "Cancelled item: reissue allowed with audit
// trail." Hermetic: in-memory job store, no Supabase client, loopback HTTP.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const db = require('../src/db');

const {
  createEstimateOnlyLifecycle,
  createQuickEstimate,
  recordCustomerDecisions
} = require('../src/services/customer.estimate.center');
const { getJob, patchJob } = require('../src/services/job.lifecycle');
const workOrderService = require('../src/services/work.order');
const {
  createWorkOrder,
  listWorkOrders,
  updateWorkItemState,
  workOrderSummary
} = workOrderService;
const { createFinalInvoice } = require('../src/services/final.work.invoice');

const VIN = '1HGCV1F30JA000077';
const reissue = (...args) => {
  assert.equal(typeof workOrderService.reissueCancelledWorkItem, 'function', 'no reissue path exists for a CANCELLED work item');
  return workOrderService.reissueCancelledWorkItem(...args);
};
const authorize = (...args) => {
  assert.equal(typeof workOrderService.authorizeReissuedWorkItem, 'function', 'no fresh-authorization path exists for a reissued work item');
  const [jobId, workOrderId, workItemId, input, ...rest] = args;
  return workOrderService.authorizeReissuedWorkItem(jobId, workOrderId, workItemId, { recordedBy: 'service desk', ...input }, ...rest);
};

test.beforeEach(() => { global.__jobs = {}; });

async function seed({ shop = '', vin = VIN, items } = {}) {
  const job = await createEstimateOnlyLifecycle({
    customer: { name: 'Reissue Test Customer' },
    vin,
    vehicle: { year: 2018, make: 'Honda', model: 'Accord', mileage: 90000 },
    requestedService: 'Customer requested brake and alignment service'
  }, shop);
  const estimate = await createQuickEstimate(job.jobId, {
    basis: 'CUSTOMER_REQUEST',
    laborRate: 100,
    taxRate: 0,
    workItems: items || [
      { description: 'Front brake service', partsCost: 300, laborHours: 2, priority: 'WARNING' }, // 500.00
      { description: 'Wheel alignment', partsCost: 0, laborHours: 1, priority: 'ROUTINE' } // 100.00
    ]
  }, shop);
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED', note: 'Approved brakes at counter' },
    { itemId: 'LI-002', decision: 'AUTHORIZED', note: 'Approved alignment' }
  ], shop);
  const { workOrder } = await createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId, revision: estimate.revision,
    itemIds: ['LI-001', 'LI-002'], requestId: 'wo-reissue-seed', recordedBy: 'service desk'
  }, shop);
  return { jobId: job.jobId, estimate, workOrder };
}

async function cancelFirst(jobId, workOrderId, shop = '') {
  return updateWorkItemState(jobId, workOrderId, 'WOI-001', {
    state: 'CANCELLED', note: 'Customer postponed brakes', recordedBy: 'service desk'
  }, shop);
}

async function revisionOf(jobId, shop = '') {
  return Number((await getJob(jobId, shop, { fresh: true })).revision) || 0;
}

async function seedCancelled(opts = {}) {
  const seeded = await seed(opts);
  await cancelFirst(seeded.jobId, seeded.workOrder.workOrderId, opts.shop || '');
  return { ...seeded, revision: await revisionOf(seeded.jobId, opts.shop || '') };
}

async function completeItem(jobId, workOrderId, workItemId, shop = '') {
  await updateWorkItemState(jobId, workOrderId, workItemId, { state: 'IN_PROGRESS', recordedBy: 'tech' }, shop);
  return updateWorkItemState(jobId, workOrderId, workItemId, {
    state: 'COMPLETED', completionNote: `${workItemId} performed and checked`, recordedBy: 'tech'
  }, shop);
}

test('base reproduction: a cancelled line cannot re-enter any Work Order without the audited reissue path', async () => {
  const { jobId, estimate, workOrder } = await seedCancelled();
  // The only existing creation path refuses the cancelled source line.
  await assert.rejects(async () => createWorkOrder(jobId, {
    estimateId: estimate.estimateId, revision: estimate.revision, itemIds: ['LI-001'], requestId: 'retry-cancelled'
  }), error => error.code === 'WORK_ORDER_SCOPE_OVERLAP');
  // A CANCELLED item cannot transition back to work.
  await assert.rejects(async () => updateWorkItemState(jobId, workOrder.workOrderId, 'WOI-001', { state: 'READY' }),
    error => error.code === 'INVALID_WORK_ITEM_TRANSITION');
  // Ruling 10 requires a reissue path.
  assert.equal(typeof workOrderService.reissueCancelledWorkItem, 'function');
});

test('reissue preserves the cancelled original untouched and creates a separately identified, linked, audited item', async () => {
  const { jobId, workOrder, revision } = await seedCancelled();
  const before = (await listWorkOrders(jobId))[0];
  const originalBefore = before.workItems.find(item => item.workItemId === 'WOI-001');

  const result = await reissue(jobId, workOrder.workOrderId, 'WOI-001', {
    requestId: 'reissue-1', expectedRevision: revision, reason: 'Customer called back and wants the brakes done', recordedBy: 'service desk'
  });
  assert.equal(result.created, true);
  const item = result.workItem;
  assert.equal(item.workItemId, 'WOI-003');
  assert.notEqual(item.workItemId, 'WOI-001');
  assert.equal(item.sourceItemId, 'LI-001');
  assert.equal(item.state, 'AWAITING_AUTHORIZATION');
  assert.equal(item.authorizationSnapshot, null, 'original authorization is never reused');
  assert.deepEqual(item.reissue.reissuedFrom, { workOrderId: workOrder.workOrderId, workItemId: 'WOI-001' });
  assert.equal(item.reissue.reason, 'Customer called back and wants the brakes done');
  assert.equal(item.reissue.requestId, 'reissue-1');
  assert.equal(item.reissue.priorAuthorizationReused, false);
  assert.ok(Date.parse(item.reissue.reissuedAt));
  assert.equal(item.reissue.actor.label, 'service desk');
  assert.equal(item.reissue.actor.identityVerified, false);
  assert.equal(item.executionHistory.length, 1);
  assert.equal(item.executionHistory[0].event, 'REISSUED');
  assert.equal(item.executionHistory[0].state, 'AWAITING_AUTHORIZATION');

  const after = (await listWorkOrders(jobId))[0];
  const original = after.workItems.find(entry => entry.workItemId === 'WOI-001');
  const { reissuedTo, ...originalRest } = original;
  assert.deepEqual(originalRest, originalBefore, 'original cancelled item and its history are untouched');
  assert.deepEqual(reissuedTo, { workOrderId: workOrder.workOrderId, workItemId: 'WOI-003', reissuedAt: item.reissue.reissuedAt });
  assert.equal(original.state, 'CANCELLED');
  assert.equal(after.scopeFingerprint, before.scopeFingerprint, 'the original authorized scope seal is unchanged');
  const audit = after.auditTrail.at(-1);
  assert.equal(audit.event, 'WORK_ITEM_REISSUED');
  assert.deepEqual(audit.from, { workOrderId: workOrder.workOrderId, workItemId: 'WOI-001' });
  assert.deepEqual(audit.to, { workOrderId: workOrder.workOrderId, workItemId: 'WOI-003' });
  assert.equal(audit.reason, item.reissue.reason);
  assert.equal(audit.requestId, 'reissue-1');
  assert.equal(result.lifecycleRevision, revision + 1);
});

test('reissued item needs a fresh customer authorization through the same gate before work or billing', async () => {
  const { jobId, workOrder, revision } = await seedCancelled();
  const originalDecisionAt = (await listWorkOrders(jobId))[0].workItems[0].authorizationSnapshot.decisionAt;
  await reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 'r1', expectedRevision: revision, reason: 'Back on', recordedBy: 'desk' });

  for (const state of ['READY', 'IN_PROGRESS', 'COMPLETED', 'BLOCKED']) {
    await assert.rejects(async () => updateWorkItemState(jobId, workOrder.workOrderId, 'WOI-003', { state, completionNote: 'x', blockedReason: 'x' }),
      error => error.code === 'REISSUE_AUTHORIZATION_REQUIRED', state);
  }
  await completeItem(jobId, workOrder.workOrderId, 'WOI-002');
  await assert.rejects(async () => createFinalInvoice(jobId, { requestId: 'inv-early', recordedBy: 'desk' }),
    error => error.code === 'WORK_REMAINS_OPEN', 'an unauthorized reissue blocks the final invoice');

  const rev = await revisionOf(jobId);
  await assert.rejects(async () => authorize(jobId, workOrder.workOrderId, 'WOI-003', { requestId: 'a1', expectedRevision: rev, decision: 'DECLINED', decisionNote: 'no' }),
    error => error.code === 'CUSTOMER_AUTHORIZATION_REQUIRED');
  await assert.rejects(async () => authorize(jobId, workOrder.workOrderId, 'WOI-003', { requestId: 'a1', expectedRevision: rev, decision: 'AUTHORIZED' }),
    error => error.code === 'AUTHORIZATION_NOTE_REQUIRED');
  await assert.rejects(async () => authorize(jobId, workOrder.workOrderId, 'WOI-002', { requestId: 'a1', expectedRevision: rev, decision: 'AUTHORIZED', decisionNote: 'x' }),
    error => error.code === 'NOT_A_REISSUED_ITEM', 'the reissue authorization path cannot re-authorize ordinary lines');

  const authorized = await authorize(jobId, workOrder.workOrderId, 'WOI-003', {
    requestId: 'a1', expectedRevision: rev, decision: 'AUTHORIZED', decisionNote: 'Customer approved by phone again', recordedBy: 'desk'
  });
  const snap = authorized.workItem.authorizationSnapshot;
  assert.equal(authorized.workItem.state, 'READY');
  assert.equal(snap.decision, 'AUTHORIZED');
  assert.equal(snap.freshAuthorizationForReissue, true);
  assert.notEqual(snap.decisionAt, originalDecisionAt);
  assert.ok(Date.parse(snap.decisionAt) >= Date.parse(authorized.workItem.reissue.reissuedAt));
  assert.equal(authorized.workItem.executionHistory.at(-1).event, 'REISSUE_AUTHORIZED');

  const replay = await authorize(jobId, workOrder.workOrderId, 'WOI-003', { requestId: 'a1', expectedRevision: 0, decision: 'AUTHORIZED', decisionNote: 'x' });
  assert.equal(replay.created, false);
  await assert.rejects(async () => authorize(jobId, workOrder.workOrderId, 'WOI-003', {
    requestId: 'a2', expectedRevision: await revisionOf(jobId), decision: 'AUTHORIZED', decisionNote: 'again'
  }), error => error.code === 'REISSUE_NOT_AWAITING_AUTHORIZATION');
});

test('totals: cancelled stays cancelled; the reissued scope is counted once, only after fresh authorization (integer cents)', async () => {
  const { jobId, workOrder } = await seed({ items: [
    { description: 'Odd-cent part', partsCost: 19.99, laborHours: 0.1, priority: 'ROUTINE' }, // 29.99
    { description: 'Second part', partsCost: 0.1, laborHours: 0.002, priority: 'ROUTINE' } // 0.10 + 0.20 = 0.30
  ] });
  const created = (await listWorkOrders(jobId))[0];
  const a = created.workItems[0].pricingSnapshot.estimatedTotal;
  const b = created.workItems[1].pricingSnapshot.estimatedTotal;
  const cents = value => Math.round(value * 100);
  const planned = created.totals.authorizedPlanned;
  assert.equal(cents(planned), cents(a) + cents(b));

  await cancelFirst(jobId, workOrder.workOrderId);
  let order = (await listWorkOrders(jobId))[0];
  assert.equal(cents(order.totals.cancelled), cents(a));
  assert.equal(cents(order.totals.authorizedPlanned), cents(a) + cents(b));

  await reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 'r', expectedRevision: await revisionOf(jobId), reason: 'back', recordedBy: 'desk' });
  order = (await listWorkOrders(jobId))[0];
  assert.equal(cents(order.totals.cancelled), cents(a), 'cancelled stays cancelled');
  assert.equal(cents(order.totals.cancelledReissued), cents(a));
  assert.equal(cents(order.totals.awaitingAuthorization), cents(a));
  assert.equal(cents(order.totals.authorizedPlanned), cents(b), 'unauthorized reissue is not authorized money');
  assert.equal(cents(order.totals.remaining), cents(b));
  assert.equal(order.status, 'READY');

  await authorize(jobId, workOrder.workOrderId, 'WOI-003', { requestId: 'a', expectedRevision: await revisionOf(jobId), decision: 'AUTHORIZED', decisionNote: 'ok again' });
  order = (await listWorkOrders(jobId))[0];
  assert.equal(cents(order.totals.authorizedPlanned), cents(a) + cents(b), 'reissued counted once in planned');
  assert.equal(cents(order.totals.remaining), cents(a) + cents(b), 'reissued counted once in remaining');
  assert.equal(cents(order.totals.cancelled), cents(a));
  assert.equal(cents(order.totals.awaitingAuthorization), 0);
  assert.equal(cents(order.totals.authorizedPlanned),
    cents(order.totals.completed) + cents(order.totals.remaining) + cents(order.totals.cancelled) - cents(order.totals.cancelledReissued));
  for (const value of Object.values(order.totals)) assert.equal(Number.isInteger(Math.round(value * 100)), true);

  const summary = workOrderSummary(await getJob(jobId));
  assert.equal(cents(summary[0].authorizedPlanned), cents(a) + cents(b));
  assert.equal(cents(summary[0].awaitingAuthorization), 0);
});

test('final invoice bills the reissued line once with its fresh authorization and never the cancelled original', async () => {
  const { jobId, workOrder, revision } = await seedCancelled();
  await reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 'r', expectedRevision: revision, reason: 'back', recordedBy: 'desk' });
  await authorize(jobId, workOrder.workOrderId, 'WOI-003', { requestId: 'a', expectedRevision: await revisionOf(jobId), decision: 'AUTHORIZED', decisionNote: 'Re-approved' });
  await completeItem(jobId, workOrder.workOrderId, 'WOI-002');
  await completeItem(jobId, workOrder.workOrderId, 'WOI-003');
  let order = (await listWorkOrders(jobId))[0];
  assert.equal(order.status, 'COMPLETED', 'a superseded cancelled line is represented by its reissue');

  const { invoice } = await createFinalInvoice(jobId, { requestId: 'inv-1', recordedBy: 'desk' });
  assert.deepEqual(invoice.lineItems.map(line => line.sourceWorkItemId).sort(), ['WOI-002', 'WOI-003']);
  assert.equal(invoice.totals.total, 600);
  const reissuedLine = invoice.lineItems.find(line => line.sourceWorkItemId === 'WOI-003');
  order = (await listWorkOrders(jobId))[0];
  assert.equal(reissuedLine.authorization.decisionAt, order.workItems.find(i => i.workItemId === 'WOI-003').authorizationSnapshot.decisionAt);
  assert.equal(reissuedLine.authorization.decisionNote, 'Re-approved');
  assert.equal(order.workItems.find(i => i.workItemId === 'WOI-001').billing, undefined);

  // Locked after the final invoice.
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 'late', expectedRevision: await revisionOf(jobId), reason: 'x', recordedBy: 'desk' }),
    error => ['FINAL_INVOICE_LOCKS_WORK_ORDER', 'WORK_ITEM_ALREADY_REISSUED'].includes(error.code));
});

test('reissue after the final invoice is refused', async () => {
  const { jobId, workOrder, revision } = await seedCancelled();
  await completeItem(jobId, workOrder.workOrderId, 'WOI-002');
  await createFinalInvoice(jobId, { requestId: 'inv-2', recordedBy: 'desk' });
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-001', {
    requestId: 'after-invoice', expectedRevision: await revisionOf(jobId), reason: 'x', recordedBy: 'desk'
  }), error => error.code === 'FINAL_INVOICE_LOCKS_WORK_ORDER');
  assert.ok(revision > 0);
});

test('duplicate reissue is refused; same requestId replays; requestId reuse for another item is refused', async () => {
  const { jobId, workOrder, revision } = await seedCancelled();
  const first = await reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 'dup-1', expectedRevision: revision, reason: 'back', recordedBy: 'desk' });
  const replay = await reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 'dup-1', expectedRevision: revision, reason: 'back', recordedBy: 'desk' });
  assert.equal(replay.created, false);
  assert.equal(replay.workItem.workItemId, first.workItem.workItemId);
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-001', {
    requestId: 'dup-2', expectedRevision: first.lifecycleRevision, reason: 'again', recordedBy: 'desk'
  }), error => error.code === 'WORK_ITEM_ALREADY_REISSUED' && error.reissuedTo.workItemId === 'WOI-003');
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-002', {
    requestId: 'dup-1', expectedRevision: first.lifecycleRevision, reason: 'x', recordedBy: 'desk'
  }), error => error.code === 'WORK_ORDER_IDEMPOTENCY_KEY_REUSED');
  const order = (await listWorkOrders(jobId))[0];
  assert.equal(order.workItems.length, 3);
  assert.equal(order.workItems.filter(item => item.reissue).length, 1);
});

test('concurrent reissue requests produce exactly one reissued item', async () => {
  const { jobId, workOrder, revision } = await seedCancelled();
  const outcomes = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
    reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: `race-${i}`, expectedRevision: revision, reason: 'race', recordedBy: 'desk' })));
  const ok = outcomes.filter(outcome => outcome.status === 'fulfilled');
  assert.equal(ok.length, 1);
  assert.equal(ok[0].value.created, true);
  for (const outcome of outcomes.filter(entry => entry.status === 'rejected')) {
    assert.ok(['JOB_REVISION_CONFLICT', 'WORK_ITEM_ALREADY_REISSUED'].includes(outcome.reason.code), outcome.reason.code);
  }
  const order = (await listWorkOrders(jobId))[0];
  assert.equal(order.workItems.filter(item => item.reissue).length, 1);
  assert.equal(order.auditTrail.filter(entry => entry.event === 'WORK_ITEM_REISSUED').length, 1);

  // Same requestId in parallel: one creation, the rest are replays of it.
  const fresh = await seedCancelled();
  const same = await Promise.all(Array.from({ length: 5 }, () =>
    reissue(fresh.jobId, fresh.workOrder.workOrderId, 'WOI-001', { requestId: 'same-key', expectedRevision: fresh.revision, reason: 'tap tap', recordedBy: 'desk' })));
  assert.equal(same.filter(entry => entry.created).length, 1);
  assert.equal(new Set(same.map(entry => entry.workItem.workItemId)).size, 1);
});

test('stale or missing expectedRevision is refused and writes nothing', async () => {
  const { jobId, workOrder, revision } = await seedCancelled();
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 's1', expectedRevision: revision - 1, reason: 'x', recordedBy: 'desk' }),
    error => error.code === 'JOB_REVISION_CONFLICT' && error.statusCode === 409 && error.currentRevision === revision);
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 's2', reason: 'x', recordedBy: 'desk' }),
    error => error.code === 'EXPECTED_REVISION_REQUIRED' && error.statusCode === 400);
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-001', { expectedRevision: revision, reason: 'x', recordedBy: 'desk' }),
    error => error.code === 'REQUEST_ID_REQUIRED');
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 's3', expectedRevision: revision, recordedBy: 'desk' }),
    error => error.code === 'REISSUE_REASON_REQUIRED');
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-002', { requestId: 's4', expectedRevision: revision, reason: 'x', recordedBy: 'desk' }),
    error => error.code === 'WORK_ITEM_NOT_CANCELLED');
  await assert.rejects(async () => reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 's5', expectedRevision: revision, reason: 'x' }),
    error => error.code === 'REISSUE_ACTOR_REQUIRED', 'an unattributed reissue is refused');
  assert.equal(await revisionOf(jobId), revision, 'nothing persisted');

  // A stale revision cannot authorize either.
  await reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 'ok', expectedRevision: revision, reason: 'x', recordedBy: 'desk' });
  await assert.rejects(async () => authorize(jobId, workOrder.workOrderId, 'WOI-003', { requestId: 'a', expectedRevision: revision, decision: 'AUTHORIZED', decisionNote: 'ok' }),
    error => error.code === 'JOB_REVISION_CONFLICT');
});

test('tampering with reissue linkage or the reissue record fails the integrity check', async () => {
  const { jobId, workOrder, revision } = await seedCancelled();
  await reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 't', expectedRevision: revision, reason: 'back', recordedBy: 'desk' });
  const mutate = async fn => {
    const job = await getJob(jobId, '', { fresh: true });
    const copy = JSON.parse(JSON.stringify(job.workOrderCenter));
    fn(copy.workOrders[0]);
    await patchJob(jobId, { workOrderCenter: copy });
  };
  const snapshot = JSON.parse(JSON.stringify((await getJob(jobId)).workOrderCenter));
  const restore = () => patchJob(jobId, { workOrderCenter: JSON.parse(JSON.stringify(snapshot)) });
  const cases = [
    order => { order.workItems[2].reissue.reason = 'edited'; },
    order => { delete order.workItems[0].reissuedTo; },
    order => { order.workItems[2].state = 'READY'; },
    order => { order.workItems[0].state = 'COMPLETED'; },
    order => { order.workItems[2].authorizationSnapshot = JSON.parse(JSON.stringify(order.workItems[1].authorizationSnapshot)); order.workItems[2].state = 'READY'; }
  ];
  for (const change of cases) {
    await mutate(change);
    await assert.rejects(async () => listWorkOrders(jobId), error => error.code === 'WORK_ORDER_SCOPE_INTEGRITY_FAILED', change.toString());
    await restore();
  }
  assert.equal((await listWorkOrders(jobId))[0].workItems.length, 3);
});

test('an active DO NOT DRIVE hold is respected exactly as other Work Order mutations: reissue stays open, release stays refused', async () => {
  const { jobId, workOrder, revision } = await seedCancelled();
  const { detectCriticalSafety, criticalSafetyResult } = require('../src/core/orchestrator/reported.safety');
  const held = criticalSafetyResult(detectCriticalSafety(['tire cords showing']));
  await patchJob(jobId, { diagnosis: { result: held, revision: 1, recordedAt: 'Sun 2026-12-27 6:00 PM EST (UTC-05:00)' } });
  const { safetyHoldStatus } = require('../src/services/hold.clearance');
  assert.equal((await safetyHoldStatus(await getJob(jobId), '')).safetyDisposition, 'DO_NOT_DRIVE');

  // Repair-side Work Order mutations stay open under a hold (hold.clearance policy)...
  const rev = await revisionOf(jobId);
  assert.ok(rev > revision);
  await reissue(jobId, workOrder.workOrderId, 'WOI-001', { requestId: 'held-r', expectedRevision: rev, reason: 'fix the hazard', recordedBy: 'desk' });
  await authorize(jobId, workOrder.workOrderId, 'WOI-003', { requestId: 'held-a', expectedRevision: await revisionOf(jobId), decision: 'AUTHORIZED', decisionNote: 'approved' });
  await completeItem(jobId, workOrder.workOrderId, 'WOI-002');
  await completeItem(jobId, workOrder.workOrderId, 'WOI-003');

  // ...the reissue never clears or weakens the hold, and the release step stays refused.
  const after = await getJob(jobId);
  assert.equal((await safetyHoldStatus(after, '')).safetyDisposition, 'DO_NOT_DRIVE');
  assert.equal(after.safetyClearances, undefined);
  await assert.rejects(async () => createFinalInvoice(jobId, { requestId: 'held-inv', recordedBy: 'desk' }),
    error => error.code === 'SAFETY_HOLD_ACTIVE');
});

// ---------- HTTP: shop scoping and actor attribution ----------

const ENV_KEYS = ['NODE_ENV', 'SKSK_SKIP_AUTH', 'SKSK_API_KEYS', 'SKSK_API_KEY', 'SKSK_SHOP_KEY_BINDINGS', 'SKSK_REQUIRE_PERSISTENCE', 'RENDER', 'IS_PULL_REQUEST'];

async function withApp(fn) {
  const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const savedSupabase = db.supabase;
  db.supabase = null;
  process.env.NODE_ENV = 'test';
  for (const k of ['SKSK_SKIP_AUTH', 'SKSK_API_KEY', 'SKSK_REQUIRE_PERSISTENCE', 'RENDER', 'IS_PULL_REQUEST']) delete process.env[k];
  process.env.SKSK_API_KEYS = 'k-reissue-alpha,k-reissue-beta';
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({ 'k-reissue-alpha': 'shop_alpha', 'k-reissue-beta': 'shop_beta' });
  const { requireApiAccess } = require('../src/middleware/api.access');
  const app = express();
  app.use(express.json());
  app.use('/api/jobs', requireApiAccess, (req, _res, next) => {
    const asUser = req.get('x-test-user');
    if (asUser) req.auth = { type: 'supabase_user', id: `user_${asUser}`, userId: asUser, shopId: req.shopId, shopRole: 'member' };
    next();
  }, require('../src/routes/jobs.protected'));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/jobs`;
  const call = async (path, key, body, user) => {
    const response = await fetch(base + path, { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-SKSK-API-Key': key, ...(user ? { 'X-Test-User': user } : {})
    }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  try {
    await fn({ call });
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.supabase = savedSupabase;
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('HTTP: another shop cannot reissue or authorize; the owning shop is attributed', async () => {
  await withApp(async ({ call }) => {
    const { jobId, workOrder, revision } = await seedCancelled({ shop: 'shop_alpha' });
    const path = `/${encodeURIComponent(jobId)}/work-orders/${workOrder.workOrderId}/items/WOI-001/reissue`;
    const body = { requestId: 'http-1', expectedRevision: revision, reason: 'Customer re-booked', recordedBy: 'front desk' };

    const denied = await call(path, 'k-reissue-beta', body);
    assert.equal(denied.status, 404);
    assert.equal(denied.body.code, 'LIFECYCLE_NOT_FOUND');
    assert.equal(await revisionOf(jobId, 'shop_alpha'), revision, 'cross-shop request wrote nothing');

    const created = await call(path, 'k-reissue-alpha', body, 'tech-7');
    assert.equal(created.status, 201);
    assert.equal(created.body.workItem.workItemId, 'WOI-003');
    assert.equal(created.body.workItem.state, 'AWAITING_AUTHORIZATION');
    assert.deepEqual(created.body.workItem.reissue.actor, {
      label: 'front desk', principalType: 'supabase_user', userId: 'tech-7', shopId: 'shop_alpha', identityVerified: true
    });
    const replay = await call(path, 'k-reissue-alpha', body);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.created, false);

    const authPath = `/${encodeURIComponent(jobId)}/work-orders/${workOrder.workOrderId}/items/WOI-003/authorization`;
    const authBody = { requestId: 'http-a', expectedRevision: created.body.lifecycleRevision, decision: 'AUTHORIZED', decisionNote: 'Approved again', recordedBy: 'front desk' };
    const deniedAuth = await call(authPath, 'k-reissue-beta', authBody);
    assert.equal(deniedAuth.status, 404);
    const stale = await call(authPath, 'k-reissue-alpha', { ...authBody, expectedRevision: revision });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'JOB_REVISION_CONFLICT');
    const ok = await call(authPath, 'k-reissue-alpha', authBody);
    assert.equal(ok.status, 201);
    assert.equal(ok.body.workItem.state, 'READY');
    assert.equal(ok.body.workItem.authorizationSnapshot.actor.principalType, 'shop_key');
    assert.equal(ok.body.workItem.authorizationSnapshot.actor.identityVerified, false);
    assert.equal(ok.body.workItem.authorizationSnapshot.actor.shopId, 'shop_alpha');

    const dup = await call(path, 'k-reissue-alpha', { ...body, requestId: 'http-2', expectedRevision: ok.body.lifecycleRevision });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'WORK_ITEM_ALREADY_REISSUED');
    assert.equal(dup.body.reissuedTo.workItemId, 'WOI-003');
  });
});
