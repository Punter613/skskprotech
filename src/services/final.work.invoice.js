'use strict';

const crypto = require('crypto');
const { createExactCentCodec } = require('./authorized.money');
const { getJob, patchJob, assertPatchStatusTransition } = require('./job.lifecycle');
const { isSafetyOnlyHoldResult } = require('../core/evidence/diagnostic.candidate');
const {
  workOrders,
  assertScopeIntegrity,
  authorizedSourceIdentity,
  withWorkOrderMutationLock
} = require('./work.order');

const FINAL_INVOICE_SCHEMA_VERSION = 2;
const FINAL_INVOICE_TYPE = 'FINAL_INVOICE';
const FINAL_INVOICE_POLICY = 'BILL_COMPLETED_AUTHORIZED_WORK_ONLY';
const TERMINAL_WORK_ITEM_STATES = new Set(['COMPLETED', 'CANCELLED']);

function clean(value, max = 1000) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function invalidMoney() {
  return fail('Invoice source contains an invalid or unrepresentable monetary value.', 'INVALID_INVOICE_MONEY');
}

const { toCents: invoiceCents, fromCents: fromInvoiceCents } = createExactCentCodec(invalidMoney);

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.keys(value).sort().reduce((out, key) => {
    if (value[key] !== undefined) out[key] = stable(value[key]);
    return out;
  }, {});
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function fail(message, code = 'FINAL_INVOICE_CONFLICT', statusCode = 409) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

// Keep the existing whitespace normalization contract, but never silently
// coerce or truncate a key or its request metadata into a different request.
function normalizeFinalInvoiceRequest(input = {}) {
  const invalid = () => fail('Invalid Final Invoice request metadata or key aliases.', 'INVALID_FINAL_INVOICE_REQUEST', 400);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const text = (value, max) => {
    if (value === undefined) return '';
    if (typeof value !== 'string') throw invalid();
    const normalized = value.replace(/\s+/g, ' ').trim();
    if (normalized.length > max) throw invalid();
    return normalized;
  };
  const requestId = text(input.requestId, 160);
  const alias = text(input.idempotencyKey, 160);
  if (requestId && alias && requestId !== alias) throw invalid();
  return {
    requestId: requestId || alias,
    recordedBy: text(input.recordedBy, 120),
    identityVerified: false,
    note: text(input.note, 800)
  };
}

function assertRequestCompatible(invoice, input) {
  const request = normalizeFinalInvoiceRequest(input);
  // Only the first successful request owns a key. With no key or a fresh
  // key, POST retains its existing single-invoice retrieval behavior.
  if (request.requestId && request.requestId === invoice.request?.requestId &&
      (request.recordedBy !== invoice.request.recordedBy || request.note !== invoice.request.note)) {
    throw fail('The Final Invoice request key was already used with different request metadata.', 'FINAL_INVOICE_IDEMPOTENCY_KEY_REUSED');
  }
}

function invoiceFingerprintPayload(invoice = {}) {
  return {
    schemaVersion: invoice.schemaVersion,
    type: invoice.type,
    lifecycleNumber: invoice.lifecycleNumber,
    documentNumber: invoice.documentNumber,
    policy: invoice.policy,
    customer: invoice.customer,
    vehicle: invoice.vehicle,
    sourceWorkOrders: invoice.sourceWorkOrders,
    lineItems: invoice.lineItems,
    totals: invoice.totals,
    diagnosticTruthBoundary: invoice.diagnosticTruthBoundary,
    finalizedAt: invoice.finalizedAt,
    // Version one documents retain their exact historical fingerprint.
    ...(invoice.schemaVersion === 2 ? { request: invoice.request } : {})
  };
}

