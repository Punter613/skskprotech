'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { getJob, patchJob } = require('../src/services/job.lifecycle');
const {
  createEstimateOnlyLifecycle,
  createQuickEstimate,
  recordCustomerDecisions
} = require('../src/services/customer.estimate.center');
const {
  createWorkOrder,
  updateWorkItemState
} = require('../src/services/work.order');
const {
  FINAL_INVOICE_POLICY,
  createFinalInvoice,
  getFinalInvoice
} = require('../src/services/final.work.invoice');

function resetJobs() {
  global.__jobs = {};
}

async function seedCommercialLifecycle(idSuffix = 'BASE', vin = '1HGCV1F30JA000001') {
  const job = await createEstimateOnlyLifecycle({
    customer: { name: `Invoice Test ${idSuffix}` },
    // Release steps need a valid VIN on the job (owner ruling, Dec 23 2026).
    vin,
    vehicle: { year: 2018, make: 'Honda', model: 'Accord', mileage: 90000 },
    requestedService: 'Customer requested brake and alignment service'
  });

  const estimate = await createQuickEstimate(job.jobId, {
    basis: 'CUSTOMER_REQUEST',
    laborRate: 100,
    taxRate: 0,
    workItems: [
      { description: 'Front brake service', partsCost: 300, laborHours: 2, priority: 'WARNING' },
      { description: 'Wheel alignment', partsCost: 0, laborHours: 1, priority: 'ROUTINE' },
      { description: 'Cabin air filter', partsCost: 40, laborHours: 0.2, priority: 'ADVISORY' }
    ]
  });

  await recordCustomerDecisions(job.jobId, estimate.estimateId, estimate.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED', note: 'Approved brakes' },
    { itemId: 'LI-002', decision: 'AUTHORIZED', note: 'Approved alignment' },
    { itemId: 'LI-003', decision: 'DEFERRED', note: 'Do later' }
  ]);

  const orderResult = await createWorkOrder(job.jobId, {
    estimateId: estimate.estimateId,
    revision: estimate.revision,
    itemIds: ['LI-001', 'LI-002'],
    requestId: `invoice-test-${idSuffix}`,
    recordedBy: 'service desk'
  });

  return { jobId: job.jobId, estimate, workOrder: orderResult.workOrder };
}

async function startAndComplete(jobId, workOrderId, workItemId, note) {
  await updateWorkItemState(jobId, workOrderId, workItemId, {
    state: 'IN_PROGRESS',
    recordedBy: 'technician label'
  });
  return updateWorkItemState(jobId, workOrderId, workItemId, {
    state: 'COMPLETED',
    completionNote: note,
    recordedBy: 'technician label'
  });
}

test('final invoice fails closed while authorized Work Order scope remains open', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('OPEN');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Front brake service completed and checked.');

  await assert.rejects(
    createFinalInvoice(jobId, { requestId: 'final-open' }),
    error => error?.code === 'WORK_REMAINS_OPEN'
  );

  const persisted = await getJob(jobId);
  assert.equal(persisted.invoice, null);
  assert.notEqual(persisted.status, 'INVOICED');
});

test('owner ruling Dec 23 2026: no VIN, no final invoice; estimate, authorization and repair stay open', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('NO-VIN', '');
  assert.equal(workOrder.workItems.length, 2, 'authorization and Work Order are open without a VIN');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Front brake service completed and checked.');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-002', 'Alignment completed and checked.');
  const before = await getJob(jobId);
  await assert.rejects(createFinalInvoice(jobId, { requestId: 'final-no-vin' }), error => error?.code === 'VIN_REQUIRED_FOR_RELEASE');
  assert.deepEqual(await getJob(jobId), before, 'a refused release writes nothing');
});

