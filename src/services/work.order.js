'use strict';

const crypto = require('crypto');
const { createExactCentCodec } = require('./authorized.money');
const { getJob, patchJob } = require('./job.lifecycle');

const WORK_ORDER_SCHEMA_VERSION = 1;
const WORK_ORDER_POLICY = 'CUSTOMER_AUTHORIZATION_IS_NOT_DIAGNOSTIC_PROOF';
const WORK_ORDER_STATES = new Set([
  'READY', 'IN_PROGRESS', 'PARTIALLY_COMPLETED', 'COMPLETED', 'BLOCKED', 'CANCELLED', 'AWAITING_AUTHORIZATION'
]);
const WORK_ITEM_STATES = new Set(['READY', 'IN_PROGRESS', 'COMPLETED', 'BLOCKED', 'CANCELLED']);
// Ruling 10 (Brian, Dec 26 2026): "Cancelled item: reissue allowed with audit
// trail." A reissued line starts here and reaches READY only through a fresh
// customer authorization recorded on the reissued line itself.
const AWAITING_AUTHORIZATION = 'AWAITING_AUTHORIZATION';
const ALL_WORK_ITEM_STATES = new Set([...WORK_ITEM_STATES, AWAITING_AUTHORIZATION]);
const PACKAGE_POLICIES = new Set(['INDEPENDENT', 'ALL_OR_NONE']);
const workOrderMutationQueues = new Map();

function clean(value, max = 800) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.max(0, n) * 100) / 100;
}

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

function fail(message, code = 'WORK_ORDER_CONFLICT', statusCode = 409) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

const { toCents: workOrderCents, fromCents: fromWorkOrderCents } = createExactCentCodec(() =>
  fail('Work Order source contains an invalid or unrepresentable monetary value.', 'INVALID_WORK_ORDER_MONEY')
);

function authorizedPricingSnapshot(item) {
  const fields = ['partsCost', 'laborRate', 'laborCost', 'shopSupplies', 'tax', 'estimatedTotal'];
  const cents = Object.fromEntries(fields.map(field => [field, workOrderCents(item[field])]));
  if (cents.estimatedTotal !== cents.partsCost + cents.laborCost + cents.shopSupplies + cents.tax) {
    throw fail('Authorized estimate line price does not balance.', 'AUTHORIZED_PRICE_SNAPSHOT_INVALID');
  }
  if (typeof item.laborHours !== 'number' || !Number.isFinite(item.laborHours) || item.laborHours < 0 ||
      typeof item.taxRate !== 'number' || !Number.isFinite(item.taxRate) || item.taxRate < 0 || item.taxRate > 100) {
    throw fail('Authorized estimate labor hours or tax rate is invalid.', 'AUTHORIZED_PRICE_SNAPSHOT_INVALID');
  }
  return {
    partsCost: fromWorkOrderCents(cents.partsCost),
    laborHours: item.laborHours,
    laborRate: fromWorkOrderCents(cents.laborRate),
    laborCost: fromWorkOrderCents(cents.laborCost),
    shopSupplies: fromWorkOrderCents(cents.shopSupplies),
    taxRate: item.taxRate,
    tax: fromWorkOrderCents(cents.tax),
    estimatedTotal: fromWorkOrderCents(cents.estimatedTotal)
  };
}

// Legacy read-only summary fallback is retained for malformed historical
// fields, but valid stored cents must never be rounded again.
function summaryMoney(value) {
  try {
    workOrderCents(value);
    return value;
  } catch (error) {
    if (error.code !== 'INVALID_WORK_ORDER_MONEY') throw error;
    return money(value);
  }
}

function withWorkOrderMutationLock(jobId, operation) {
  const key = clean(jobId, 160);
  const prior = workOrderMutationQueues.get(key) || Promise.resolve();
  const next = prior.catch(() => {}).then(operation);
  workOrderMutationQueues.set(key, next);
  return next.finally(() => {
    if (workOrderMutationQueues.get(key) === next) workOrderMutationQueues.delete(key);
  });
}

function quickEstimates(job = {}) {
  return Array.isArray(job.customerEstimateCenter?.quickEstimates)
    ? job.customerEstimateCenter.quickEstimates
    : [];
}

function workOrders(job = {}) {
  return Array.isArray(job.workOrderCenter?.workOrders)
    ? job.workOrderCenter.workOrders
    : [];
}

function findEstimateRevision(job, estimateId, revision) {
  return quickEstimates(job).find(estimate =>
    estimate.estimateId === estimateId && Number(estimate.revision) === Number(revision)
  ) || null;
}

function nextWorkOrderSequence(job = {}) {
  const values = workOrders(job)
    .map(order => Number(String(order.workOrderId || '').match(/^WO-(\d+)$/)?.[1]))
    .filter(Number.isFinite);
  return (values.length ? Math.max(...values) : 0) + 1;
}

function normalizePackagePolicy(value) {
  const raw = clean(value, 40).toUpperCase().replace(/[\s-]+/g, '_');
  return PACKAGE_POLICIES.has(raw) ? raw : 'INDEPENDENT';
}

