'use strict';

const { createEstimateOnlyJob, getJob, patchJob } = require('./job.lifecycle');
const { assertPersistenceConfigured } = require('../db');
const { assertVerifiedEstimateSnapshot } = require('../core/evidence/verified.estimate.snapshot');
const { createExactCentCodec } = require('./authorized.money');
const { FINAL_INVOICE_TYPE, assertInvoiceIntegrity } = require('./final.work.invoice');

const QUICK_ESTIMATE_TYPE = 'QUICK_ESTIMATE';
const QUICK_ESTIMATE_BASES = new Set(['CUSTOMER_REQUEST', 'PRELIMINARY_INSPECTION', 'VERIFIED_REPAIR']);
const ITEM_DECISIONS = new Set(['PROPOSED', 'AUTHORIZED', 'DEFERRED', 'DECLINED']);
const ITEM_PRIORITIES = new Set(['CRITICAL', 'WARNING', 'ADVISORY', 'ROUTINE']);
const ESTIMATE_STATUSES = new Set([
  'DRAFT', 'PRESENTED', 'PARTIALLY_AUTHORIZED', 'AUTHORIZED', 'DEFERRED', 'DECLINED', 'SUPERSEDED'
]);

const PRELIMINARY_DISCLAIMER = 'This estimate is based on the requested service and information available when it was prepared. It is not a confirmed diagnosis or a statement that the listed repair is required unless a separate verified repair estimate explicitly says so. Final pricing or required work may change after inspection or diagnostic testing. Material changes require customer approval before additional work is performed.';

function clean(value, max = 500) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Convert the canonical decimal representation before rounding; binary
// floating-point multiplication can otherwise lose a half-cent.
function hundredths(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0n;
  const [mantissa, exponent = '0'] = String(n).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = BigInt(whole + fraction);
  const shift = Number(exponent) + 2 - fraction.length;
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (digits + divisor / 2n) / divisor;
}

function fromHundredths(value) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Estimate amount exceeds safe calculation range');
  return Number(value) / 100;
}

function money(value) {
  return fromHundredths(hundredths(value));
}

// Strict at the new-quote input boundary only; historical summaries keep their
// existing projection semantics. Omission gets the declared default; explicit
// null/blank/boolean/array/object, negative, non-finite and invalid text do not.
const DECIMAL_INPUT = /^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
function quoteAmount(value, label, fallback = 0, max = Infinity) {
  if (value === undefined) value = fallback;
  const valid = typeof value === 'number' || (typeof value === 'string' && DECIMAL_INPUT.test(value.trim()));
  const n = valid ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > max) {
    throw new Error(`${label} must be a finite nonnegative decimal${Number.isFinite(max) ? ' no greater than '+max : ''}`);
  }
  return money(n);
}

function normalizeBasis(value) {
  const basis = clean(value, 60).toUpperCase().replace(/[\s-]+/g, '_');
  return QUICK_ESTIMATE_BASES.has(basis) ? basis : 'CUSTOMER_REQUEST';
}

function normalizePriority(value) {
  const raw = clean(value, 40).toUpperCase().replace(/[\s-]+/g, '_');
  if (raw === 'SAFETY' || raw === 'SAFETY_CRITICAL') return 'CRITICAL';
  if (ITEM_PRIORITIES.has(raw)) return raw;
  return 'ROUTINE';
}

function normalizeDecision(value) {
  const raw = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return ITEM_DECISIONS.has(raw) ? raw : null;
}

function quickEstimates(job = {}) {
  return Array.isArray(job.customerEstimateCenter?.quickEstimates)
    ? job.customerEstimateCenter.quickEstimates
    : [];
}

function nextEstimateSequence(job = {}) {
  const sequences = quickEstimates(job)
    .map(estimate => Number(String(estimate.estimateId || '').match(/^QE-(\d+)$/)?.[1]))
    .filter(Number.isFinite);
  return (sequences.length ? Math.max(...sequences) : 0) + 1;
}

function documentNumber(estimateId, revision) {
  return `${estimateId}-R${revision}`;
}