test('final invoice bills only completed authorized lines and preserves deferred/cancelled truth', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('COMPLETED');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Front brake service completed and final mechanical check performed.');
  await updateWorkItemState(jobId, workOrder.workOrderId, 'WOI-002', {
    state: 'CANCELLED',
    note: 'Alignment not performed today.',
    recordedBy: 'service desk'
  });

  const result = await createFinalInvoice(jobId, {
    requestId: 'final-completed-1',
    recordedBy: 'service desk',
    note: 'Customer pickup invoice'
  });

  assert.equal(result.created, true);
  assert.equal(result.invoice.type, 'FINAL_INVOICE');
  assert.equal(result.invoice.status, 'FINAL');
  assert.equal(result.invoice.policy, FINAL_INVOICE_POLICY);
  assert.equal(result.invoice.lineItems.length, 1);
  assert.equal(result.invoice.lineItems[0].sourceEstimateItemId, 'LI-001');
  assert.equal(result.invoice.lineItems[0].sourceWorkItemId, 'WOI-001');
  assert.equal(result.invoice.lineItems[0].pricingSnapshot.total, 500);
  assert.equal(result.invoice.totals.total, 500);
  assert.equal(result.invoice.totals.parts, 300);
  assert.equal(result.invoice.totals.labor, 200);
  assert.equal(result.invoice.lineItems.some(line => line.sourceEstimateItemId === 'LI-002'), false);
  assert.equal(result.invoice.lineItems.some(line => line.sourceEstimateItemId === 'LI-003'), false);
  assert.equal(result.invoice.lineItems[0].diagnosticTruth.physicallyVerified, false);
  assert.equal(result.invoice.lineItems[0].completion.actor.identityVerified, false);
  assert.ok(result.invoice.invoiceFingerprint);

  const persisted = await getJob(jobId);
  assert.equal(persisted.status, 'INVOICED');
  assert.equal(persisted.verifiedCase, undefined);
  assert.equal(persisted.invoice.invoiceFingerprint, result.invoice.invoiceFingerprint);
  const persistedOrder = persisted.workOrderCenter.workOrders[0];
  assert.equal(persistedOrder.workItems[0].billing.invoiceNumber, 'INV-' + jobId);
  assert.equal(persistedOrder.workItems[1].billing, undefined);

  const retry = await createFinalInvoice(jobId, { requestId: 'different-retry-id' });
  assert.equal(retry.created, false);
  assert.equal(retry.invoice.invoiceFingerprint, result.invoice.invoiceFingerprint);
  assert.equal((await getFinalInvoice(jobId)).invoiceFingerprint, result.invoice.invoiceFingerprint);
});

test('completed line without persisted authorization timestamp cannot become invoice truth', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('AUTH-GUARD');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Brake service completed.');
  await updateWorkItemState(jobId, workOrder.workOrderId, 'WOI-002', {
    state: 'CANCELLED',
    note: 'Alignment cancelled.',
    recordedBy: 'service desk'
  });

  const job = await getJob(jobId);
  const corruptedOrders = JSON.parse(JSON.stringify(job.workOrderCenter.workOrders));
  corruptedOrders[0].workItems[0].authorizationSnapshot.decisionAt = null;
  // Recompute is intentionally not available here. This also demonstrates that
  // the Work Order scope fingerprint prevents authorization-history tampering.
  await patchJob(jobId, {
    workOrderCenter: { ...(job.workOrderCenter || {}), workOrders: corruptedOrders }
  });

  await assert.rejects(
    createFinalInvoice(jobId),
    error => ['WORK_ORDER_SCOPE_INTEGRITY_FAILED', 'COMPLETED_LINE_NOT_AUTHORIZED'].includes(error?.code)
  );
  assert.equal((await getJob(jobId)).invoice, null);
});

test('all-cancelled Work Orders do not produce a zero-dollar final invoice', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('CANCELLED');
  await updateWorkItemState(jobId, workOrder.workOrderId, 'WOI-001', {
    state: 'CANCELLED',
    note: 'Brake work cancelled.',
    recordedBy: 'service desk'
  });
  await updateWorkItemState(jobId, workOrder.workOrderId, 'WOI-002', {
    state: 'CANCELLED',
    note: 'Alignment cancelled.',
    recordedBy: 'service desk'
  });

  await assert.rejects(
    createFinalInvoice(jobId),
    error => error?.code === 'COMPLETED_AUTHORIZED_WORK_REQUIRED'
  );
});

test('final invoice cannot manufacture or upgrade diagnostic truth', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('NO-BACKFLOW');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Front brake service completed.');
  await updateWorkItemState(jobId, workOrder.workOrderId, 'WOI-002', {
    state: 'CANCELLED',
    note: 'Alignment cancelled.',
    recordedBy: 'service desk'
  });

  const before = await getJob(jobId);
  assert.equal(before.verification, null);
  assert.equal(before.verifiedCase, undefined);

  const result = await createFinalInvoice(jobId, { requestId: 'no-diagnostic-backflow' });
  assert.equal(result.invoice.diagnosticTruthBoundary.policy, 'AUTHORIZATION_AND_COMPLETION_DO_NOT_CREATE_DIAGNOSTIC_PROOF');

  const after = await getJob(jobId);
  assert.equal(after.verification, null);
  assert.equal(after.verifiedCase, undefined);
  assert.equal(after.invoice.lineItems[0].diagnosticTruth.physicallyVerified, false);
  assert.equal(after.invoice.lineItems[0].diagnosticTruth.scopeMatchEstablished, false);
});

