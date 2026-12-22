'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createEstimateOnlyLifecycle,
  createQuickEstimate,
  recordCustomerDecisions,
  reviseQuickEstimate
} = require('../src/services/customer.estimate.center');
const { getJob, patchJob } = require('../src/services/job.lifecycle');
const {
  WORK_ORDER_POLICY,
  createWorkOrder,
  getWorkOrder,
  listWorkOrders,
  updateWorkItemState
} = require('../src/services/work.order');

function resetJobs() {
  global.__jobs = {};
}

async function makeEstimate(workItems = null) {
  const job = await createEstimateOnlyLifecycle({
    customer: { name: 'Work Order Test Customer' },
    vehicle: { year: 2018, make: 'Honda', model: 'Accord', mileage: 90000 },
    requestedService: 'Customer-requested maintenance and inspection'
  });
  const estimate = await createQuickEstimate(job.jobId, {
    basis: 'CUSTOMER_REQUEST',
    laborRate: 100,
    taxRate: 0,
    workItems: workItems || [
      { description: 'Front brake service', partsCost: 300, laborHours: 2, priority: 'WARNING' },
      { description: 'Wheel alignment', partsCost: 0, laborHours: 1, priority: 'ROUTINE' },
      { description: 'Cabin air filter', partsCost: 40, laborHours: 0.2, priority: 'ADVISORY' }
    ]
  });
  return { job, estimate };
}

test.beforeEach(resetJobs);

test('Work Order snapshots AUTHORIZED lines only and does not create diagnostic truth or invoice truth', async () => {
  const { job, estimate } = await makeEstimate();
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED', note: 'Customer approved brakes today' },
    { itemId: 'LI-002', decision: 'DEFERRED', note: 'Schedule later' },
    { itemId: 'LI-003', decision: 'DECLINED', note: 'Customer declined filter' }
  ]);

  const created = await createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId,
    revision: estimate.revision,
    requestId: 'wo-test-1',
    recordedBy: 'service desk'
  });

  assert.equal(created.created, true);
  assert.equal(created.workOrder.truthPolicy, WORK_ORDER_POLICY);
  assert.equal(created.workOrder.status, 'READY');
  assert.equal(created.workOrder.workItems.length, 1);
  assert.equal(created.workOrder.workItems[0].sourceItemId, 'LI-001');
  assert.equal(created.workOrder.workItems[0].authorizationSnapshot.decision, 'AUTHORIZED');
  assert.equal(created.workOrder.workItems[0].truthBasis.physicallyVerified, false);
  assert.equal(created.workOrder.diagnosticTruthSnapshot.status, 'NOT_VERIFIED');
  assert.equal(created.workOrder.authorizationRequest.identityVerified, false);
  assert.equal(created.workOrder.totals.authorizedPlanned, 500);

  const persisted = await getJob(job.jobId);
  assert.equal(persisted.verifiedCase, undefined);
  assert.equal(persisted.invoice, null);
});

test('replaying the same authorized scope is idempotent and does not create a second Work Order', async () => {
  const { job, estimate } = await makeEstimate();
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED' }
  ]);

  const first = await createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId,
    revision: estimate.revision,
    itemIds: ['LI-001'],
    requestId: 'same-mobile-submit'
  });
  const second = await createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId,
    revision: estimate.revision,
    itemIds: ['LI-001'],
    requestId: 'same-mobile-submit'
  });

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.workOrder.workOrderId, first.workOrder.workOrderId);
  const orders = await listWorkOrders(job.jobId);
  assert.equal(orders.length, 1);
});

test('deferred, declined, or merely proposed lines cannot enter a Work Order', async () => {
  const { job, estimate } = await makeEstimate();
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED' },
    { itemId: 'LI-002', decision: 'DEFERRED' },
    { itemId: 'LI-003', decision: 'DECLINED' }
  ]);

  await assert.rejects(
    () => createWorkOrder(job.jobId, {
      estimateId: estimate.estimateId,
      revision: estimate.revision,
      itemIds: ['LI-001', 'LI-002']
    }),
    error => error.code === 'UNAUTHORIZED_WORK_SCOPE'
  );

  const orders = await listWorkOrders(job.jobId);
  assert.equal(orders.length, 0);
});