function normalizeWorkItem(item = {}, index = 0, defaults = {}) {
  const description = clean(item.description || item.service || item.name, 600);
  if (!description) throw new Error(`Work item ${index + 1} requires a description`);

  const label = field => `Work item ${index + 1} ${field}`;
  const laborHours = quoteAmount(item.laborHours, label('laborHours'));
  // PR-E: no invented labor rate and no silent $0 labor. Hours with no shop
  // rate (on the line or the estimate) cannot be priced, so no total is made.
  const rateInput = item.laborRate !== undefined ? item.laborRate : defaults.laborRate;
  if (rateInput === undefined && laborHours > 0) {
    throw new Error(`${label('laborRate')} is required: labor is not priced until the shop sets a rate`);
  }
  const laborRate = quoteAmount(rateInput, label('laborRate'));
  const partsCost = quoteAmount(item.partsCost, label('partsCost'));
  const shopSupplies = quoteAmount(item.shopSupplies, label('shopSupplies'));
  const taxRate = quoteAmount(item.taxRate, label('taxRate'), defaults.taxRate, 100);
  const laborCents = (hundredths(laborHours) * hundredths(laborRate) + 50n) / 100n;
  const subtotalCents = hundredths(partsCost) + laborCents + hundredths(shopSupplies);
  const taxCents = (subtotalCents * hundredths(taxRate) + 5000n) / 10000n;
  const laborCost = fromHundredths(laborCents);
  const tax = fromHundredths(taxCents);
  const estimatedTotal = fromHundredths(subtotalCents + taxCents);

  return {
    itemId: clean(item.itemId, 80) || `LI-${String(index + 1).padStart(3, '0')}`,
    description,
    priority: normalizePriority(item.priority),
    notes: clean(item.notes, 800),
    partsCost,
    laborHours,
    laborRate,
    laborCost,
    shopSupplies,
    taxRate,
    tax,
    estimatedTotal,
    // A new quote or revision always starts unapproved. Customer decisions from
    // an older price must never silently carry onto a changed document.
    decision: 'PROPOSED',
    decisionAt: null,
    decisionNote: ''
  };
}

function totalsForItems(items = []) {
  const totals = items.reduce((acc, item) => {
    acc.parts += hundredths(item.partsCost);
    acc.labor += hundredths(item.laborCost);
    acc.shopSupplies += hundredths(item.shopSupplies);
    acc.tax += hundredths(item.tax);
    acc.identified += hundredths(item.estimatedTotal);
    if (item.decision === 'AUTHORIZED') acc.authorized += hundredths(item.estimatedTotal);
    if (item.decision === 'DEFERRED') acc.deferred += hundredths(item.estimatedTotal);
    if (item.decision === 'DECLINED') acc.declined += hundredths(item.estimatedTotal);
    return acc;
  }, { parts: 0n, labor: 0n, shopSupplies: 0n, tax: 0n, identified: 0n, authorized: 0n, deferred: 0n, declined: 0n });

  return Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, fromHundredths(value)]));
}

function statusFromDecisions(items = [], fallback = 'PRESENTED') {
  if (!items.length) return fallback;
  const counts = items.reduce((acc, item) => {
    acc[item.decision] = (acc[item.decision] || 0) + 1;
    return acc;
  }, {});
  if (counts.AUTHORIZED === items.length) return 'AUTHORIZED';
  if ((counts.AUTHORIZED || 0) > 0) return 'PARTIALLY_AUTHORIZED';
  if (counts.DECLINED === items.length) return 'DECLINED';
  if ((counts.DEFERRED || 0) > 0) return 'DEFERRED';
  return fallback;
}

function buildQuickEstimate(job, input = {}, options = {}) {
  const laborRate = input.laborRate === undefined ? undefined : quoteAmount(input.laborRate, 'laborRate');
  const taxRate = quoteAmount(input.taxRate, 'taxRate', 0, 100);
  const rawItems = Array.isArray(input.workItems) ? input.workItems : [];
  if (!rawItems.length) throw new Error('Quick estimate requires at least one work item');
  if (rawItems.length > 30) throw new Error('Quick estimate supports up to 30 work items');

  const workItems = rawItems.map((item, index) => normalizeWorkItem(item, index, { laborRate, taxRate }));
  return buildQuickEstimateDocument(job, input, workItems, options);
}