test('request-body diagnostic claims cannot turn completed commercial work into proof', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('CLAIM-INJECTION');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Front brake service completed.');
  await updateWorkItemState(jobId, workOrder.workOrderId, 'WOI-002', {
    state: 'CANCELLED',
    note: 'Alignment cancelled.',
    recordedBy: 'service desk'
  });

  const result = await createFinalInvoice(jobId, {
    requestId: 'claim-injection',
    diagnosisVerified: true,
    verifiedCase: { stage: 'VERIFIED', fingerprint: 'request-body-injection' },
    physicallyVerified: true
  });

  assert.equal(result.invoice.lineItems[0].diagnosticTruth.physicallyVerified, false);
  const persisted = await getJob(jobId);
  assert.equal(persisted.verification, null);
  assert.equal(persisted.verifiedCase, undefined);
});

test('final invoice rejects a tampered invoice number on read and replay', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('NUMBER-INTEGRITY');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Brake service completed.');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-002', 'Alignment completed.');
  const { invoice } = await createFinalInvoice(jobId);
  assert.equal(invoice.invoiceNumber, invoice.documentNumber);
  await patchJob(jobId, { invoice: { ...invoice, invoiceNumber: 'INV-TAMPERED' } });
  for (const operation of [getFinalInvoice, createFinalInvoice]) {
    await assert.rejects(operation(jobId), error => error?.code === 'FINAL_INVOICE_INTEGRITY_FAILED');
  }
});

test('new final invoices have distinct lifecycle-derived identifiers and stable replay', async () => {
  resetJobs();
  const invoices = [];
  for (const suffix of ['NUMBER-A', 'NUMBER-B']) {
    const { jobId, workOrder } = await seedCommercialLifecycle(suffix);
    await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Brake service completed.');
    await startAndComplete(jobId, workOrder.workOrderId, 'WOI-002', 'Alignment completed.');
    const { invoice } = await createFinalInvoice(jobId);
    invoices.push(invoice);
    assert.equal(invoice.invoiceNumber, invoice.documentNumber);
    assert.equal((await getFinalInvoice(jobId)).invoiceNumber, invoice.invoiceNumber);
    assert.equal((await createFinalInvoice(jobId)).invoice.invoiceNumber, invoice.invoiceNumber);
    const persisted = await getJob(jobId);
    assert.equal(persisted.workOrderCenter.workOrders[0].workItems[0].billing.invoiceNumber, invoice.invoiceNumber);
  }
  assert.notEqual(invoices[0].invoiceNumber, invoices[1].invoiceNumber);
  for (const invoice of invoices) assert.equal(invoice.invoiceNumber, 'INV-' + invoice.jobId);
});

test('legacy final invoice identifiers and billing markers survive retrieval and replay', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('LEGACY-NUMBER');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Brake service completed.');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-002', 'Alignment completed.');
  const { invoice } = await createFinalInvoice(jobId);
  const legacy = { ...invoice, schemaVersion: 1, invoiceNumber: 'INV-001', documentNumber: 'INV-001' };
  const { invoiceFingerprintPayload } = require('../src/services/final.work.invoice');
  const stable = value => Array.isArray(value) ? value.map(stable) :
    value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
  legacy.invoiceFingerprint = require('node:crypto').createHash('sha256')
    .update(JSON.stringify(stable(invoiceFingerprintPayload(legacy)))).digest('hex');
  const job = await getJob(jobId);
  const marker = billing => ({ ...billing, invoiceNumber: legacy.invoiceNumber, invoiceFingerprint: legacy.invoiceFingerprint });
  const orders = job.workOrderCenter.workOrders.map(order => ({
    ...order, billing: marker(order.billing),
    workItems: order.workItems.map(item => ({ ...item, billing: marker(item.billing) }))
  }));
  await patchJob(jobId, { invoice: legacy, workOrderCenter: { ...job.workOrderCenter, workOrders: orders } });
  assert.deepEqual(await getFinalInvoice(jobId), legacy);
  const summary = require('../src/services/customer.estimate.center').estimateCenterSummary(await getJob(jobId));
  assert.equal(summary.invoice.documentNumber, 'INV-001');
  assert.equal(summary.invoice.total, legacy.total);
  assert.equal(summary.invoiceIntegrityError, undefined);
  assert.deepEqual(await createFinalInvoice(jobId), { created: false, invoice: legacy });
  assert.deepEqual((await getJob(jobId)).workOrderCenter.workOrders, orders);
});