function diagnosticTruthSnapshot(job = {}) {
  const verified = job.verifiedCase;
  if (verified?.stage === 'VERIFIED' && verified?.fingerprint) {
    return {
      status: 'VERIFIED_CASE_PRESENT_BUT_SCOPE_UNLINKED',
      verifiedCasePresent: true,
      physicallyVerified: false,
      scopeMatchEstablished: false,
      confirmedCause: clean(verified.verification?.confirmedCause, 300),
      verifiedCaseFingerprint: verified.fingerprint,
      verifiedAt: verified.verification?.verifiedAt || null,
      note: 'A canonical VERIFIED_CASE exists on this lifecycle, but this QUICK_ESTIMATE Work Order is not automatically linked to that verified fault.'
    };
  }
  return {
    status: 'NOT_VERIFIED',
    verifiedCasePresent: false,
    physicallyVerified: false,
    scopeMatchEstablished: false,
    confirmedCause: '',
    verifiedCaseFingerprint: null,
    verifiedAt: null,
    note: 'No canonical VERIFIED_CASE establishes this QUICK_ESTIMATE Work Order scope as mechanically required.'
  };
}

function requestedItemIds(input = {}, target = {}) {
  const explicit = Array.isArray(input.itemIds)
    ? [...new Set(input.itemIds.map(value => clean(value, 80)).filter(Boolean))]
    : [];
  if (explicit.length) return explicit;
  return (target.workItems || [])
    .filter(item => item.decision === 'AUTHORIZED')
    .map(item => item.itemId);
}

function validateSelectedAuthorization(target, itemIds) {
  if (!itemIds.length) {
    throw fail('Work Order requires at least one AUTHORIZED estimate line.', 'AUTHORIZED_SCOPE_REQUIRED');
  }
  const byId = new Map((target.workItems || []).map(item => [item.itemId, item]));
  const selected = itemIds.map(id => byId.get(id));
  if (selected.some(item => !item)) {
    throw fail('Work Order item selection must reference lines on the source estimate revision.', 'UNKNOWN_ESTIMATE_ITEM');
  }
  const unauthorized = selected.filter(item => item.decision !== 'AUTHORIZED');
  if (unauthorized.length) {
    throw fail(
      `Work Order may include AUTHORIZED lines only. Not authorized: ${unauthorized.map(item => item.itemId).join(', ')}`,
      'UNAUTHORIZED_WORK_SCOPE'
    );
  }
  const missingDecisionTime = selected.filter(item => !item.decisionAt);
  if (missingDecisionTime.length) {
    throw fail(
      `Authorized estimate lines must contain a persisted customer-decision timestamp before Work Order creation: ${missingDecisionTime.map(item => item.itemId).join(', ')}`,
      'AUTHORIZATION_TIMESTAMP_REQUIRED'
    );
  }

  const selectedIds = new Set(itemIds);
  for (const item of selected) {
    const packageId = clean(item.packageId, 80);
    const packagePolicy = normalizePackagePolicy(item.packagePolicy);
    if (!packageId || packagePolicy !== 'ALL_OR_NONE') continue;

    const packageItems = (target.workItems || []).filter(candidate => clean(candidate.packageId, 80) === packageId);
    const missingAuthorization = packageItems.filter(candidate => candidate.decision !== 'AUTHORIZED');
    if (missingAuthorization.length) {
      throw fail(
        `Safety/dependency package ${packageId} is ALL_OR_NONE and cannot enter a Work Order until every package line is AUTHORIZED.`,
        'WORK_PACKAGE_NOT_FULLY_AUTHORIZED'
      );
    }
    const omitted = packageItems.filter(candidate => !selectedIds.has(candidate.itemId));
    if (omitted.length) {
      throw fail(
        `Safety/dependency package ${packageId} is ALL_OR_NONE and cannot be split across the Work Order.`,
        'WORK_PACKAGE_SPLIT_BLOCKED'
      );
    }
  }

  return selected;
}

function immutableWorkItemScope(item = {}) {
  return {
    workItemId: item.workItemId,
    sourceItemId: item.sourceItemId,
    description: item.description,
    priority: item.priority,
    notes: item.notes,
    packageId: item.packageId,
    packagePolicy: item.packagePolicy,
    pricingSnapshot: item.pricingSnapshot,
    authorizationSnapshot: item.authorizationSnapshot,
    truthBasis: item.truthBasis
  };
}

function isReissuedItem(item = {}) {
  return item != null && Object.prototype.hasOwnProperty.call(item, 'reissue');
}

// The order fingerprint seals the scope authorized when the Work Order was
// created. Reissued lines are sealed separately (reissueFingerprint, then
// authorizationFingerprint), so a reissue never rewrites the original seal.
function workOrderScopePayload(order = {}) {
  return {
    schemaVersion: order.schemaVersion,
    lifecycleNumber: order.lifecycleNumber,
    sourceEstimate: order.sourceEstimate,
    truthPolicy: order.truthPolicy,
    diagnosticTruthSnapshot: order.diagnosticTruthSnapshot,
    workItems: (order.workItems || []).filter(item => !isReissuedItem(item)).map(immutableWorkItemScope)
  };
}

function reissueScopePayload(item = {}) {
  const { authorizationSnapshot: _authorization, ...scope } = immutableWorkItemScope(item);
  return { ...scope, reissue: item.reissue };
}

function reissueAuthorizationPayload(item = {}) {
  return {
    workItemId: item.workItemId,
    reissueFingerprint: item.reissueFingerprint,
    authorizationSnapshot: item.authorizationSnapshot
  };
}

function integrityFailure() {
  return fail('Work Order authorization snapshot integrity check failed.', 'WORK_ORDER_SCOPE_INTEGRITY_FAILED');
}