// Internal document assembly accepts only server-normalized lines. Public
// Quick Estimate and revision inputs still go through normalizeWorkItem.
function buildQuickEstimateDocument(job, input, workItems, options = {}) {
  const now = new Date().toISOString();
  const estimateId = options.estimateId || `QE-${String(nextEstimateSequence(job)).padStart(3, '0')}`;
  const revision = Number(options.revision || 1);
  const itemIds = new Set();
  for (const item of workItems) {
    if (itemIds.has(item.itemId)) throw new Error(`Duplicate work item id: ${item.itemId}`);
    itemIds.add(item.itemId);
  }
  const totals = totalsForItems(workItems);

  return {
    type: QUICK_ESTIMATE_TYPE,
    estimateId,
    revision,
    documentNumber: documentNumber(estimateId, revision),
    lifecycleNumber: job.jobId,
    basis: normalizeBasis(input.basis),
    title: clean(input.title || input.requestedService || 'Preliminary customer estimate', 300),
    status: 'DRAFT',
    disclaimer: PRELIMINARY_DISCLAIMER,
    customer: { ...(job.customer || {}) },
    vehicle: { ...(job.vehicle || {}) },
    workItems,
    totals,
    createdAt: now,
    updatedAt: now,
    presentedAt: null,
    supersededAt: null,
    supersededBy: null
  };
}

function findEstimateRevision(job, estimateId, revision) {
  return quickEstimates(job).find(estimate =>
    estimate.estimateId === estimateId && Number(estimate.revision) === Number(revision)
  ) || null;
}

function estimateHasWorkOrder(job = {}, estimate = {}) {
  return (job.workOrderCenter?.workOrders || []).some(order =>
    order.sourceEstimate?.estimateId === estimate.estimateId
      && Number(order.sourceEstimate?.revision) === Number(estimate.revision)
  );
}

function latestEstimate(job, estimateId) {
  return quickEstimates(job)
    .filter(estimate => estimate.estimateId === estimateId)
    .sort((a, b) => Number(b.revision) - Number(a.revision))[0] || null;
}

async function createEstimateOnlyLifecycleResult(input = {}, shopId = '') {
  return createEstimateOnlyJob(input, shopId);
}

async function createEstimateOnlyLifecycle(input = {}, shopId = '') {
  // Preserve the service's job-returning contract for existing callers.
  return (await createEstimateOnlyLifecycleResult(input, shopId)).job;
}

async function createQuickEstimate(jobId, input = {}, shopId = '') {
  const job = await getJob(jobId, shopId, { strict: true }); // S9: outage throws, not null
  if (!job) return null;
  if (normalizeBasis(input.basis) === 'VERIFIED_REPAIR') {
    throw new Error('Use the canonical verified estimate handoff for VERIFIED_REPAIR.');
  }
  const estimate = buildQuickEstimate(job, input);
  await patchJob(jobId, {
    customerEstimateCenter: {
      ...(job.customerEstimateCenter || {}),
      quickEstimates: [...quickEstimates(job), estimate]
    }
  }, shopId, { expectedRevision: Number(job?.revision) || 0 });
  return estimate;
}

function invalidVerifiedPricing() {
  return new Error('Verified estimate pricing snapshot is inconsistent or contains an invalid monetary value.');
}
const { toCents: verifiedCents, fromCents: fromVerifiedCents } = createExactCentCodec(invalidVerifiedPricing);

function verifiedHandoffPricing(snapshot) {
  const labor = snapshot.repairResolution?.labor;
  const laborHours = labor?.hours;
  if (typeof laborHours !== 'number' || !Number.isFinite(laborHours) ||
      laborHours < 0 || laborHours > 40 || laborHours !== snapshot.estimatedHours) {
    throw invalidVerifiedPricing();
  }
  const rate = verifiedCents(labor.hourlyRate);
  const parts = verifiedCents(snapshot.partsCost);
  const laborCost = verifiedCents(snapshot.laborCost);
  const total = verifiedCents(snapshot.total);
  if (parts !== verifiedCents(snapshot.repairResolution?.partsTotal) || total !== parts + laborCost) {
    throw invalidVerifiedPricing();
  }
  // A canonical verified estimate already includes its labor adjustments.
  // Carry its monetary amounts forward, rather than multiplying base hours
  // and rate again. This handoff does not invent a tax or additional charge.
  return {
    partsCost: fromVerifiedCents(parts),
    laborHours,
    laborRate: fromVerifiedCents(rate),
    laborCost: fromVerifiedCents(laborCost),
    shopSupplies: 0,
    taxRate: 0,
    tax: 0,
    estimatedTotal: fromVerifiedCents(total)
  };
}