function invoiceSnapshotFixture(pricingOverride = {}) {
  return {
    order: { workOrderId: 'WO-001' },
    item: {
      workItemId: 'WOI-001',
      pricingSnapshot: {
        partsCost: 0.1, laborCost: 0.2, laborRate: 0.2, laborHours: 1,
        shopSupplies: 0.03, taxRate: 6, tax: 0.02, estimatedTotal: 0.35,
        ...pricingOverride
      },
      authorizationSnapshot: { decision: 'AUTHORIZED', decisionAt: '2026-12-19' },
      completedAt: '2026-12-19', completionNote: 'Completed'
    }
  };
}

test('final invoice never reconstructs an explicitly zero or absent authorized price', () => {
  const { buildFinalInvoice } = require('../src/services/final.work.invoice');
  for (const estimatedTotal of [0, undefined, null, '', false]) {
    assert.throws(
      () => buildFinalInvoice({ jobId: 'SYNTHETIC' }, [invoiceSnapshotFixture({ estimatedTotal })]),
      error => error.statusCode === 409 && ['AUTHORIZED_PRICE_SNAPSHOT_INVALID', 'INVALID_INVOICE_MONEY'].includes(error.code)
    );
  }
  const zero = buildFinalInvoice({ jobId: 'SYNTHETIC' }, [invoiceSnapshotFixture({
    partsCost: 0, laborCost: 0, laborRate: 0, shopSupplies: 0, tax: 0, estimatedTotal: 0
  })]);
  assert.equal(zero.total, 0);
});

test('final invoice rejects malformed or sub-cent persisted money rather than repricing it', () => {
  const { buildFinalInvoice } = require('../src/services/final.work.invoice');
  for (const field of ['partsCost', 'laborCost', 'laborRate', 'shopSupplies', 'tax', 'estimatedTotal']) {
    for (const value of [undefined, null, '', false, '0', {}, [], -1, 0.001, 1e100]) {
      assert.throws(
        () => buildFinalInvoice({ jobId: 'SYNTHETIC' }, [invoiceSnapshotFixture({ [field]: value })]),
        error => error.statusCode === 409 && error.code === 'INVALID_INVOICE_MONEY',
        field + ': ' + String(value)
      );
    }
  }
});

test('final invoice sums completed snapshot cents exactly and refuses unsafe or lossy totals', () => {
  const { buildFinalInvoice, totalsForLines } = require('../src/services/final.work.invoice');
  const result = buildFinalInvoice({ jobId: 'SYNTHETIC' }, Array.from({ length: 3 }, () => invoiceSnapshotFixture()));
  assert.deepEqual(result.totals, { parts: 0.3, labor: 0.6, shopSupplies: 0.09, tax: 0.06, total: 1.05, subtotal: 0.99 });
  const line = amount => ({ pricingSnapshot: { partsCost: amount, laborCost: 0, shopSupplies: 0, tax: 0, total: amount } });
  for (const amounts of [[45035996273705, 45035996273705], [80000000000000, 0.01]]) {
    // The second sum is inside the safe integer-cent range but cannot
    // be represented as a decimal dollar Number without losing a cent.
    assert.throws(() => totalsForLines(amounts.map(line)), error => error.statusCode === 409 && error.code === 'INVALID_INVOICE_MONEY');
  }
});

