'use strict';

const { supabase } = require('../db');
const { getJob, invalidateJobCache } = require('./job.lifecycle');

function memoryStore() {
  global.__jobOutcomeEvents = global.__jobOutcomeEvents || {};
  return global.__jobOutcomeEvents;
}

// Mirrors job.lifecycle.js's own in-memory job store so dev/test runs
// without Supabase configured still exercise the real status transition,
// not just the event insert.
function memoryJobs() {
  global.__jobs = global.__jobs || {};
  return global.__jobs;
}

function memoryKey(jobId, shopId = '') {
  const shop = String(shopId || '').trim();
  return shop ? `${shop}::${jobId}` : jobId;
}

function nextStatusFor(eventType) {
  if (eventType === 'REPAIR_COMPLETED') return 'REPAIR_COMPLETED';
  if (eventType === 'OUTCOME_RECORDED') return 'OUTCOME_CONFIRMED';
  throw new Error(`Unknown outcome event type: ${eventType}`);
}

const COMPLETABLE_FROM = new Set(['VERIFIED', 'ESTIMATED', 'INVOICED']);
const OUTCOME_FROM = new Set(['REPAIR_COMPLETED', 'OUTCOME_CONFIRMED']);

function assertLegalTransition(currentStatus, eventType) {
  if (eventType === 'REPAIR_COMPLETED' && !COMPLETABLE_FROM.has(currentStatus)) {
    throw new Error(`Job is ${currentStatus}, cannot record REPAIR_COMPLETED`);
  }
  if (eventType === 'OUTCOME_RECORDED' && !OUTCOME_FROM.has(currentStatus)) {
    throw new Error(`Job is ${currentStatus}, cannot record OUTCOME_RECORDED`);
  }
}

// The one write path for outcome events. event is an already-built,
// already-fingerprinted object from confirmed.repair.case.js - this
// function does not re-derive or re-validate the diagnostic/lineage
// content, only the row insert + status projection, atomically.
//
// Unlike job.lifecycle.js's persist(), a Supabase failure here is NOT
// swallowed into a memory-only fallback. The whole point of this table is
// durable, un-mutatable truth; silently degrading to memory-only on a
// write that's supposed to survive a restart would recreate the exact
// "wiped on redeploy" bug that feedback_examples had before it moved to
// Supabase. If Supabase is configured, the write must actually land there
// or the caller needs to know it didn't.
// Keep the revision of the exact snapshot used to build the event. Do not
// infer it from a later read or from a caller-controlled request body.
function outcomeRevision(job) {
  const revision = job?.revision ?? 0;
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    throw revisionConflict();
  }
  return revision;
}

function revisionConflict() {
  return Object.assign(new Error('Job was changed by another request; reload the job and try again'), {
    code: 'JOB_REVISION_CONFLICT', statusCode: 409
  });
}

function jobNotFound() {
  return Object.assign(new Error('Job not found'), { statusCode: 404 });
}

function persistenceFailure() {
  return Object.assign(new Error('Persistent outcome storage is unavailable'), {
    code: 'PERSISTENCE_WRITE_FAILED', statusCode: 503
  });
}