test('source authorization is locked after Work Order creation and added work requires fresh revision authorization', async () => {
  const { job, estimate } = await makeEstimate();
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED', note: 'Approved at counter' }
  ]);
  const created = await createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId,
    revision: estimate.revision,
    itemIds: ['LI-001'],
    requestId: 'snapshot-test'
  });

  await assert.rejects(
    () => recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
      { itemId: 'LI-002', decision: 'AUTHORIZED', note: 'Try to add alignment after WO creation' }
    ]),
    error => error.code === 'WORK_ORDER_LOCKS_SOURCE_AUTHORIZATION'
  );

  const order = await getWorkOrder(job.jobId, created.workOrder.workOrderId);
  assert.equal(order.workItems[0].authorizationSnapshot.decision, 'AUTHORIZED');
  assert.equal(order.workItems[0].authorizationSnapshot.decisionNote, 'Approved at counter');

  const revision = await reviseQuickEstimate(job.jobId, estimate.estimateId, {
    laborRate: 100,
    taxRate: 0,
    workItems: [
      { description: 'Front brake service', partsCost: 300, laborHours: 2, priority: 'WARNING' },
      { description: 'Wheel alignment', partsCost: 0, laborHours: 1, priority: 'ROUTINE' },
      { description: 'Cabin air filter', partsCost: 40, laborHours: 0.2, priority: 'ADVISORY' },
      { description: 'Added tie rod replacement', partsCost: 120, laborHours: 1, priority: 'WARNING' }
    ]
  });
  assert.equal(revision.revision, 2);
  assert.ok(revision.workItems.every(item => item.decision === 'PROPOSED'));

  await assert.rejects(
    () => createWorkOrder(job.jobId, {
      estimateId: revision.estimateId,
      revision: revision.revision,
      itemIds: ['LI-004']
    }),
    error => error.code === 'UNAUTHORIZED_WORK_SCOPE'
  );

  await recordCustomerDecisions(job.jobId, revision.estimateId, revision.revision, [
    { itemId: 'LI-004', decision: 'AUTHORIZED', note: 'Customer approved added tie rod work' }
  ]);
  const added = await createWorkOrder(job.jobId, {
    estimateId: revision.estimateId,
    revision: revision.revision,
    itemIds: ['LI-004'],
    requestId: 'added-work-auth-1'
  });
  assert.equal(added.created, true);
  assert.equal(added.workOrder.sourceEstimate.revision, 2);
  assert.equal(added.workOrder.workItems[0].sourceItemId, 'LI-004');
  assert.match(added.workOrder.workItems[0].authorizationSnapshot.decisionNote, /approved added tie rod/i);
});

test('superseded estimate revisions cannot create new Work Orders', async () => {
  const { job, estimate } = await makeEstimate();
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED' }
  ]);
  await reviseQuickEstimate(job.jobId, estimate.estimateId, {
    workItems: [
      { description: 'Front brake service revised price', partsCost: 325, laborHours: 2, laborRate: 100 }
    ]
  });

  await assert.rejects(
    () => createWorkOrder(job.jobId, {
      estimateId: estimate.estimateId,
      revision: 1,
      itemIds: ['LI-001']
    }),
    error => error.code === 'SUPERSEDED_ESTIMATE_READ_ONLY'
  );
});

test('ALL_OR_NONE dependency packages cannot be split into unsafe partial work', async () => {
  const { job, estimate } = await makeEstimate([
    { description: 'Left side safety repair', partsCost: 200, laborHours: 1 },
    { description: 'Right side safety repair', partsCost: 200, laborHours: 1 }
  ]);
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED' },
    { itemId: 'LI-002', decision: 'AUTHORIZED' }
  ]);

  const current = await getJob(job.jobId);
  const versions = current.customerEstimateCenter.quickEstimates.map(version => ({
    ...version,
    workItems: version.workItems.map(item => ({
      ...item,
      packageId: 'SAFETY-AXLE-1',
      packagePolicy: 'ALL_OR_NONE'
    }))
  }));
  await patchJob(job.jobId, {
    customerEstimateCenter: {
      ...current.customerEstimateCenter,
      quickEstimates: versions
    }
  });

  await assert.rejects(
    () => createWorkOrder(job.jobId, {
      estimateId: estimate.estimateId,
      revision: estimate.revision,
      itemIds: ['LI-001']
    }),
    error => error.code === 'WORK_PACKAGE_SPLIT_BLOCKED'
  );

  const completePackage = await createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId,
    revision: estimate.revision,
    itemIds: ['LI-001', 'LI-002']
  });
  assert.equal(completePackage.workOrder.workItems.length, 2);
});