test('final invoice preserves authorized decimal and tax snapshots through completion and replay', async () => {
  resetJobs();
  const job = await createEstimateOnlyLifecycle({
    customer: { name: 'Decimal invoice fixture' },
    vin: '1HGCV1F30JA000002',
    vehicle: { year: 2018, make: 'Honda', model: 'Accord' },
    requestedService: 'Synthetic work'
  });
  const quote = await createQuickEstimate(job.jobId, {
    laborRate: 0.2, taxRate: 6, workItems: [
      { description: 'First', partsCost: 0.1, laborHours: 1, shopSupplies: 0.03 },
      { description: 'Second', partsCost: 0.1, laborHours: 1, shopSupplies: 0.03 }
    ]
  });
  await recordCustomerDecisions(job.jobId, quote.estimateId, quote.revision,
    ['LI-001', 'LI-002'].map(itemId => ({ itemId, decision: 'AUTHORIZED' })));
  const { workOrder } = await createWorkOrder(job.jobId, {
    estimateId: quote.estimateId, revision: quote.revision, itemIds: ['LI-001', 'LI-002']
  });
  for (const item of workOrder.workItems) await startAndComplete(job.jobId, workOrder.workOrderId, item.workItemId, 'Synthetic completion');
  const { invoice } = await createFinalInvoice(job.jobId);
  assert.deepEqual(invoice.totals, { parts: 0.2, labor: 0.4, shopSupplies: 0.06, tax: 0.04, total: 0.7, subtotal: 0.66 });
  assert.deepEqual((await createFinalInvoice(job.jobId)).invoice, invoice);
  assert.deepEqual(await getFinalInvoice(job.jobId), invoice);
});

test('inconsistent but fingerprinted authorized price cannot persist an invoice or billing marks', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('INVALID-PRICE');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Brake service completed.');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-002', 'Alignment completed.');
  const job = await getJob(jobId);
  const orders = JSON.parse(JSON.stringify(job.workOrderCenter.workOrders));
  const order = orders[0];
  order.workItems[0].pricingSnapshot.estimatedTotal = 0;
  // Synthetic legacy snapshot: its fingerprint is internally consistent,
  // but its authorized total does not equal the recorded components.
  const scopeFields = ['workItemId', 'sourceItemId', 'description', 'priority', 'notes', 'packageId',
    'packagePolicy', 'pricingSnapshot', 'authorizationSnapshot', 'truthBasis'];
  const payload = {
    schemaVersion: order.schemaVersion, lifecycleNumber: order.lifecycleNumber,
    sourceEstimate: order.sourceEstimate, truthPolicy: order.truthPolicy,
    diagnosticTruthSnapshot: order.diagnosticTruthSnapshot,
    workItems: order.workItems.map(item => Object.fromEntries(scopeFields.map(key => [key, item[key]])))
  };
  const stable = value => Array.isArray(value) ? value.map(stable) :
    value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
  order.scopeFingerprint = require('node:crypto').createHash('sha256')
    .update(JSON.stringify(stable(payload))).digest('hex');
  require('../src/services/work.order').assertScopeIntegrity(order);
  await patchJob(jobId, { workOrderCenter: { ...job.workOrderCenter, workOrders: orders } });
  const before = await getJob(jobId);
  await assert.rejects(createFinalInvoice(jobId), error => error.code === 'AUTHORIZED_PRICE_SNAPSHOT_INVALID' && error.statusCode === 409);
  assert.deepEqual(await getJob(jobId), before);
  assert.equal(before.invoice, null);
  assert.equal(before.workOrderCenter.workOrders[0].workItems[0].billing, undefined);
});

test('B2: two distinct estimate documents may use the same local line ID and bill distinct authorized work', async () => {
  resetJobs();
  const { jobId, estimate, workOrder } = await seedCommercialLifecycle('DISTINCT');
  const other = await createQuickEstimate(jobId, {
    basis: 'CUSTOMER_REQUEST', laborRate: 100, taxRate: 0,
    workItems: [{ description: 'Separate stationary inspection', laborHours: 0.25 }]
  });
  assert.notEqual(other.estimateId, estimate.estimateId);
  await recordCustomerDecisions(jobId, other.estimateId, other.revision, [
    { itemId: 'LI-001', decision: 'AUTHORIZED' }
  ]);
  const second = await createWorkOrder(jobId, { estimateId: other.estimateId, revision: other.revision, itemIds: ['LI-001'] });
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Brake service completed');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-002', 'Alignment completed');
  await startAndComplete(jobId, second.workOrder.workOrderId, 'WOI-001', 'Stationary inspection completed');
  const invoice = await createFinalInvoice(jobId);
  assert.equal(invoice.invoice.lineItems.length, 3);
  assert.equal(invoice.invoice.total, 625);
});