function assertReissueIntegrity(order = {}) {
  const items = order.workItems || [];
  const byId = new Map(items.map(item => [item.workItemId, item]));
  if (byId.size !== items.length) throw integrityFailure();
  for (const item of items) {
    if (isReissuedItem(item)) {
      const from = item.reissue?.reissuedFrom;
      const original = from && from.workOrderId === order.workOrderId ? byId.get(from.workItemId) : null;
      if (!original || original.state !== 'CANCELLED' || original.sourceItemId !== item.sourceItemId ||
          original.reissuedTo?.workItemId !== item.workItemId || original.reissuedTo?.workOrderId !== order.workOrderId) {
        throw integrityFailure();
      }
      if (!item.reissueFingerprint || fingerprint(reissueScopePayload(item)) !== item.reissueFingerprint) throw integrityFailure();
      const authorized = item.authorizationSnapshot != null;
      if (authorized) {
        if (item.authorizationSnapshot.decision !== 'AUTHORIZED' || !item.authorizationSnapshot.decisionAt ||
            !item.authorizationFingerprint ||
            fingerprint(reissueAuthorizationPayload(item)) !== item.authorizationFingerprint) {
          throw integrityFailure();
        }
      } else if (item.authorizationFingerprint || !['AWAITING_AUTHORIZATION', 'CANCELLED'].includes(item.state)) {
        // Work may never start on a reissued line that has no fresh authorization.
        throw integrityFailure();
      }
    }
    if (item.reissuedTo != null) {
      const target = item.reissuedTo.workOrderId === order.workOrderId ? byId.get(item.reissuedTo.workItemId) : null;
      if (item.state !== 'CANCELLED' || !target || target.reissue?.reissuedFrom?.workItemId !== item.workItemId) {
        throw integrityFailure();
      }
    }
  }
}

function assertScopeIntegrity(order = {}) {
  const actual = fingerprint(workOrderScopePayload(order));
  if (!order.scopeFingerprint || actual !== order.scopeFingerprint) {
    throw integrityFailure();
  }
  assertReissueIntegrity(order);
  return true;
}

// Integer cents throughout. A cancelled line stays in `cancelled`. When it was
// reissued, its scope is counted once: the original leaves authorizedPlanned
// (reported in cancelledReissued) and the reissued line enters authorizedPlanned
// and remaining only after its own fresh authorization. Until then it is in
// awaitingAuthorization, never in the authorized money.
// Identity: authorizedPlanned = completed + remaining + cancelled - cancelledReissued.
function summarizeExecutionTotals(items = []) {
  const zero = { authorizedPlanned: 0n, completed: 0n, cancelled: 0n, remaining: 0n };
  const hasReissue = items.some(item => isReissuedItem(item) || item?.reissuedTo != null);
  if (hasReissue) Object.assign(zero, { cancelledReissued: 0n, awaitingAuthorization: 0n });
  const totals = items.reduce((acc, item) => {
    const value = workOrderCents(item.pricingSnapshot?.estimatedTotal);
    if (item.state === AWAITING_AUTHORIZATION) {
      acc.awaitingAuthorization += value;
      return acc;
    }
    const superseded = item.state === 'CANCELLED' && item.reissuedTo != null;
    if (!superseded) acc.authorizedPlanned += value;
    if (item.state === 'COMPLETED') acc.completed += value;
    if (item.state === 'CANCELLED') acc.cancelled += value;
    if (superseded) acc.cancelledReissued += value;
    if (!['COMPLETED', 'CANCELLED'].includes(item.state)) acc.remaining += value;
    return acc;
  }, zero);
  return Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, fromWorkOrderCents(value)]));
}

function deriveWorkOrderStatus(allItems = []) {
  // A cancelled line that was reissued is represented by its reissue.
  const items = allItems.filter(item => !(item.state === 'CANCELLED' && item.reissuedTo != null));
  if (!items.length) return 'CANCELLED';
  const states = items.map(item => item.state);
  if (states.every(state => state === 'COMPLETED')) return 'COMPLETED';
  if (states.every(state => state === 'CANCELLED')) return 'CANCELLED';
  if (states.some(state => state === 'COMPLETED')) return 'PARTIALLY_COMPLETED';
  if (states.some(state => state === 'IN_PROGRESS')) return 'IN_PROGRESS';
  if (states.some(state => state === AWAITING_AUTHORIZATION) &&
      states.every(state => [AWAITING_AUTHORIZATION, 'BLOCKED', 'CANCELLED'].includes(state))) return AWAITING_AUTHORIZATION;
  if (states.every(state => ['BLOCKED', 'CANCELLED'].includes(state))) return 'BLOCKED';
  return 'READY';
}

function transitionAllowed(from, to) {
  const transitions = {
    READY: new Set(['IN_PROGRESS', 'BLOCKED', 'CANCELLED']),
    IN_PROGRESS: new Set(['COMPLETED', 'BLOCKED', 'CANCELLED']),
    BLOCKED: new Set(['READY', 'IN_PROGRESS', 'CANCELLED']),
    COMPLETED: new Set(),
    CANCELLED: new Set(),
    // Only a fresh customer authorization moves a reissued line to READY.
    AWAITING_AUTHORIZATION: new Set(['CANCELLED'])
  };
  return transitions[from]?.has(to) === true;
}