// The persisted verified snapshot is the sole authority for this line.
// A document-only revision can reissue it, never reprice or widen its scope.
function buildVerifiedHandoffDocument(job, snapshot, options = {}) {
  const resolution = snapshot.repairResolution || {};
  const operation = resolution.operations?.[0];
  const description = clean(operation?.description || operation?.cause || snapshot.diagnosis || 'Verified repair', 600);
  if (!description) throw new Error('Work item 1 requires a description');
  const pricing = verifiedHandoffPricing(snapshot);
  const rust = snapshot.rustAdjustment;
  const laborNote = rust?.applied === true && typeof rust.multiplier === 'number' &&
    Number.isFinite(rust.multiplier) && rust.multiplier > 1
    ? ` Recorded rust adjustment multiplier ${rust.multiplier}; verified labor total preserved.`
    : ' Verified labor total preserved as recorded.';
  const estimate = buildQuickEstimateDocument(job, {
    basis: 'VERIFIED_REPAIR',
    title: options.title ?? 'Verified repair — customer authorization'
  }, [{
    itemId: 'LI-001',
    description,
    priority: snapshot.priority === 'high' ? 'CRITICAL' : snapshot.priority === 'medium' ? 'WARNING' : 'ROUTINE',
    notes: `Verified diagnostic scope. VERIFIED_CASE ${snapshot.verifiedCaseFingerprint}.${laborNote}`,
    ...pricing,
    decision: 'PROPOSED',
    decisionAt: null,
    decisionNote: ''
  }], options);
  estimate.sourceVerifiedEstimateFingerprint = snapshot.fingerprint;
  estimate.verifiedCaseFingerprint = snapshot.verifiedCaseFingerprint;
  estimate.repairResolutionFingerprint = snapshot.repairResolutionFingerprint;
  estimate.disclaimer = 'This customer authorization document is derived from the persisted verified repair estimate. The persisted verified prices, including recorded labor adjustments, are preserved; this handoff adds no tax or fees. Customer authorization approves the listed repair scope and price; it does not alter the underlying diagnostic evidence or VERIFIED_CASE.';
  return estimate;
}

async function handoffVerifiedEstimate(jobId, shopId = '') {
  const job = await getJob(jobId, shopId, { strict: true }); // S9: outage throws, not null
  if (!job) return null;
  if (!job.estimate || !job.verifiedCase) throw new Error('Verified repair estimate is required before customer authorization handoff');

  const snapshot = assertVerifiedEstimateSnapshot(job.estimate, job);
  const existing = quickEstimates(job).filter(estimate =>
    estimate.basis === 'VERIFIED_REPAIR' && estimate.sourceVerifiedEstimateFingerprint === snapshot.fingerprint
  ).sort((a, b) => Number(b.revision) - Number(a.revision))[0];
  if (existing) return { created: false, estimate: existing };
  const estimate = buildVerifiedHandoffDocument(job, snapshot);

  await patchJob(jobId, {
    customerEstimateCenter: {
      ...(job.customerEstimateCenter || {}),
      quickEstimates: [...quickEstimates(job), estimate]
    }
  }, shopId, { expectedRevision: Number(job?.revision) || 0 });
  return { created: true, estimate };
}

function isVerifiedEstimateFamily(job, estimateId) {
  return quickEstimates(job).some(estimate => estimate.estimateId === estimateId &&
    (estimate.basis === 'VERIFIED_REPAIR' || estimate.sourceVerifiedEstimateFingerprint));
}