test('B1: new-format invoice number must match the containing lifecycle even with a valid fingerprint', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('NUMBER-OWNER');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Brake service completed.');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-002', 'Alignment completed.');
  const { invoice } = await createFinalInvoice(jobId);
  const wrong = { ...invoice, invoiceNumber: 'INV-SKSK-20000101-ABCDEF', documentNumber: 'INV-SKSK-20000101-ABCDEF' };
  const { invoiceFingerprintPayload } = require('../src/services/final.work.invoice');
  const stable = value => Array.isArray(value) ? value.map(stable) :
    value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
  wrong.invoiceFingerprint = require('node:crypto').createHash('sha256')
    .update(JSON.stringify(stable(invoiceFingerprintPayload(wrong)))).digest('hex');
  await patchJob(jobId, { invoice: wrong });
  const before = await getJob(jobId);
  for (const operation of [getFinalInvoice, createFinalInvoice]) {
    await assert.rejects(operation(jobId), error => error?.code === 'FINAL_INVOICE_INTEGRITY_FAILED');
  }
  assert.deepEqual(await getJob(jobId), before);
});


test('B1 replay: new invoice fingerprint protects stored request metadata and rejects changed request truth', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('REQUEST-INTEGRITY');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Brake completed.');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-002', 'Alignment completed.');
  const payload = { requestId: 'persisted-key', note: 'Original note', recordedBy: 'Desk' };
  const { invoice } = await createFinalInvoice(jobId, payload);
  const changed = { ...invoice, request: { ...invoice.request, note: 'Changed after finalization' } };
  await patchJob(jobId, { invoice: changed });
  const before = await getJob(jobId);
  await assert.rejects(getFinalInvoice(jobId), error => error.code === 'FINAL_INVOICE_INTEGRITY_FAILED');
  await assert.rejects(createFinalInvoice(jobId, payload), error => error.code === 'FINAL_INVOICE_INTEGRITY_FAILED');
  assert.deepEqual(await getJob(jobId), before);
  assert.equal(invoice.schemaVersion, 2);
});

test('B1 replay: established schema-one fingerprint and request metadata remain readable without rewrite', async () => {
  resetJobs();
  const { jobId, workOrder } = await seedCommercialLifecycle('REQUEST-LEGACY');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-001', 'Brake completed.');
  await startAndComplete(jobId, workOrder.workOrderId, 'WOI-002', 'Alignment completed.');
  const payload = { requestId: 'legacy-key', note: 'Original legacy note', recordedBy: 'Desk' };
  const { invoice } = await createFinalInvoice(jobId, payload);
  const legacy = { ...invoice, schemaVersion: 1, invoiceNumber: 'INV-001', documentNumber: 'INV-001' };
  // Independent historical schema-one fingerprint contract: request metadata was excluded.
  const keys = ['schemaVersion','type','lifecycleNumber','documentNumber','policy','customer','vehicle',
    'sourceWorkOrders','lineItems','totals','diagnosticTruthBoundary','finalizedAt'];
  const stable = value => Array.isArray(value) ? value.map(stable) :
    value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
  legacy.invoiceFingerprint = require('node:crypto').createHash('sha256')
    .update(JSON.stringify(stable(Object.fromEntries(keys.map(key => [key, legacy[key]]))))).digest('hex');
  const job = await getJob(jobId);
  const marker = billing => ({ ...billing, invoiceNumber: legacy.invoiceNumber, invoiceFingerprint: legacy.invoiceFingerprint });
  const orders = job.workOrderCenter.workOrders.map(order => ({
    ...order, billing: marker(order.billing),
    workItems: order.workItems.map(item => ({ ...item, billing: marker(item.billing) }))
  }));
  await patchJob(jobId, { invoice: legacy, workOrderCenter: { ...job.workOrderCenter, workOrders: orders } });
  const before = await getJob(jobId);
  assert.deepEqual(await getFinalInvoice(jobId), legacy);
  assert.deepEqual(await createFinalInvoice(jobId, payload), { created: false, invoice: legacy });
  assert.deepEqual(await createFinalInvoice(jobId, {}), { created: false, invoice: legacy });
  await assert.rejects(createFinalInvoice(jobId, { ...payload, note: 'Changed' }),
    error => error.code === 'FINAL_INVOICE_IDEMPOTENCY_KEY_REUSED');
  assert.deepEqual(await getJob(jobId), before);
});