function assertInvoiceIntegrity(invoice = {}, lifecycleNumber) {
  if (invoice.type !== FINAL_INVOICE_TYPE) {
    throw fail('Stored invoice is not a completed-work final invoice.', 'FINAL_INVOICE_TYPE_MISMATCH');
  }
  if (typeof invoice.documentNumber !== 'string' || !invoice.documentNumber.trim() || invoice.invoiceNumber !== invoice.documentNumber) {
    throw fail('Final invoice identifier integrity check failed.', 'FINAL_INVOICE_INTEGRITY_FAILED');
  }
  // The stored hash covers the canonical payload, but not every compatibility
  // alias or the identity of the containing job. Bind both on every read/replay.
  // Older Final Invoices produced INV-001; do not renumber those records.
  if (typeof lifecycleNumber !== 'string' || !lifecycleNumber ||
      invoice.lifecycleNumber !== lifecycleNumber || invoice.jobId !== lifecycleNumber ||
      invoice.status !== 'FINAL' ||
      (invoice.documentNumber !== `INV-${lifecycleNumber}` && !(invoice.schemaVersion === 1 && invoice.documentNumber === 'INV-001')) ||
      invoice.total !== invoice.totals?.total) {
    throw fail('Final invoice integrity check failed.', 'FINAL_INVOICE_INTEGRITY_FAILED');
  }
  try {
    invoiceCents(invoice.total);
  } catch {
    throw fail('Final invoice integrity check failed.', 'FINAL_INVOICE_INTEGRITY_FAILED');
  }
  if (![1, 2].includes(invoice.schemaVersion)) {
    throw fail('Final invoice integrity check failed.', 'FINAL_INVOICE_INTEGRITY_FAILED');
  }
  if (invoice.schemaVersion === 2) {
    try {
      const request = normalizeFinalInvoiceRequest(invoice.request);
      if (!invoice.request || invoice.request.requestId !== request.requestId ||
          invoice.request.recordedBy !== request.recordedBy || invoice.request.note !== request.note ||
          invoice.request.identityVerified !== false) throw new Error('Invalid stored request');
    } catch {
      throw fail('Final invoice integrity check failed.', 'FINAL_INVOICE_INTEGRITY_FAILED');
    }
  }
  const actual = fingerprint(invoiceFingerprintPayload(invoice));
  if (!invoice.invoiceFingerprint || actual !== invoice.invoiceFingerprint) {
    throw fail('Final invoice integrity check failed.', 'FINAL_INVOICE_INTEGRITY_FAILED');
  }
  return true;
}

function validateCompletedLine(order, item) {
  if (item.authorizationSnapshot?.decision !== 'AUTHORIZED' || !item.authorizationSnapshot?.decisionAt) {
    throw fail(
      `Completed Work Order line ${order.workOrderId}/${item.workItemId} is missing persisted authorization truth.`,
      'COMPLETED_LINE_NOT_AUTHORIZED'
    );
  }
  if (!item.completedAt || !clean(item.completionNote, 1000)) {
    throw fail(
      `Completed Work Order line ${order.workOrderId}/${item.workItemId} is missing completion evidence.`,
      'COMPLETION_EVIDENCE_REQUIRED'
    );
  }
  if (item.billing?.invoiceNumber) {
    throw fail(
      `Completed Work Order line ${order.workOrderId}/${item.workItemId} is already billed on ${item.billing.invoiceNumber}.`,
      'WORK_ITEM_ALREADY_INVOICED'
    );
  }
}

function collectInvoiceableWork(job = {}) {
  const orders = workOrders(job);
  if (!orders.length) throw fail('Final invoice requires at least one persisted Work Order.', 'WORK_ORDER_REQUIRED');

  const open = [];
  const completed = [];
  const billedSourceIdentities = new Set();
  for (const order of orders) {
    assertScopeIntegrity(order);
    for (const item of order.workItems || []) {
      if (!TERMINAL_WORK_ITEM_STATES.has(item.state)) {
        open.push({ workOrderId: order.workOrderId, workItemId: item.workItemId, state: item.state });
        continue;
      }
      if (item.state === 'COMPLETED') {
        validateCompletedLine(order, item);
        const sourceIdentity = authorizedSourceIdentity(order.sourceEstimate, item.sourceItemId);
        if (billedSourceIdentities.has(sourceIdentity)) {
          throw fail('Multiple completed Work Order lines share one source authorization. Resolve the duplicate before billing.', 'DUPLICATE_AUTHORIZED_WORK');
        }
        billedSourceIdentities.add(sourceIdentity);
        completed.push({ order, item });
      }
    }
  }

  if (open.length) {
    const preview = open.slice(0, 5).map(entry => `${entry.workOrderId}/${entry.workItemId}:${entry.state}`).join(', ');
    throw fail(
      `Final invoice is blocked while authorized Work Order lines remain open: ${preview}`,
      'WORK_REMAINS_OPEN'
    );
  }
  if (!completed.length) {
    throw fail('Final invoice requires at least one AUTHORIZED + COMPLETED Work Order line.', 'COMPLETED_AUTHORIZED_WORK_REQUIRED');
  }
  return { orders, completed };
}