function verifiedDocumentRevision(job, previous, input, revision) {
  // Do not reinterpret edits as new canonical pricing or silently demote a
  // verified quote into a preliminary one. Route changed work through a new
  // verified estimate or a separate preliminary/customer-request quote.
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['title', 'baseRevision'].includes(key))) {
    throw new Error('Verified repair revisions can change only the document title. Reprice in the verified estimate flow; quote additional work separately.');
  }
  if (input.title !== undefined && (typeof input.title !== 'string' || !clean(input.title, 300))) {
    throw new Error('Verified repair revision requires a non-blank title when supplied.');
  }
  if (job.invoice || (job.workOrderCenter?.workOrders || []).some(order =>
    order.sourceEstimate?.estimateId === previous.estimateId)) {
    throw new Error('Verified repair revision is locked once a Work Order or Final Invoice exists.');
  }
  const snapshot = assertVerifiedEstimateSnapshot(job.estimate, job);
  const estimate = buildVerifiedHandoffDocument(job, snapshot, {
    estimateId: previous.estimateId, revision, title: input.title ?? previous.title
  });
  if (previous.basis !== estimate.basis ||
      previous.sourceVerifiedEstimateFingerprint !== estimate.sourceVerifiedEstimateFingerprint ||
      previous.verifiedCaseFingerprint !== estimate.verifiedCaseFingerprint ||
      previous.repairResolutionFingerprint !== estimate.repairResolutionFingerprint) {
    throw new Error('Verified repair revision source is missing or changed; use the current verified estimate handoff.');
  }
  const line = estimate.workItems[0];
  const prior = previous.workItems?.[0];
  const decisionFields = new Set(['decision', 'decisionAt', 'decisionNote']);
  if (!Array.isArray(previous.workItems) || previous.workItems.length !== 1 ||
      !prior || Object.entries(line).some(([key, value]) => !decisionFields.has(key) && prior[key] !== value) ||
      Object.entries(totalsForItems(previous.workItems)).some(([key, value]) => previous.totals?.[key] !== value)) {
    throw new Error('Verified repair revision requires historical scope and pricing reconciliation before reissue.');
  }
  return estimate;
}

// Existing item IDs represent line identity, not the array position. Reserve
// IDs from every revision of this estimate, including removed lines; an
// omitted ID creates a new line and can never alias a surviving/retired one.
function revisionItems(job, previous, input) {
  if (input.workItems !== undefined && !Array.isArray(input.workItems)) {
    throw new Error('Revision workItems must be an array');
  }
  const source = input.workItems?.length ? input.workItems : previous.workItems;
  if (!Array.isArray(source) || !source.length || source.length > 30) {
    throw new Error('Quick estimate revision requires 1–30 work items');
  }
  const current = new Map();
  for (const item of previous.workItems || []) {
    const id = item?.itemId;
    if (typeof id !== 'string' || !id || id !== clean(id, 80) || current.has(id)) {
      throw new Error('Source revision contains invalid or ambiguous work-item IDs');
    }
    current.set(id, item);
  }
  const historicalIds = new Set(quickEstimates(job)
    .filter(estimate => estimate.estimateId === previous.estimateId)
    .flatMap(estimate => (estimate.workItems || []).map(item => clean(item.itemId, 80)))
    .filter(Boolean));
  const explicit = new Set();
  for (const item of source) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid revision work item');
    if (item.itemId === undefined) continue;
    const id = item.itemId;
    if (typeof id !== 'string' || !id || id !== clean(id, 80)) {
      throw new Error('Revision itemId must be a non-blank string of at most 80 characters');
    }
    if (explicit.has(id)) throw new Error(`Duplicate work item id: ${id}`);
    if (historicalIds.has(id) && !current.has(id)) throw new Error(`Retired work item ID cannot be reused: ${id}`);
    explicit.add(id);
  }
  const used = new Set([...historicalIds, ...explicit]);
  let sequence = 1;
  return source.map(item => {
    let id = item.itemId;
    if (id === undefined) {
      do { id = `LI-${String(sequence++).padStart(3, '0')}`; } while (used.has(id));
      used.add(id);
    }
    const prior = current.get(id);
    return {
      ...item,
      itemId: id,
      // Explicit line or document defaults still apply as supplied; absent
      // rates on a retained line must not silently become zero.
      ...(prior && item.laborRate === undefined && input.laborRate === undefined ? { laborRate: prior.laborRate } : {}),
      ...(prior && item.taxRate === undefined && input.taxRate === undefined ? { taxRate: prior.taxRate } : {})
    };
  });
}