function buildWorkOrder(job, target, selected, input = {}) {
  const now = new Date().toISOString();
  const workOrderId = `WO-${String(nextWorkOrderSequence(job)).padStart(3, '0')}`;
  const diagnosticTruth = diagnosticTruthSnapshot(job);
  const items = selected.map((item, index) => ({
    workItemId: `WOI-${String(index + 1).padStart(3, '0')}`,
    sourceItemId: item.itemId,
    description: clean(item.description, 600),
    priority: clean(item.priority, 40) || 'ROUTINE',
    notes: clean(item.notes, 800),
    packageId: clean(item.packageId, 80),
    packagePolicy: normalizePackagePolicy(item.packagePolicy),
    pricingSnapshot: authorizedPricingSnapshot(item),
    authorizationSnapshot: {
      decision: 'AUTHORIZED',
      decisionAt: item.decisionAt,
      decisionNote: clean(item.decisionNote, 600),
      sourceEstimateDocument: target.documentNumber,
      capturedAt: now
    },
    truthBasis: {
      source: 'QUICK_ESTIMATE',
      diagnosticTruthStatus: diagnosticTruth.status,
      physicallyVerified: false,
      scopeMatchEstablished: false,
      note: diagnosticTruth.verifiedCasePresent
        ? 'A verified fault exists elsewhere on this lifecycle, but this Quick Estimate line is not automatically proven to be part of that verified repair scope.'
        : 'Customer authorization approves this scope of work but does not prove that a diagnostic repair is mechanically required.'
    },
    state: 'READY',
    stateUpdatedAt: now,
    startedAt: null,
    completedAt: null,
    completionNote: '',
    blockedReason: '',
    executionHistory: [{
      state: 'READY',
      at: now,
      note: 'Work Order created from an authorized estimate snapshot.',
      actor: { label: clean(input.recordedBy, 120), identityVerified: false }
    }]
  }));

  const order = {
    schemaVersion: WORK_ORDER_SCHEMA_VERSION,
    type: 'WORK_ORDER',
    workOrderId,
    documentNumber: workOrderId,
    lifecycleNumber: job.jobId,
    status: 'READY',
    truthPolicy: WORK_ORDER_POLICY,
    diagnosticTruthSnapshot: diagnosticTruth,
    sourceEstimate: {
      type: target.type || 'QUICK_ESTIMATE',
      estimateId: target.estimateId,
      revision: Number(target.revision),
      documentNumber: target.documentNumber,
      basis: target.basis,
      capturedAt: now
    },
    authorizationRequest: {
      requestId: clean(input.requestId || input.idempotencyKey, 160),
      note: clean(input.authorizationNote || input.note, 800),
      recordedBy: clean(input.recordedBy, 120),
      identityVerified: false
    },
    workItems: items,
    totals: summarizeExecutionTotals(items),
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    cancelledAt: null
  };
  order.scopeFingerprint = fingerprint(workOrderScopePayload(order));
  return order;
}

// Item IDs remain stable across revisions of the same estimate. Separate
// estimates can legitimately use the same local line ID. Do not use mutable
// descriptions, Work Order IDs, or revision numbers as execution identity.
function authorizedSourceIdentity(sourceEstimate, sourceItemId) {
  const estimateId = sourceEstimate?.estimateId;
  if (typeof estimateId !== 'string' || !estimateId.trim() || estimateId !== estimateId.trim()
      || typeof sourceItemId !== 'string' || !sourceItemId.trim() || sourceItemId !== sourceItemId.trim()) {
    throw fail('Work Order line is missing an unambiguous source authorization identity.', 'AUTHORIZED_SOURCE_IDENTITY_REQUIRED');
  }
  return JSON.stringify([estimateId, sourceItemId]);
}

function assertUnreservedAuthorizedScope(orders, target, selected) {
  const requested = new Set(selected.map(item => authorizedSourceIdentity(target, item.itemId)));
  if (requested.size !== selected.length) {
    throw fail('Work Order selection contains duplicate source authorization identities.', 'WORK_ORDER_SCOPE_OVERLAP');
  }
  for (const order of orders) {
    assertScopeIntegrity(order);
    for (const item of order.workItems || []) {
      if (requested.has(authorizedSourceIdentity(order.sourceEstimate, item.sourceItemId))) {
        throw fail('An authorized estimate line already belongs to a Work Order. Use the existing order.', 'WORK_ORDER_SCOPE_OVERLAP');
      }
    }
  }
}

function sameAuthorizedScope(order, target, itemIds) {
  if (order.sourceEstimate?.estimateId !== target.estimateId
      || Number(order.sourceEstimate?.revision) !== Number(target.revision)
      || order.sourceEstimate?.documentNumber !== target.documentNumber) return false;
  const existing = [...(order.workItems || []).map(item => item.sourceItemId)].sort();
  const requested = [...itemIds].sort();
  return JSON.stringify(existing) === JSON.stringify(requested);
}

function requestIdMatch(order = {}, requestId = '') {
  return !!requestId && clean(order.authorizationRequest?.requestId, 160) === requestId;
}

function assertRequestIdCompatible(order = {}, estimateId, revision) {
  const sameSource = order.sourceEstimate?.estimateId === estimateId
    && Number(order.sourceEstimate?.revision) === Number(revision);
  if (!sameSource) {
    throw fail(
      'The Work Order requestId/idempotencyKey was already used for a different source estimate revision.',
      'WORK_ORDER_IDEMPOTENCY_KEY_REUSED'
    );
  }
}