async function recordOutcomeEvent(event, shopId = '', expectedRevision) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) {
    throw revisionConflict();
  }
  // Unscoped memory-only fixtures are still supported. Durable writes require
  // an authenticated tenant; there is no fallback to the old RPC.
  const shop = String(shopId || '').trim();
  if (supabase && (!/^[a-zA-Z0-9_-]{3,128}$/.test(shop) || shop !== shopId)) throw jobNotFound();
  const ownedJob = await getJob(event?.jobId, shop);
  if (!ownedJob) throw jobNotFound();
  // Repair completed and outcome confirmed are release steps: refused while
  // an uncleared DO NOT DRIVE hold stands on this job or its VIN in this shop.
  await require('./hold.clearance').assertReleaseAllowed(ownedJob, shop);
  if (outcomeRevision(ownedJob) !== expectedRevision) {
    invalidateJobCache(event.jobId, shop);
    throw revisionConflict();
  }
  if (supabase) {
    let result;
    try {
      result = await supabase.rpc('record_job_outcome_event_v2', {
        p_job_id: event.jobId,
        p_shop_id: shop,
        p_expected_revision: expectedRevision,
        p_event_type: event.eventType,
        p_verified_case_fingerprint: event.verifiedCaseFingerprint,
        p_repair_resolution_fingerprint: event.repairResolutionFingerprint,
        p_estimate_fingerprint: event.estimateFingerprint,
        p_invoiced_estimate_fingerprint: event.invoicedEstimateFingerprint,
        p_performed_repair: event.performedRepair,
        p_completion_event_fingerprint: event.completionEventFingerprint,
        p_outcome: event.outcome,
        p_supersedes_event_fingerprint: event.supersedesEventFingerprint || null,
        p_recorded_by: event.recordedBy || event.performedRepair?.completedBy || event.outcome?.recordedBy || null,
        p_schema_version: event.schemaVersion,
        p_fingerprint: event.fingerprint
      });
    } catch {
      invalidateJobCache(event.jobId, shop);
      throw persistenceFailure();
    }
    // Both success and failure invalidate stale reads. Never expose raw RPC
    // errors or fall back to memory / the retired unscoped signature.
    invalidateJobCache(event.jobId, shop);
    const { data, error } = result || {};
    if (error?.code === 'PT404' && error.message === 'JOB_NOT_FOUND') throw jobNotFound();
    if (error?.code === 'PT409') {
      if (error.message === 'JOB_REVISION_CONFLICT') throw revisionConflict();
      if (error.message === 'ILLEGAL_OUTCOME_TRANSITION') throw new Error('Illegal outcome transition');
      if (error.message === 'OUTCOME_LINEAGE_CONFLICT') throw new Error('Outcome lineage conflict');
    }
    if (error || !data) throw persistenceFailure();
    return { row: data, event };
  }

  const jobs = memoryJobs();
  const job = jobs[memoryKey(event.jobId, shopId)];
  if (!job || String(job.shopId || '').trim() !== shop) throw jobNotFound();
  // Re-read the actual store after the await, so concurrent memory writes do
  // not both win using the same snapshot. Do not await between check and write.
  if (outcomeRevision(job) !== expectedRevision) throw revisionConflict();
  assertLegalTransition(job.status, event.eventType);
  const nextStatus = nextStatusFor(event.eventType);

  const events = memoryStore();
  const eventKey = memoryKey(event.jobId, shopId);
  events[eventKey] = events[eventKey] || [];
  events[eventKey].push(event);
  job.status = nextStatus;
  job.revision = expectedRevision + 1;
  job.updatedAt = new Date().toISOString();

  return { row: event, event };
}

async function getJobOutcomeEvents(jobId, shopId = '', { complete = false } = {}) {
  // S9: a storage outage throws PERSISTENCE_READ_FAILED; it never reads as
  // "no events" (an empty history) or leaks database detail to the client.
  const ownedJob = await getJob(jobId, shopId, { strict: true, fresh: complete });
  if (!ownedJob) return [];
  if (supabase) {
    const query = supabase.from('job_outcome_events')
      .select(complete ? '*,service_jobs!inner(shop_id,owner:payload->>shopId)' : '*', complete ? { count: 'exact' } : undefined)
      .eq('job_id', jobId);
    const { data, error, count } = await query.order('recorded_at', { ascending: true });
    if (error || (complete && (!Array.isArray(data) || count !== data.length || data.some(row => row.service_jobs?.owner !== shopId || (row.service_jobs.shop_id !== null && row.service_jobs.shop_id !== shopId))))) {
      console.warn('[JobOutcomeEvents] outcome event read failed');
      const readError = new Error('Outcome event storage is unavailable');
      readError.code = 'PERSISTENCE_READ_FAILED';
      throw readError;
    }
    return (data || []).map(fromRow);
  }
  return memoryStore()[memoryKey(jobId, shopId)] || [];
}

function fromRow(row) {
  return {
    schemaVersion: row.schema_version,
    eventType: row.event_type,
    jobId: row.job_id,
    verifiedCaseFingerprint: row.verified_case_fingerprint,
    repairResolutionFingerprint: row.repair_resolution_fingerprint,
    estimateFingerprint: row.estimate_fingerprint,
    invoicedEstimateFingerprint: row.invoiced_estimate_fingerprint,
    performedRepair: row.performed_repair,
    completionEventFingerprint: row.completion_event_fingerprint,
    outcome: row.outcome,
    supersedesEventFingerprint: row.supersedes_event_fingerprint || null,
    fingerprint: row.fingerprint
  };
}

module.exports = { recordOutcomeEvent, getJobOutcomeEvents, outcomeRevision };