async function reviseQuickEstimate(jobId, estimateId, input = {}, shopId = '') {
  const job = await getJob(jobId, shopId, { fresh: true });
  if (!job) return null;
  const previous = latestEstimate(job, estimateId);
  if (!previous) throw new Error('Quick estimate not found');
  if (previous.status === 'SUPERSEDED') throw new Error('Cannot revise a superseded estimate revision directly');

  // Older clients may omit this field. Estimate Center binds edits to the
  // exact loaded revision so a stale tab cannot revise a newer document.
  if (input.baseRevision !== undefined &&
      (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 1 || input.baseRevision !== Number(previous.revision))) {
    const error = new Error('Estimate revision changed; reload the latest revision before saving.');
    error.code = 'ESTIMATE_REVISION_CONFLICT';
    throw error;
  }
  const revision = Number(previous.revision) + 1;
  let estimate;
  if (isVerifiedEstimateFamily(job, estimateId)) {
    estimate = verifiedDocumentRevision(job, previous, input, revision);
  } else {
    if (normalizeBasis(input.basis ?? previous.basis) === 'VERIFIED_REPAIR') {
      throw new Error('Use the canonical verified estimate handoff for VERIFIED_REPAIR.');
    }
    const sourceItems = revisionItems(job, previous, input);
    estimate = buildQuickEstimate(job, {
      basis: input.basis ?? previous.basis,
      title: input.title ?? previous.title,
      laborRate: input.laborRate,
      taxRate: input.taxRate,
      workItems: sourceItems
    }, { estimateId, revision });
  }

  const now = new Date().toISOString();
  const versions = quickEstimates(job).map(version => {
    if (version.estimateId === previous.estimateId && Number(version.revision) === Number(previous.revision)) {
      return { ...version, status: 'SUPERSEDED', supersededAt: now, supersededBy: estimate.documentNumber, updatedAt: now };
    }
    return version;
  });

  await patchJob(jobId, {
    customerEstimateCenter: {
      ...(job.customerEstimateCenter || {}),
      quickEstimates: [...versions, estimate]
    }
  }, shopId, { expectedRevision: Number(job?.revision) || 0 });
  return estimate;
}

async function presentQuickEstimate(jobId, estimateId, revision, shopId = '') {
  const job = await getJob(jobId, shopId, { strict: true }); // S9: outage throws, not null
  if (!job) return null;
  const target = findEstimateRevision(job, estimateId, revision);
  if (!target) throw new Error('Quick estimate revision not found');
  if (target.status === 'SUPERSEDED') throw new Error('Superseded estimate revisions are read-only');

  const now = new Date().toISOString();
  let updatedEstimate;
  const versions = quickEstimates(job).map(version => {
    if (version.estimateId === estimateId && Number(version.revision) === Number(revision)) {
      updatedEstimate = {
        ...version,
        status: statusFromDecisions(version.workItems, 'PRESENTED'),
        presentedAt: version.presentedAt || now,
        updatedAt: now
      };
      return updatedEstimate;
    }
    return version;
  });

  await patchJob(jobId, { customerEstimateCenter: { ...(job.customerEstimateCenter || {}), quickEstimates: versions } }, shopId, { expectedRevision: Number(job?.revision) || 0 });
  return updatedEstimate;
}

function validateDecisionBatch(target, decisions) {
  if (!Array.isArray(decisions) || !decisions.length) {
    throw new Error('At least one work-item decision is required');
  }
  const byId = new Map();
  for (const item of target.workItems || []) {
    const id = item?.itemId;
    if (typeof id !== 'string' || !id || id !== clean(id, 80) || byId.has(id)) {
      throw new Error('Estimate revision contains invalid or ambiguous work-item IDs');
    }
    byId.set(id, item);
  }
  const requested = new Map();
  for (const entry of decisions) {
    const id = typeof entry?.itemId === 'string' ? entry.itemId.replace(/\s+/g, ' ').trim() : '';
    if (!id || id.length > 80) throw new Error('Decision requires a non-blank work-item ID of at most 80 characters');
    if (!byId.has(id)) throw new Error(`Unknown work-item ID on this estimate revision: ${id}`);
    if (requested.has(id)) throw new Error(`Duplicate work-item decision: ${id}`);
    const decision = normalizeDecision(entry.decision);
    if (!decision) throw new Error(`Invalid decision for ${id}`);
    const note = entry.note ?? entry.decisionNote ?? '';
    if (typeof note !== 'string') throw new Error(`Invalid decision note for ${id}`);
    requested.set(id, { decision, decisionNote: clean(note, 600) });
  }
  return requested;
}