async function createWorkOrderUnlocked(jobId, input = {}, shopId = '') {
  const job = await getJob(jobId, shopId, { fresh: true });
  if (!job) throw fail('Lifecycle number not found.', 'LIFECYCLE_NOT_FOUND', 404);

  const estimateId = clean(input.estimateId, 80);
  const revision = Number(input.revision);
  if (!estimateId || !Number.isFinite(revision) || revision < 1) {
    throw fail('Work Order requires a source estimateId and revision.', 'SOURCE_ESTIMATE_REQUIRED');
  }

  const requestId = clean(input.requestId || input.idempotencyKey, 160);
  const priorRequest = requestId
    ? workOrders(job).find(order => requestIdMatch(order, requestId))
    : null;
  if (priorRequest) {
    assertRequestIdCompatible(priorRequest, estimateId, revision);
    assertScopeIntegrity(priorRequest);
    const target = findEstimateRevision(job, estimateId, revision);
    if (!target || !sameAuthorizedScope(priorRequest, target, requestedItemIds(input, target))) {
      throw fail(
        'The Work Order requestId/idempotencyKey was already used for a different authorized item scope.',
        'WORK_ORDER_IDEMPOTENCY_KEY_REUSED'
      );
    }
    return { created: false, workOrder: clone(priorRequest) };
  }

  if (job.invoice) {
    throw fail('A new Work Order cannot be created after the final invoice on this lifecycle.', 'FINAL_INVOICE_ALREADY_EXISTS');
  }

  const target = findEstimateRevision(job, estimateId, revision);
  if (!target) throw fail('Source estimate revision not found.', 'SOURCE_ESTIMATE_NOT_FOUND', 404);
  if (target.status === 'SUPERSEDED') {
    throw fail('A superseded estimate revision cannot create a new Work Order.', 'SUPERSEDED_ESTIMATE_READ_ONLY');
  }

  const itemIds = requestedItemIds(input, target);
  const selected = validateSelectedAuthorization(target, itemIds);
  const existing = workOrders(job).find(order => sameAuthorizedScope(order, target, itemIds));
  if (existing) {
    assertScopeIntegrity(existing);
    return { created: false, workOrder: clone(existing) };
  }

  assertUnreservedAuthorizedScope(workOrders(job), target, selected);
  const workOrder = buildWorkOrder(job, target, selected, input);
  const persisted = await patchJob(jobId, {
    workOrderCenter: {
      ...(job.workOrderCenter || {}),
      workOrders: [...workOrders(job), workOrder]
    }
  }, shopId, { expectedRevision: Number(job?.revision) || 0, requireDurable: true });
  if (!persisted) throw fail('Work Order could not be persisted.', 'WORK_ORDER_PERSIST_FAILED');
  return { created: true, workOrder: clone(workOrder) };
}

async function createWorkOrder(jobId, input = {}, shopId = '') {
  return withWorkOrderMutationLock(jobId, () => createWorkOrderUnlocked(jobId, input, shopId));
}

// S9: reads use strict so a storage outage throws PERSISTENCE_READ_FAILED
// (503 at the route) instead of reading as a missing lifecycle (404).
async function getWorkOrder(jobId, workOrderId, shopId = '') {
  const job = await getJob(jobId, shopId, { strict: true });
  if (!job) return null;
  const order = workOrders(job).find(item => item.workOrderId === workOrderId) || null;
  if (order) assertScopeIntegrity(order);
  return clone(order);
}

async function listWorkOrders(jobId, shopId = '') {
  const job = await getJob(jobId, shopId, { strict: true });
  if (!job) return null;
  const orders = workOrders(job);
  orders.forEach(assertScopeIntegrity);
  return clone(orders);
}

async function updateWorkItemState(jobId, workOrderId, workItemId, input = {}, shopId = '') {
  return withWorkOrderMutationLock(jobId, async () => {
    const job = await getJob(jobId, shopId, { strict: true });
    if (!job) throw fail('Lifecycle number not found.', 'LIFECYCLE_NOT_FOUND', 404);
    const orders = workOrders(job);
    const orderIndex = orders.findIndex(item => item.workOrderId === workOrderId);
    if (orderIndex < 0) throw fail('Work Order not found.', 'WORK_ORDER_NOT_FOUND', 404);

    const order = clone(orders[orderIndex]);
    assertScopeIntegrity(order);
    const itemIndex = (order.workItems || []).findIndex(item => item.workItemId === workItemId);
    if (itemIndex < 0) throw fail('Work Order item not found.', 'WORK_ORDER_ITEM_NOT_FOUND', 404);

    const item = order.workItems[itemIndex];
    const nextState = clean(input.state, 40).toUpperCase().replace(/[\s-]+/g, '_');
    if (!WORK_ITEM_STATES.has(nextState)) {
      throw fail('Work item state must be READY, IN_PROGRESS, COMPLETED, BLOCKED, or CANCELLED.', 'INVALID_WORK_ITEM_STATE');
    }
    if (nextState === item.state) return clone(order);
    if (item.state === AWAITING_AUTHORIZATION && nextState !== 'CANCELLED') {
      throw fail('A reissued work item needs a fresh customer authorization before work can start.', 'REISSUE_AUTHORIZATION_REQUIRED');
    }
    if (!transitionAllowed(item.state, nextState)) {
      throw fail(`Work item cannot transition from ${item.state} to ${nextState}.`, 'INVALID_WORK_ITEM_TRANSITION');
    }

    const completionNote = clean(input.completionNote || input.note, 1000);
    const blockedReason = clean(input.blockedReason || input.note, 1000);
    if (nextState === 'COMPLETED' && !completionNote) {
      throw fail('COMPLETED work requires a completion note describing what was actually performed.', 'COMPLETION_EVIDENCE_REQUIRED');
    }
    if (nextState === 'BLOCKED' && !blockedReason) {
      throw fail('BLOCKED work requires a reason.', 'BLOCKED_REASON_REQUIRED');
    }

    const now = new Date().toISOString();
    const actor = { label: clean(input.recordedBy, 120), identityVerified: false };
    const updatedItem = {
      ...item,
      state: nextState,
      stateUpdatedAt: now,
      startedAt: nextState === 'IN_PROGRESS' ? (item.startedAt || now) : item.startedAt,
      completedAt: nextState === 'COMPLETED' ? now : item.completedAt,
      completionNote: nextState === 'COMPLETED' ? completionNote : item.completionNote,
      blockedReason: nextState === 'BLOCKED' ? blockedReason : (nextState === 'READY' || nextState === 'IN_PROGRESS' ? '' : item.blockedReason),
      executionHistory: [
        ...(item.executionHistory || []),
        { state: nextState, at: now, note: completionNote || blockedReason || clean(input.note, 1000), actor }
      ]
    };
    order.workItems[itemIndex] = updatedItem;
    order.status = deriveWorkOrderStatus(order.workItems);
    if (!WORK_ORDER_STATES.has(order.status)) throw fail('Derived Work Order state is invalid.', 'INVALID_WORK_ORDER_STATE');
    order.totals = summarizeExecutionTotals(order.workItems);
    order.updatedAt = now;
    order.completedAt = order.status === 'COMPLETED' ? (order.completedAt || now) : null;
    order.cancelledAt = order.status === 'CANCELLED' ? (order.cancelledAt || now) : null;
    assertScopeIntegrity(order);

    const nextOrders = orders.map((existing, index) => index === orderIndex ? order : existing);
    const persisted = await patchJob(jobId, {
      workOrderCenter: {
        ...(job.workOrderCenter || {}),
        workOrders: nextOrders
      }
    }, shopId, { expectedRevision: Number(job?.revision) || 0 });
    if (!persisted) throw fail('Work Order state could not be persisted.', 'WORK_ORDER_PERSIST_FAILED');
    return clone(order);
  });
}