function completionActor(item = {}) {
  const completedEvent = [...(item.executionHistory || [])].reverse().find(event => event.state === 'COMPLETED');
  return clone(completedEvent?.actor || { label: '', identityVerified: false });
}

function buildInvoiceLine(entry, index) {
  const { order, item } = entry;
  const pricing = item.pricingSnapshot || {};
  const parts = invoiceCents(pricing.partsCost);
  const labor = invoiceCents(pricing.laborCost);
  const shopSupplies = invoiceCents(pricing.shopSupplies);
  const tax = invoiceCents(pricing.tax);
  const total = invoiceCents(pricing.estimatedTotal);
  const laborRate = invoiceCents(pricing.laborRate);
  if (total !== parts + labor + shopSupplies + tax) {
    throw fail(
      `Authorized pricing snapshot no longer balances for ${order.workOrderId}/${item.workItemId}.`,
      'AUTHORIZED_PRICE_SNAPSHOT_INVALID'
    );
  }

  return {
    lineId: `INV-L${String(index + 1).padStart(3, '0')}`,
    sourceWorkOrderId: order.workOrderId,
    sourceWorkItemId: item.workItemId,
    sourceEstimateDocument: order.sourceEstimate?.documentNumber || null,
    sourceEstimateItemId: item.sourceItemId,
    description: clean(item.description, 600),
    priority: clean(item.priority, 40) || 'ROUTINE',
    pricingSnapshot: {
      partsCost: fromInvoiceCents(parts),
      laborHours: Number(pricing.laborHours) || 0,
      laborRate: fromInvoiceCents(laborRate),
      laborCost: fromInvoiceCents(labor),
      shopSupplies: fromInvoiceCents(shopSupplies),
      taxRate: Number(pricing.taxRate) || 0,
      tax: fromInvoiceCents(tax),
      total: fromInvoiceCents(total)
    },
    authorization: {
      decision: 'AUTHORIZED',
      decisionAt: item.authorizationSnapshot.decisionAt,
      decisionNote: clean(item.authorizationSnapshot.decisionNote, 600),
      sourceEstimateDocument: item.authorizationSnapshot.sourceEstimateDocument || order.sourceEstimate?.documentNumber || null
    },
    completion: {
      completedAt: item.completedAt,
      completionNote: clean(item.completionNote, 1000),
      actor: completionActor(item)
    },
    diagnosticTruth: {
      status: item.truthBasis?.diagnosticTruthStatus || 'NOT_VERIFIED',
      physicallyVerified: item.truthBasis?.physicallyVerified === true,
      scopeMatchEstablished: item.truthBasis?.scopeMatchEstablished === true,
      note: clean(item.truthBasis?.note, 1000)
    }
  };
}