test('completion requires execution evidence and only completed authorized work becomes completion-eligible', async () => {
  const { job, estimate } = await makeEstimate();
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED' }
  ]);
  const created = await createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId,
    revision: estimate.revision,
    itemIds: ['LI-001']
  });
  const workOrderId = created.workOrder.workOrderId;
  const workItemId = created.workOrder.workItems[0].workItemId;

  await updateWorkItemState(job.jobId, workOrderId, workItemId, {
    state: 'IN_PROGRESS',
    recordedBy: 'tech label'
  });
  await assert.rejects(
    () => updateWorkItemState(job.jobId, workOrderId, workItemId, { state: 'COMPLETED' }),
    error => error.code === 'COMPLETION_EVIDENCE_REQUIRED'
  );

  const completed = await updateWorkItemState(job.jobId, workOrderId, workItemId, {
    state: 'COMPLETED',
    completionNote: 'Replaced front brake components and completed final mechanical check.',
    recordedBy: 'tech label'
  });
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.totals.completed, 500);
  assert.equal(completed.totals.remaining, 0);
  assert.equal(completed.workItems[0].executionHistory.at(-1).actor.identityVerified, false);

  const persisted = await getJob(job.jobId);
  assert.equal(persisted.invoice, null, 'Work Order completion does not create an invoice in #131');
});

test('FIN-004 request key binds normalized authorized item scope', async () => {
  const { job, estimate } = await makeEstimate();
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED' },
    { itemId: 'LI-002', decision: 'AUTHORIZED' },
    { itemId: 'LI-003', decision: 'AUTHORIZED' }
  ]);
  const input = { estimateId: estimate.estimateId, revision: estimate.revision,
    requestId: 'fin004-scope', itemIds: ['LI-001', 'LI-002'] };
  const first = await createWorkOrder(job.jobId, input);
  assert.equal(first.created, true);
  const retry = await createWorkOrder(job.jobId, { ...input, itemIds: ['LI-002', 'LI-001', 'LI-001'] });
  assert.equal(retry.created, false);
  assert.equal(retry.workOrder.workOrderId, first.workOrder.workOrderId);
  for (const itemIds of [['LI-001'], ['LI-001', 'LI-003'], undefined]) {
    await assert.rejects(() => createWorkOrder(job.jobId, { ...input, itemIds }),
      error => error.code === 'WORK_ORDER_IDEMPOTENCY_KEY_REUSED');
  }
  assert.equal((await listWorkOrders(job.jobId)).length, 1);
});

async function authorizeAll(job, estimate) {
  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision,
    estimate.workItems.map(item => ({ itemId: item.itemId, decision: 'AUTHORIZED' })));
}

async function patchAuthorizedPrices(jobId, changes) {
  // Synthetic persisted legacy quote, not input accepted by the new quote route.
  const job = await getJob(jobId);
  const versions = job.customerEstimateCenter.quickEstimates.map(version => ({
    ...version,
    workItems: version.workItems.map((item, index) => ({ ...item, ...changes[index] }))
  }));
  await patchJob(jobId, { customerEstimateCenter: { ...job.customerEstimateCenter, quickEstimates: versions } });
}

test('Work Order rejects malformed persisted authorized monetary fields instead of defaulting or rounding them', async () => {
  for (const field of ['partsCost', 'laborRate', 'laborCost', 'shopSupplies', 'tax', 'estimatedTotal']) {
    for (const value of [undefined, null, '', false, '0', -1, 0.001, 1e100]) {
      resetJobs();
      const { job, estimate } = await makeEstimate();
      await authorizeAll(job, estimate);
      await patchAuthorizedPrices(job.jobId, [{ [field]: value }]);
      const before = await getJob(job.jobId);
      await assert.rejects(createWorkOrder(job.jobId, {
        estimateId: estimate.estimateId, revision: estimate.revision, itemIds: ['LI-001']
      }), error => error.code === 'INVALID_WORK_ORDER_MONEY' && error.statusCode === 409,
      field + ': ' + String(value));
      assert.deepEqual(await getJob(job.jobId), before);
    }
  }
});