function workOrderSummary(job = {}) {
  const orders = workOrders(job);
  return orders.map(order => ({
    workOrderId: order.workOrderId,
    documentNumber: order.documentNumber,
    status: order.status,
    sourceEstimate: clone(order.sourceEstimate),
    diagnosticTruthStatus: order.diagnosticTruthSnapshot?.status || 'NOT_VERIFIED',
    authorizedPlanned: summaryMoney(order.totals?.authorizedPlanned),
    completed: summaryMoney(order.totals?.completed),
    remaining: summaryMoney(order.totals?.remaining),
    ...(order.totals?.awaitingAuthorization !== undefined
      ? { awaitingAuthorization: summaryMoney(order.totals.awaitingAuthorization) }
      : {}),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt
  }));
}

// ---------- Ruling 10: audited reissue of a CANCELLED work item ----------

function mutationActor(input = {}, principal = null, shopId = '') {
  const shop = clean(shopId, 160);
  const type = clean(principal?.type, 40);
  const userId = type === 'supabase_user' ? clean(principal?.userId, 160) : '';
  const principalShop = clean(principal?.shopId, 160);
  return {
    label: clean(input.recordedBy, 120),
    principalType: type || 'NONE',
    ...(userId ? { userId } : {}),
    shopId: principalShop || shop || null,
    // Only a signed-in user bound to this shop is a verified identity. A
    // shared shop key is attributed to the shop, not to a person.
    identityVerified: !!userId && !!shop && principalShop === shop
  };
}

function requireActor(actor) {
  if (!actor.label && actor.principalType === 'NONE') {
    throw fail('Name who is recording this change (recordedBy).', 'REISSUE_ACTOR_REQUIRED', 400);
  }
}

function requireExpectedRevision(input = {}, job = {}) {
  const raw = input.expectedRevision;
  const expected = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN);
  if (!Number.isSafeInteger(expected) || expected < 0) {
    throw fail('Reissue requires expectedRevision: the lifecycle revision you are looking at.', 'EXPECTED_REVISION_REQUIRED', 400);
  }
  const current = Number.isSafeInteger(Number(job.revision)) && Number(job.revision) > 0 ? Number(job.revision) : 0;
  if (expected !== current) {
    throw Object.assign(
      fail('This lifecycle changed since you loaded it. Reload the Work Order and try again.', 'JOB_REVISION_CONFLICT'),
      { expectedRevision: expected, currentRevision: current }
    );
  }
  return current;
}

function requireRequestId(input = {}) {
  const requestId = clean(input.requestId || input.idempotencyKey, 160);
  if (!requestId) throw fail('Reissue requires a requestId so a retried request cannot create a second item.', 'REQUEST_ID_REQUIRED', 400);
  return requestId;
}

function findReissueByRequestId(orders, requestId) {
  for (const order of orders) {
    for (const item of order.workItems || []) {
      if (isReissuedItem(item) && item.reissue?.requestId === requestId) return { order, item };
    }
  }
  return null;
}

function findAuthorizationByRequestId(orders, requestId) {
  for (const order of orders) {
    for (const item of order.workItems || []) {
      if (isReissuedItem(item) && item.authorizationSnapshot?.requestId === requestId) return { order, item };
    }
  }
  return null;
}

function nextWorkItemId(order = {}) {
  const values = (order.workItems || [])
    .map(item => Number(String(item.workItemId || '').match(/^WOI-(\d+)$/)?.[1]))
    .filter(Number.isFinite);
  return `WOI-${String((values.length ? Math.max(...values) : 0) + 1).padStart(3, '0')}`;
}

function reissueResult(created, order, item, job) {
  return {
    created,
    workOrder: clone(order),
    workItem: clone(item),
    reissuedFrom: clone(item.reissue?.reissuedFrom || null),
    lifecycleRevision: Number(job?.revision) || 0
  };
}