function totalsForLines(lines = []) {
  const totals = lines.reduce((acc, line) => {
    const pricing = line.pricingSnapshot || {};
    acc.parts += invoiceCents(pricing.partsCost);
    acc.labor += invoiceCents(pricing.laborCost);
    acc.shopSupplies += invoiceCents(pricing.shopSupplies);
    acc.tax += invoiceCents(pricing.tax);
    acc.total += invoiceCents(pricing.total);
    return acc;
  }, { parts: 0n, labor: 0n, shopSupplies: 0n, tax: 0n, total: 0n });
  totals.subtotal = totals.parts + totals.labor + totals.shopSupplies;
  if (totals.subtotal + totals.tax !== totals.total) {
    throw fail('Final invoice totals do not balance to completed authorized line snapshots.', 'FINAL_INVOICE_TOTAL_MISMATCH');
  }
  return Object.fromEntries(Object.entries(totals).map(([key, cents]) => [key, fromInvoiceCents(cents)]));
}

function buildFinalInvoice(job, completed, input = {}) {
  const finalizedAt = new Date().toISOString();
  const lineItems = completed.map(buildInvoiceLine);
  const totals = totalsForLines(lineItems);
  const sourceOrders = [...new Map(completed.map(({ order }) => [order.workOrderId, order])).values()];
  const invoice = {
    schemaVersion: FINAL_INVOICE_SCHEMA_VERSION,
    type: FINAL_INVOICE_TYPE,
    status: 'FINAL',
    lifecycleNumber: job.jobId,
    jobId: job.jobId,
    invoiceNumber: `INV-${job.jobId}`,
    documentNumber: `INV-${job.jobId}`,
    policy: FINAL_INVOICE_POLICY,
    customer: clone(job.customer || {}),
    vehicle: clone(job.vehicle || {}),
    sourceWorkOrders: sourceOrders.map(order => ({
      workOrderId: order.workOrderId,
      documentNumber: order.documentNumber,
      status: order.status,
      sourceEstimate: clone(order.sourceEstimate || {}),
      scopeFingerprint: order.scopeFingerprint
    })),
    lineItems,
    totals,
    total: totals.total,
    diagnosticTruthBoundary: {
      policy: 'AUTHORIZATION_AND_COMPLETION_DO_NOT_CREATE_DIAGNOSTIC_PROOF',
      note: 'This invoice proves what was authorized, completed, and billed. Diagnostic verification remains a separate fact recorded on the lifecycle.'
    },
    request: normalizeFinalInvoiceRequest(input),
    createdAt: finalizedAt,
    finalizedAt
  };
  invoice.invoiceFingerprint = fingerprint(invoiceFingerprintPayload(invoice));
  return invoice;
}

function attachBillingMarkers(orders, invoice) {
  const billed = new Set(invoice.lineItems.map(line => `${line.sourceWorkOrderId}:${line.sourceWorkItemId}`));
  return orders.map(order => {
    let orderBilled = false;
    const workItems = (order.workItems || []).map(item => {
      const key = `${order.workOrderId}:${item.workItemId}`;
      if (!billed.has(key)) return item;
      orderBilled = true;
      return {
        ...item,
        billing: {
          invoiceNumber: invoice.invoiceNumber,
          invoiceFingerprint: invoice.invoiceFingerprint,
          invoicedAt: invoice.finalizedAt
        }
      };
    });
    return orderBilled
      ? {
          ...order,
          workItems,
          billing: {
            invoiceNumber: invoice.invoiceNumber,
            invoiceFingerprint: invoice.invoiceFingerprint,
            invoicedAt: invoice.finalizedAt
          }
        }
      : order;
  });
}

