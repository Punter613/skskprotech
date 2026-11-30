'use strict';

const { createJob, getJob, patchJob } = require('./job.lifecycle');
const { assertVerifiedEstimateSnapshot } = require('../core/evidence/verified.estimate.snapshot');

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

function count(value) {
  return money(value);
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
  const raw = clean(value, 40).toUpperCase().replace(/[\s-]+/g, '_');
  return ITEM_DECISIONS.has(raw) ? raw : 'PROPOSED';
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

  const laborRate = money(item.laborRate ?? defaults.laborRate);
  const laborHours = count(item.laborHours ?? 0);
  const partsCost = money(item.partsCost ?? 0);
  const shopSupplies = money(item.shopSupplies ?? 0);
  const taxRate = Math.min(100, count(item.taxRate ?? defaults.taxRate));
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
  const now = new Date().toISOString();
  const estimateId = options.estimateId || `QE-${String(nextEstimateSequence(job)).padStart(3, '0')}`;
  const revision = Number(options.revision || 1);
  const laborRate = money(input.laborRate ?? 0);
  const taxRate = Math.min(100, count(input.taxRate ?? 0));
  const rawItems = Array.isArray(input.workItems) ? input.workItems : [];
  if (!rawItems.length) throw new Error('Quick estimate requires at least one work item');
  if (rawItems.length > 30) throw new Error('Quick estimate supports up to 30 work items');

  const workItems = rawItems.map((item, index) => normalizeWorkItem(item, index, { laborRate, taxRate }));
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

async function createEstimateOnlyLifecycle(input = {}, shopId = '') {
  // The estimate-only endpoint always creates a fresh lifecycle. Ignore any
  // request-body jobId so a caller cannot overwrite an existing persisted job.
  let job = await createJob({ ...input, jobId: undefined }, shopId);
  job = await patchJob(job.jobId, {
    intake: {
      ...(job.intake || {}),
      estimateOnly: true,
      requestedService: clean(input.requestedService || input.title, 600)
    }
  }, shopId, { expectedRevision: Number(job?.revision) || 0 });
  return job;
}

async function createQuickEstimate(jobId, input = {}, shopId = '') {
  const job = await getJob(jobId, shopId);
  if (!job) return null;
  const estimate = buildQuickEstimate(job, input);
  await patchJob(jobId, {
    customerEstimateCenter: {
      ...(job.customerEstimateCenter || {}),
      quickEstimates: [...quickEstimates(job), estimate]
    }
  }, shopId, { expectedRevision: Number(job?.revision) || 0 });
  return estimate;
}

async function handoffVerifiedEstimate(jobId, shopId = '') {
  const job = await getJob(jobId, shopId);
  if (!job) return null;
  if (!job.estimate || !job.verifiedCase) throw new Error('Verified repair estimate is required before customer authorization handoff');

  const snapshot = assertVerifiedEstimateSnapshot(job.estimate, job);
  const sourceFingerprint = snapshot.fingerprint;
  const existing = quickEstimates(job).find(estimate =>
    estimate.basis === 'VERIFIED_REPAIR' && estimate.sourceVerifiedEstimateFingerprint === sourceFingerprint
  );
  if (existing) return { created: false, estimate: existing };

  const resolution = snapshot.repairResolution || {};
  const operation = resolution.operations?.[0];
  const description = clean(operation?.description || operation?.cause || snapshot.diagnosis || 'Verified repair', 600);
  const estimate = buildQuickEstimate(job, {
    basis: 'VERIFIED_REPAIR',
    title: 'Verified repair — customer authorization',
    laborRate: resolution.labor?.hourlyRate || 0,
    taxRate: 0,
    workItems: [{
      itemId: 'LI-001',
      description,
      priority: snapshot.priority === 'high' ? 'CRITICAL' : snapshot.priority === 'medium' ? 'WARNING' : 'ROUTINE',
      partsCost: snapshot.partsCost,
      laborHours: resolution.labor?.hours || snapshot.estimatedHours || 0,
      laborRate: resolution.labor?.hourlyRate || 0,
      notes: `Verified diagnostic scope. VERIFIED_CASE ${snapshot.verifiedCaseFingerprint}.`
    }]
  });
  estimate.sourceVerifiedEstimateFingerprint = sourceFingerprint;
  estimate.verifiedCaseFingerprint = snapshot.verifiedCaseFingerprint;
  estimate.repairResolutionFingerprint = snapshot.repairResolutionFingerprint;
  estimate.disclaimer = 'This customer authorization document is derived from the persisted verified repair estimate. Customer authorization approves the listed repair scope and price; it does not alter the underlying diagnostic evidence or VERIFIED_CASE.';

  await patchJob(jobId, {
    customerEstimateCenter: {
      ...(job.customerEstimateCenter || {}),
      quickEstimates: [...quickEstimates(job), estimate]
    }
  }, shopId, { expectedRevision: Number(job?.revision) || 0 });
  return { created: true, estimate };
}

async function reviseQuickEstimate(jobId, estimateId, input = {}, shopId = '') {
  const job = await getJob(jobId, shopId);
  if (!job) return null;
  const previous = latestEstimate(job, estimateId);
  if (!previous) throw new Error('Quick estimate not found');
  if (previous.status === 'SUPERSEDED') throw new Error('Cannot revise a superseded estimate revision directly');

  const revision = Number(previous.revision) + 1;
  const sourceItems = input.workItems?.length ? input.workItems : previous.workItems;
  const estimate = buildQuickEstimate(job, {
    basis: input.basis ?? previous.basis,
    title: input.title ?? previous.title,
    laborRate: input.laborRate,
    taxRate: input.taxRate,
    workItems: sourceItems
  }, { estimateId, revision });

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
  const job = await getJob(jobId, shopId);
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

async function recordCustomerDecisions(jobId, estimateId, revision, decisions = [], shopId = '') {
  const job = await getJob(jobId, shopId);
  if (!job) return null;
  const target = findEstimateRevision(job, estimateId, revision);
  if (!target) throw new Error('Quick estimate revision not found');
  if (target.status === 'SUPERSEDED') throw new Error('Superseded estimate revisions are read-only');
  if (estimateHasWorkOrder(job, target)) {
    const error = new Error('Customer decisions on an estimate revision are locked after a Work Order is created. Added or changed work requires a new estimate revision and fresh customer authorization.');
    error.code = 'WORK_ORDER_LOCKS_SOURCE_AUTHORIZATION';
    throw error;
  }

  const decisionMap = new Map((Array.isArray(decisions) ? decisions : []).map(entry => [clean(entry.itemId, 80), entry]));
  if (!decisionMap.size) throw new Error('At least one work-item decision is required');

  const now = new Date().toISOString();
  const workItems = target.workItems.map(item => {
    const requested = decisionMap.get(item.itemId);
    if (!requested) return item;
    const decision = normalizeDecision(requested.decision);
    if (decision === 'PROPOSED' && clean(requested.decision, 40).toUpperCase() !== 'PROPOSED') {
      throw new Error(`Invalid decision for ${item.itemId}`);
    }
    return {
      ...item,
      decision,
      decisionAt: now,
      decisionNote: clean(requested.note || requested.decisionNote, 600)
    };
  });
  const totals = totalsForItems(workItems);
  const status = statusFromDecisions(workItems, target.presentedAt ? 'PRESENTED' : 'DRAFT');
  const hasCustomerDecision = workItems.some(item => item.decision !== 'PROPOSED');
  let updatedEstimate;
  const versions = quickEstimates(job).map(version => {
    if (version.estimateId === estimateId && Number(version.revision) === Number(revision)) {
      updatedEstimate = {
        ...version,
        workItems,
        totals,
        status,
        presentedAt: version.presentedAt || (hasCustomerDecision ? now : null),
        updatedAt: now
      };
      return updatedEstimate;
    }
    return version;
  });

  await patchJob(jobId, { customerEstimateCenter: { ...(job.customerEstimateCenter || {}), quickEstimates: versions } }, shopId, { expectedRevision: Number(job?.revision) || 0 });
  return updatedEstimate;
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
  return {
    lifecycleNumber: job.jobId,
    jobStatus: job.status,
    relationship: job.relationship || null,
    customer: job.customer || {},
    vehicle: job.vehicle || {},
    quickEstimates: [...quickEstimates(job)].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
    verifiedEstimate: verifiedEstimateSummary(job),
    invoice: invoiceSummary(job)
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
  createQuickEstimate,
  handoffVerifiedEstimate,
  reviseQuickEstimate,
  presentQuickEstimate,
  recordCustomerDecisions,
  estimateCenterSummary,
  quickEstimates,
  latestEstimate,
  estimateHasWorkOrder
};