async function loadOrderForMutation(jobId, workOrderId, shopId) {
  const job = await getJob(jobId, shopId, { fresh: true, strict: true });
  if (!job) throw fail('Lifecycle number not found.', 'LIFECYCLE_NOT_FOUND', 404);
  const orders = workOrders(job);
  orders.forEach(assertScopeIntegrity);
  const orderIndex = orders.findIndex(order => order.workOrderId === workOrderId);
  return { job, orders, orderIndex };
}

async function reissueCancelledWorkItem(jobId, workOrderId, workItemId, input = {}, shopId = '', principal = null) {
  return withWorkOrderMutationLock(jobId, async () => {
    const requestId = requireRequestId(input);
    const { job, orders, orderIndex } = await loadOrderForMutation(jobId, workOrderId, shopId);

    // Idempotent replay first: the same requestId returns the same reissue,
    // even after the lifecycle revision has moved on because of it.
    const prior = findReissueByRequestId(orders, requestId);
    if (prior) {
      const from = prior.item.reissue.reissuedFrom;
      if (prior.order.workOrderId !== workOrderId || from.workItemId !== workItemId) {
        throw fail('This requestId was already used to reissue a different work item.', 'WORK_ORDER_IDEMPOTENCY_KEY_REUSED');
      }
      return reissueResult(false, prior.order, prior.item, job);
    }

    if (orderIndex < 0) throw fail('Work Order not found.', 'WORK_ORDER_NOT_FOUND', 404);
    if (job.invoice) {
      throw fail('Work Order execution is locked after the final invoice is created.', 'FINAL_INVOICE_LOCKS_WORK_ORDER');
    }
    requireExpectedRevision(input, job);

    const order = clone(orders[orderIndex]);
    const itemIndex = (order.workItems || []).findIndex(item => item.workItemId === workItemId);
    if (itemIndex < 0) throw fail('Work Order item not found.', 'WORK_ORDER_ITEM_NOT_FOUND', 404);
    const original = order.workItems[itemIndex];
    if (original.state !== 'CANCELLED') {
      throw fail(`Only a CANCELLED work item can be reissued. This item is ${original.state}.`, 'WORK_ITEM_NOT_CANCELLED');
    }
    if (original.reissuedTo != null) {
      throw Object.assign(
        fail(`This cancelled item was already reissued as ${original.reissuedTo.workItemId}.`, 'WORK_ITEM_ALREADY_REISSUED'),
        { reissuedTo: clone(original.reissuedTo) }
      );
    }
    const reason = clean(input.reason, 1000);
    if (!reason) throw fail('Reissue requires a reason.', 'REISSUE_REASON_REQUIRED', 400);
    const actor = mutationActor(input, principal, shopId);
    requireActor(actor);

    const now = new Date().toISOString();
    const reissuedWorkItemId = nextWorkItemId(order);
    const reissued = {
      workItemId: reissuedWorkItemId,
      sourceItemId: original.sourceItemId,
      description: original.description,
      priority: original.priority,
      notes: original.notes,
      packageId: original.packageId,
      packagePolicy: original.packagePolicy,
      // The price the customer saw is carried as the quote for the fresh
      // decision; the original authorization is never copied.
      pricingSnapshot: clone(original.pricingSnapshot),
      authorizationSnapshot: null,
      truthBasis: clone(original.truthBasis),
      reissue: {
        reissuedFrom: { workOrderId, workItemId },
        reason,
        requestId,
        reissuedAt: now,
        actor,
        basedOnLifecycleRevision: Number(job.revision) || 0,
        priorAuthorizationReused: false
      },
      state: AWAITING_AUTHORIZATION,
      stateUpdatedAt: now,
      startedAt: null,
      completedAt: null,
      completionNote: '',
      blockedReason: '',
      executionHistory: [{
        state: AWAITING_AUTHORIZATION,
        event: 'REISSUED',
        at: now,
        note: `Reissued from cancelled ${workOrderId}/${workItemId}: ${reason}`,
        actor
      }]
    };
    reissued.reissueFingerprint = fingerprint(reissueScopePayload(reissued));

    // The original keeps its state, timestamps and history exactly; only the
    // forward link is added so the record shows where the work went.
    order.workItems[itemIndex] = {
      ...original,
      reissuedTo: { workOrderId, workItemId: reissuedWorkItemId, reissuedAt: now }
    };
    order.workItems.push(reissued);
    order.auditTrail = [
      ...(Array.isArray(order.auditTrail) ? order.auditTrail : []),
      {
        event: 'WORK_ITEM_REISSUED',
        at: now,
        requestId,
        reason,
        actor,
        from: { workOrderId, workItemId },
        to: { workOrderId, workItemId: reissuedWorkItemId }
      }
    ];
    order.status = deriveWorkOrderStatus(order.workItems);
    if (!WORK_ORDER_STATES.has(order.status)) throw fail('Derived Work Order state is invalid.', 'INVALID_WORK_ORDER_STATE');
    order.totals = summarizeExecutionTotals(order.workItems);
    order.updatedAt = now;
    order.completedAt = order.status === 'COMPLETED' ? (order.completedAt || now) : null;
    order.cancelledAt = order.status === 'CANCELLED' ? (order.cancelledAt || now) : null;
    assertScopeIntegrity(order);

    const nextOrders = orders.map((existing, index) => index === orderIndex ? order : existing);
    const persisted = await patchJob(jobId, {
      workOrderCenter: { ...(job.workOrderCenter || {}), workOrders: nextOrders }
    }, shopId, { expectedRevision: Number(job?.revision) || 0, requireDurable: true });
    if (!persisted) throw fail('Work item reissue could not be persisted.', 'WORK_ORDER_PERSIST_FAILED');
    return reissueResult(true, order, reissued, persisted);
  });
}