// The route consumes the applied list, without storing response-only fields
// on the estimate. A repeat is read-only, not a new customer decision.
async function recordCustomerDecisionBatch(jobId, estimateId, revision, decisions = [], shopId = '') {
  assertPersistenceConfigured();
  const job = await getJob(jobId, shopId, { fresh: true });
  if (!job) return null;
  if (!Number.isSafeInteger(Number(revision)) || Number(revision) < 1) throw new Error('Invalid estimate revision');
  const matches = quickEstimates(job).filter(estimate =>
    estimate.estimateId === estimateId && Number(estimate.revision) === Number(revision)
  );
  if (matches.length !== 1) throw new Error('Quick estimate revision not found or ambiguous');
  const target = matches[0];
  if (target.status === 'SUPERSEDED' || latestEstimate(job, estimateId) !== target) {
    throw new Error('Superseded estimate revisions are read-only');
  }
  if (estimateHasWorkOrder(job, target)) {
    const error = new Error('Customer decisions on an estimate revision are locked after a Work Order is created. Added or changed work requires a new estimate revision and fresh customer authorization.');
    error.code = 'WORK_ORDER_LOCKS_SOURCE_AUTHORIZATION';
    throw error;
  }

  // Reject the entire batch before deriving any financial or history changes.
  const requests = validateDecisionBatch(target, decisions);
  const now = new Date().toISOString();
  const applied = new Map();
  const workItems = target.workItems.map(item => {
    const requested = requests.get(item.itemId);
    if (!requested) return item;
    const previous = {
      decision: item.decision,
      decisionAt: item.decisionAt ?? null,
      decisionNote: item.decisionNote ?? ''
    };
    const decisionChanged = requested.decision !== previous.decision;
    const changed = decisionChanged || requested.decisionNote !== previous.decisionNote;
    // Editing a note does not create a fresh authorization timestamp. A
    // PROPOSED line carries no customer decision, including on revocation.
    const current = changed ? {
      ...requested,
      decisionAt: decisionChanged
        ? (requested.decision === 'PROPOSED' ? null : now)
        : previous.decisionAt
    } : previous;
    applied.set(item.itemId, { itemId: item.itemId, ...current, changed });
    if (!changed) return item;
    if (item.decisionHistory != null && !Array.isArray(item.decisionHistory)) {
      throw new Error(`Invalid existing decision history for ${item.itemId}`);
    }
    return {
      ...item,
      ...current,
      decisionHistory: [...(item.decisionHistory || []), { recordedAt: now, previous, current }]
    };
  });
  // Explicit response order is the request order, with original timestamps
  // for no-op rows. A batch of no-ops consumes no job revision.
  const appliedDecisions = [...requests.keys()].map(id => applied.get(id));
  if (!appliedDecisions.some(item => item.changed)) {
    return { estimate: target, appliedDecisions };
  }

  const totals = totalsForItems(workItems);
  const status = statusFromDecisions(workItems, target.presentedAt ? 'PRESENTED' : 'DRAFT');
  const hasCustomerDecision = workItems.some(item => item.decision !== 'PROPOSED');
  const updatedEstimate = {
    ...target,
    workItems,
    totals,
    status,
    presentedAt: target.presentedAt || (hasCustomerDecision ? now : null),
    updatedAt: now
  };
  const versions = quickEstimates(job).map(version => version === target ? updatedEstimate : version);
  const updated = await patchJob(jobId, { customerEstimateCenter: { ...(job.customerEstimateCenter || {}), quickEstimates: versions } }, shopId, {
    expectedRevision: Number(job?.revision) || 0, requireDurable: true
  });
  if (!updated) throw new Error('Customer decisions could not be persisted');
  return { estimate: updatedEstimate, appliedDecisions };
}