test('Work Order cannot snapshot an inconsistent explicit authorized total', async () => {
  const { job, estimate } = await makeEstimate();
  await authorizeAll(job, estimate);
  await patchAuthorizedPrices(job.jobId, [{ estimatedTotal: 0 }]);
  const before = await getJob(job.jobId);
  await assert.rejects(createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId, revision: estimate.revision, itemIds: ['LI-001']
  }), error => error.code === 'AUTHORIZED_PRICE_SNAPSHOT_INVALID' && error.statusCode === 409);
  assert.deepEqual(await getJob(job.jobId), before);
});

test('Work Order rejects malformed stored labor hours or tax rate rather than silently changing authorization', async () => {
  for (const [field, value] of [['laborHours', null], ['laborHours', -1], ['laborHours', '2'],
    ['taxRate', null], ['taxRate', '0'], ['taxRate', 101]]) {
    resetJobs();
    const { job, estimate } = await makeEstimate();
    await authorizeAll(job, estimate);
    await patchAuthorizedPrices(job.jobId, [{ [field]: value }]);
    const before = await getJob(job.jobId);
    await assert.rejects(createWorkOrder(job.jobId, {
      estimateId: estimate.estimateId, revision: estimate.revision, itemIds: ['LI-001']
    }), error => error.code === 'AUTHORIZED_PRICE_SNAPSHOT_INVALID' && error.statusCode === 409);
    assert.deepEqual(await getJob(job.jobId), before);
  }
});

test('Work Order execution totals preserve decimal cents, explicit zero and individual authorized prices', async () => {
  const { job, estimate } = await makeEstimate([
    { description: 'A', partsCost: 0.1, laborHours: 1, laborRate: 0.2, taxRate: 6, shopSupplies: 0.03 },
    { description: 'B', partsCost: 0.1, laborHours: 1, laborRate: 0.2, taxRate: 6, shopSupplies: 0.03 },
    { description: 'Zero', partsCost: 0, laborHours: 0, laborRate: 0, taxRate: 0, shopSupplies: 0 }
  ]);
  await authorizeAll(job, estimate);
  const input = { estimateId: estimate.estimateId, revision: estimate.revision };
  const { workOrder: order } = await createWorkOrder(job.jobId, input);
  for (const [i, item] of order.workItems.entries()) {
    for (const field of Object.keys(item.pricingSnapshot)) {
      assert.equal(item.pricingSnapshot[field], estimate.workItems[i][field], field);
    }
  }
  const expected = { authorizedPlanned: 0.7, completed: 0, cancelled: 0, remaining: 0.7 };
  assert.deepEqual(order.totals, expected);
  await updateWorkItemState(job.jobId, order.workOrderId, 'WOI-001', { state: 'IN_PROGRESS' });
  const completed = await updateWorkItemState(job.jobId, order.workOrderId, 'WOI-001', { state: 'COMPLETED', completionNote: 'Finished A' });
  assert.deepEqual(completed.totals, { authorizedPlanned: 0.7, completed: 0.35, cancelled: 0, remaining: 0.35 });
  const cancelled = await updateWorkItemState(job.jobId, order.workOrderId, 'WOI-002', { state: 'CANCELLED' });
  assert.deepEqual(cancelled.totals, { authorizedPlanned: 0.7, completed: 0.35, cancelled: 0.35, remaining: 0 });
  assert.deepEqual((await createWorkOrder(job.jobId, input)).workOrder, cancelled);
});

test('Work Order rollup refuses unsafe or unrepresentable cent sums', async () => {
  const { summarizeExecutionTotals } = require('../src/services/work.order');
  const line = amount => ({ pricingSnapshot: { estimatedTotal: amount }, state: 'READY' });
  for (const amounts of [[45035996273705, 45035996273705], [80000000000000, 0.01]]) {
    assert.throws(() => summarizeExecutionTotals(amounts.map(line)),
      error => error.code === 'INVALID_WORK_ORDER_MONEY' && error.statusCode === 409);
  }
  const { job, estimate } = await makeEstimate();
  await authorizeAll(job, estimate);
  const price = amount => ({ partsCost: amount, laborRate: 0, laborHours: 0, laborCost: 0,
    shopSupplies: 0, taxRate: 0, tax: 0, estimatedTotal: amount });
  await patchAuthorizedPrices(job.jobId, [price(80000000000000), price(0.01)]);
  const before = await getJob(job.jobId);
  await assert.rejects(createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId, revision: estimate.revision, itemIds: ['LI-001','LI-002']
  }), error => error.code === 'INVALID_WORK_ORDER_MONEY' && error.statusCode === 409);
  assert.deepEqual(await getJob(job.jobId), before);
});