// The reissued line passes the same customer-authorization gate a new line
// does: an explicit AUTHORIZED decision recorded now, after the reissue. The
// cancelled line's authorization is never reused.
async function authorizeReissuedWorkItem(jobId, workOrderId, workItemId, input = {}, shopId = '', principal = null) {
  return withWorkOrderMutationLock(jobId, async () => {
    const requestId = requireRequestId(input);
    const { job, orders, orderIndex } = await loadOrderForMutation(jobId, workOrderId, shopId);

    const prior = findAuthorizationByRequestId(orders, requestId);
    if (prior) {
      if (prior.order.workOrderId !== workOrderId || prior.item.workItemId !== workItemId) {
        throw fail('This requestId was already used to authorize a different work item.', 'WORK_ORDER_IDEMPOTENCY_KEY_REUSED');
      }
      return reissueResult(false, prior.order, prior.item, job);
    }

    if (orderIndex < 0) throw fail('Work Order not found.', 'WORK_ORDER_NOT_FOUND', 404);
    if (job.invoice) {
      throw fail('Work Order execution is locked after the final invoice is created.', 'FINAL_INVOICE_LOCKS_WORK_ORDER');
    }
    requireExpectedRevision(input, job);

    const order = clone(orders[orderIndex]);
    const itemIndex = (order.workItems || []).findIndex(item => item.workItemId === workItemId);
    if (itemIndex < 0) throw fail('Work Order item not found.', 'WORK_ORDER_ITEM_NOT_FOUND', 404);
    const item = order.workItems[itemIndex];
    if (!isReissuedItem(item)) {
      throw fail('Only a reissued work item takes authorization here. Other lines are authorized on their estimate.', 'NOT_A_REISSUED_ITEM');
    }
    if (item.state !== AWAITING_AUTHORIZATION || item.authorizationSnapshot) {
      throw fail(`This reissued item is ${item.state} and is not awaiting authorization.`, 'REISSUE_NOT_AWAITING_AUTHORIZATION');
    }
    const decision = clean(input.decision, 40).toUpperCase();
    if (decision !== 'AUTHORIZED') {
      throw fail('Record the customer decision as AUTHORIZED to release this reissued item for work.', 'CUSTOMER_AUTHORIZATION_REQUIRED', 400);
    }
    const decisionNote = clean(input.decisionNote || input.note, 600);
    if (!decisionNote) {
      throw fail('Describe the customer authorization (who approved, how).', 'AUTHORIZATION_NOTE_REQUIRED', 400);
    }
    const actor = mutationActor(input, principal, shopId);
    requireActor(actor);

    const now = new Date().toISOString();
    if (!(Date.parse(now) >= Date.parse(item.reissue.reissuedAt))) {
      throw fail('Authorization must be recorded after the reissue.', 'AUTHORIZATION_TIMESTAMP_REQUIRED');
    }
    const authorized = {
      ...item,
      authorizationSnapshot: {
        decision: 'AUTHORIZED',
        decisionAt: now,
        decisionNote,
        sourceEstimateDocument: order.sourceEstimate?.documentNumber || null,
        capturedAt: now,
        requestId,
        actor,
        freshAuthorizationForReissue: true
      },
      state: 'READY',
      stateUpdatedAt: now,
      executionHistory: [
        ...(item.executionHistory || []),
        { state: 'READY', event: 'REISSUE_AUTHORIZED', at: now, note: decisionNote, actor }
      ]
    };
    authorized.authorizationFingerprint = fingerprint(reissueAuthorizationPayload(authorized));
    order.workItems[itemIndex] = authorized;
    order.auditTrail = [
      ...(Array.isArray(order.auditTrail) ? order.auditTrail : []),
      { event: 'REISSUED_ITEM_AUTHORIZED', at: now, requestId, actor, workItemId }
    ];
    order.status = deriveWorkOrderStatus(order.workItems);
    if (!WORK_ORDER_STATES.has(order.status)) throw fail('Derived Work Order state is invalid.', 'INVALID_WORK_ORDER_STATE');
    order.totals = summarizeExecutionTotals(order.workItems);
    order.updatedAt = now;
    order.completedAt = order.status === 'COMPLETED' ? (order.completedAt || now) : null;
    order.cancelledAt = order.status === 'CANCELLED' ? (order.cancelledAt || now) : null;
    assertScopeIntegrity(order);

    const nextOrders = orders.map((existing, index) => index === orderIndex ? order : existing);
    const persisted = await patchJob(jobId, {
      workOrderCenter: { ...(job.workOrderCenter || {}), workOrders: nextOrders }
    }, shopId, { expectedRevision: Number(job?.revision) || 0, requireDurable: true });
    if (!persisted) throw fail('Reissue authorization could not be persisted.', 'WORK_ORDER_PERSIST_FAILED');
    return reissueResult(true, order, authorized, persisted);
  });
}

module.exports = {
  WORK_ORDER_SCHEMA_VERSION,
  WORK_ORDER_POLICY,
  WORK_ORDER_STATES,
  WORK_ITEM_STATES,
  PACKAGE_POLICIES,
  workOrders,
  workOrderSummary,
  diagnosticTruthSnapshot,
  summarizeExecutionTotals,
  deriveWorkOrderStatus,
  assertScopeIntegrity,
  authorizedSourceIdentity,
  createWorkOrder,
  getWorkOrder,
  listWorkOrders,
  updateWorkItemState,
  reissueCancelledWorkItem,
  authorizeReissuedWorkItem,
  AWAITING_AUTHORIZATION,
  ALL_WORK_ITEM_STATES,
  withWorkOrderMutationLock
};