// A safety-only TESTING lifecycle can settle separately authorized commercial
// work without closing the diagnostic lifecycle. The persisted quote basis and
// immutable Work Order truth snapshot distinguish this from verified repair.
// This is a billing decision about recorded completed work, not permission to
// perform work, drive the vehicle, or a claim that the work was mechanically safe.
function finalInvoiceJobStatus(job, completed) {
  if (job.status === 'TESTING' && isSafetyOnlyHoldResult(job.diagnosis?.result) &&
      !job.verifiedCase && !job.verification && !job.estimate &&
      completed.length > 0 && completed.every(({ order, item }) =>
        order.sourceEstimate?.type === 'QUICK_ESTIMATE' &&
        ['CUSTOMER_REQUEST', 'PRELIMINARY_INSPECTION'].includes(order.sourceEstimate?.basis) &&
        order.diagnosticTruthSnapshot?.status === 'NOT_VERIFIED' &&
        order.diagnosticTruthSnapshot?.verifiedCasePresent === false &&
        order.diagnosticTruthSnapshot?.physicallyVerified === false &&
        order.diagnosticTruthSnapshot?.scopeMatchEstablished === false &&
        item.truthBasis?.source === 'QUICK_ESTIMATE' &&
        item.truthBasis?.diagnosticTruthStatus === 'NOT_VERIFIED' &&
        item.truthBasis?.physicallyVerified === false &&
        item.truthBasis?.scopeMatchEstablished === false
      )) {
    return job.status;
  }

  // Keep the established ESTIMATED and estimate-only lanes, and reject all
  // other illegal transitions with the same lifecycle authority as patchJob.
  assertPatchStatusTransition(job.status, 'INVOICED', job, {
    invoice: { type: FINAL_INVOICE_TYPE, status: 'FINAL' }
  });
  return 'INVOICED';
}

// Read-only point-in-time eligibility for Estimate Center, not a reservation
// or an authorization. Creation rechecks every condition under its mutation
// lock and revision-checked write.
function finalInvoiceEligible(job) {
  if (!job || job.invoice) return false;
  if (require('./hold.clearance').hasUnclearedHold(job)) return false;
  try {
    const { completed } = collectInvoiceableWork(job);
    finalInvoiceJobStatus(job, completed);
    totalsForLines(completed.map(buildInvoiceLine));
    return true;
  } catch {
    return false;
  }
}

async function createFinalInvoice(jobId, input = {}, shopId = '') {
  return withWorkOrderMutationLock(jobId, async () => {
    const job = await getJob(jobId, shopId, { fresh: true });
    if (!job) throw fail('Lifecycle number not found.', 'LIFECYCLE_NOT_FOUND', 404);

    if (job.invoice) {
      if (job.invoice.type === FINAL_INVOICE_TYPE) {
        assertInvoiceIntegrity(job.invoice, jobId);
        assertRequestCompatible(job.invoice, input);
        return { created: false, invoice: clone(job.invoice) };
      }
      throw fail('This lifecycle already contains a different invoice record.', 'INVOICE_ALREADY_EXISTS');
    }

    const { orders, completed } = collectInvoiceableWork(job);
    const invoice = buildFinalInvoice(job, completed, input);
    const status = finalInvoiceJobStatus(job, completed);
    const updatedOrders = attachBillingMarkers(orders, invoice);
    // Release step: refused while this job or this shop's VIN has an
    // uncleared DO NOT DRIVE hold (owner ruling, Dec 23 2026).
    await require('./hold.clearance').assertReleaseAllowed(job, shopId);
    const persisted = await patchJob(jobId, {
      status,
      invoice,
      workOrderCenter: {
        ...(job.workOrderCenter || {}),
        workOrders: updatedOrders
      }
    }, shopId, { expectedRevision: Number(job?.revision) || 0, requireDurable: true });
    if (!persisted) throw fail('Final invoice could not be persisted.', 'FINAL_INVOICE_PERSIST_FAILED');
    return { created: true, invoice: clone(invoice) };
  });
}

async function getFinalInvoice(jobId, shopId = '') {
  const job = await getJob(jobId, shopId, { strict: true }); // S9: outage throws, not null
  if (!job) return null;
  if (!job.invoice || job.invoice.type !== FINAL_INVOICE_TYPE) return null;
  assertInvoiceIntegrity(job.invoice, jobId);
  return clone(job.invoice);
}

module.exports = {
  FINAL_INVOICE_SCHEMA_VERSION,
  FINAL_INVOICE_TYPE,
  FINAL_INVOICE_POLICY,
  TERMINAL_WORK_ITEM_STATES,
  invoiceFingerprintPayload,
  assertInvoiceIntegrity,
  collectInvoiceableWork,
  totalsForLines,
  buildFinalInvoice,
  finalInvoiceEligible,
  createFinalInvoice,
  getFinalInvoice
};