// Preserve the service contract for callers that only need the estimate.
async function recordCustomerDecisions(jobId, estimateId, revision, decisions, shopId) {
  const result = await recordCustomerDecisionBatch(jobId, estimateId, revision, decisions, shopId);
  return result?.estimate || null;
}

function verifiedEstimateSummary(job = {}) {
  if (!job.estimate) return null;
  return {
    type: 'VERIFIED_REPAIR_ESTIMATE',
    lifecycleNumber: job.jobId,
    documentNumber: `VE-${job.jobId}`,
    status: 'VERIFIED_REPAIR_ESTIMATE',
    total: money(job.estimate.total),
    fingerprint: job.estimate.fingerprint || null,
    verifiedCaseFingerprint: job.estimate.verifiedCaseFingerprint || job.estimate?.evidence?.verifiedCaseFingerprint || null,
    createdAt: job.estimate.createdAt || job.estimate.snapshotAt || null
  };
}

function invoiceSummary(job = {}) {
  if (!job.invoice) return null;
  const invoice = job.invoice;
  return {
    type: invoice.type || 'INVOICE',
    status: invoice.status || null,
    lifecycleNumber: job.jobId,
    documentNumber: invoice.documentNumber || invoice.invoiceNumber || job.jobId,
    policy: invoice.policy || null,
    total: money(invoice.total ?? invoice.grandTotal ?? invoice.totals?.total),
    totals: invoice.totals || null,
    lineItems: Array.isArray(invoice.lineItems) ? JSON.parse(JSON.stringify(invoice.lineItems)) : [],
    sourceWorkOrders: Array.isArray(invoice.sourceWorkOrders) ? JSON.parse(JSON.stringify(invoice.sourceWorkOrders)) : [],
    invoiceFingerprint: invoice.invoiceFingerprint || invoice.fingerprint || null,
    createdAt: invoice.createdAt || invoice.finalizedAt || null,
    finalizedAt: invoice.finalizedAt || null
  };
}

function estimateCenterSummary(job = {}) {
  // Project the persisted restriction only; commercial states are never a
  // safe-to-drive decision. Do not expose free-form diagnostic warning text.
  const result = job.diagnosis?.result;
  const safetyDisposition = result?.driveDisposition === 'DO_NOT_DRIVE' ||
    result?.safetyTriage === 'DETERMINISTIC' ? 'DO_NOT_DRIVE' : 'NO_RECORDED_HOLD';
  // A corrupt Final Invoice must not become printable merely through the
  // summary route. Keep the lifecycle and its safety restriction visible.
  let invoice = null;
  let invoiceIntegrityError = null;
  try {
    if (job.invoice?.type === FINAL_INVOICE_TYPE) assertInvoiceIntegrity(job.invoice, job.jobId);
    invoice = invoiceSummary(job);
  } catch (error) {
    if (error?.code !== 'FINAL_INVOICE_INTEGRITY_FAILED') throw error;
    invoiceIntegrityError = error.code;
  }
  return {
    lifecycleNumber: job.jobId,
    jobStatus: job.status,
    safetyDisposition,
    relationship: job.relationship || null,
    customer: job.customer || {},
    vehicle: job.vehicle || {},
    quickEstimates: [...quickEstimates(job)].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
    verifiedEstimate: verifiedEstimateSummary(job),
    invoice,
    ...(invoiceIntegrityError ? { invoiceIntegrityError } : {})
  };
}

module.exports = {
  PRELIMINARY_DISCLAIMER,
  QUICK_ESTIMATE_TYPE,
  QUICK_ESTIMATE_BASES,
  ITEM_DECISIONS,
  ITEM_PRIORITIES,
  ESTIMATE_STATUSES,
  buildQuickEstimate,
  totalsForItems,
  statusFromDecisions,
  createEstimateOnlyLifecycle,
  createEstimateOnlyLifecycleResult,
  createQuickEstimate,
  handoffVerifiedEstimate,
  reviseQuickEstimate,
  presentQuickEstimate,
  recordCustomerDecisions,
  recordCustomerDecisionBatch,
  estimateCenterSummary,
  quickEstimates,
  latestEstimate,
  estimateHasWorkOrder
};