test('Work Order and summary do not add a cent to a large representable authorized amount', async () => {
  const { workOrderSummary } = require('../src/services/work.order');
  const { job, estimate } = await makeEstimate();
  await authorizeAll(job, estimate);
  const amount = 45035996273700.02;
  await patchAuthorizedPrices(job.jobId, [{ partsCost: amount, laborHours: 0, laborRate: 0,
    laborCost: 0, shopSupplies: 0, taxRate: 0, tax: 0, estimatedTotal: amount }]);
  const { workOrder } = await createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId, revision: estimate.revision, itemIds: ['LI-001']
  });
  assert.equal(workOrder.workItems[0].pricingSnapshot.partsCost, amount);
  assert.equal(workOrder.workItems[0].pricingSnapshot.estimatedTotal, amount);
  assert.equal(workOrder.totals.authorizedPlanned, amount);
  assert.equal(workOrderSummary(await getJob(job.jobId))[0].authorizedPlanned, amount);
});

test('B2: concurrent overlapping new scopes reserve an authorized identity only once', async () => {
  const { job, estimate } = await makeEstimate();
  await recordCustomerDecisions(job.jobId, estimate.estimateId, 1, [
    { itemId: 'LI-001', decision: 'AUTHORIZED' },
    { itemId: 'LI-002', decision: 'AUTHORIZED' }
  ]);
  const before = await getJob(job.jobId);
  const outcomes = await Promise.allSettled([
    createWorkOrder(job.jobId, { estimateId: estimate.estimateId, revision: 1, itemIds: ['LI-001'], requestId: 'concurrent-a' }),
    createWorkOrder(job.jobId, { estimateId: estimate.estimateId, revision: 1, itemIds: ['LI-001', 'LI-002'], requestId: 'concurrent-b' })
  ]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(result => result.status === 'rejected').reason.code, 'WORK_ORDER_SCOPE_OVERLAP');
  const after = await getJob(job.jobId);
  assert.equal(after.workOrderCenter.workOrders.length, 1);
  assert.equal(after.revision, before.revision + 1);
});

test('B2: stable line identity survives estimate revision and cancellation; new line remains available', async () => {
  const { job, estimate } = await makeEstimate();
  await recordCustomerDecisions(job.jobId, estimate.estimateId, 1, [{ itemId: 'LI-001', decision: 'AUTHORIZED' }]);
  const first = await createWorkOrder(job.jobId, { estimateId: estimate.estimateId, revision: 1, itemIds: ['LI-001'] });
  await updateWorkItemState(job.jobId, first.workOrder.workOrderId, 'WOI-001', {
    state: 'CANCELLED', note: 'Not performed'
  });
  const revised = await reviseQuickEstimate(job.jobId, estimate.estimateId, {
    baseRevision: 1, workItems: [
      { itemId: 'LI-001', description: 'Front brake service revised', partsCost: 320, laborHours: 2 },
      { itemId: 'LI-002', description: 'Wheel alignment', laborHours: 1 }
    ]
  });
  await recordCustomerDecisions(job.jobId, revised.estimateId, 2, [
    { itemId: 'LI-001', decision: 'AUTHORIZED' },
    { itemId: 'LI-002', decision: 'AUTHORIZED' }
  ]);
  const before = await getJob(job.jobId);
  await assert.rejects(createWorkOrder(job.jobId, {
    estimateId: revised.estimateId, revision: 2, itemIds: ['LI-001']
  }), error => error.code === 'WORK_ORDER_SCOPE_OVERLAP');
  assert.deepEqual(await getJob(job.jobId), before);
  const newOrder = await createWorkOrder(job.jobId, {
    estimateId: revised.estimateId, revision: 2, itemIds: ['LI-002']
  });
  assert.equal(newOrder.created, true);
});
