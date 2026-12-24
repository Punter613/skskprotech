'use strict';

const express = require('express');
const { isStorageUnavailable, sendStorageUnavailable } = require('./storage.unavailable');
const router = express.Router();
const { getJob, createReturnVisitResult, findReturnVisits } = require('../services/job.lifecycle');
const { hasPersistedSafetyHold } = require('../services/diagnostic.reassessment');
const { safetyHoldStatus } = require('../services/hold.clearance');
const { workOrderSummary, workOrders } = require('../services/work.order');
const { finalInvoiceEligible } = require('../services/final.work.invoice');
const {
  createEstimateOnlyLifecycleResult,
  createQuickEstimate,
  handoffVerifiedEstimate,
  reviseQuickEstimate,
  presentQuickEstimate,
  recordCustomerDecisionBatch,
  estimateCenterSummary
} = require('../services/customer.estimate.center');

function fail(res, status, error, extra = {}) {
  return res.status(status).json({ success: false, error, ...extra });
}

router.post('/job', async (req, res) => {
  try {
    const { job, created } = await createEstimateOnlyLifecycleResult(req.body || {}, req.shopId);
    return res.status(created ? 201 : 200).json({
      success: true,
      created,
      lifecycleNumber: job.jobId,
      jobId: job.jobId,
      estimateOnly: true,
      customer: job.customer,
      vehicle: job.vehicle
    });
  } catch (err) {
    const unavailable = ['PERSISTENCE_READ_FAILED', 'PERSISTENCE_WRITE_FAILED', 'PERSISTENCE_UNAVAILABLE'].includes(err.code);
    return fail(res, unavailable ? 503 : (err.statusCode || 409),
      unavailable ? 'Estimate-only lifecycle storage is unavailable' : err.message || 'Unable to create estimate-only lifecycle',
      err.code ? { code: err.code } : {});
  }
});

router.post('/:id/return-visit', async (req, res) => {
  try {
    const outcome = await createReturnVisitResult(req.params.id, req.body || {}, req.shopId);
    if (!outcome) return fail(res, 404, 'Prior lifecycle number not found', { lifecycleNumber: req.params.id });
    const { job, created, lineageHeld } = outcome;
    // NO_RECORDED_HOLD is never clearance. A replay also reports a hold recorded
    // in the lineage after this visit was created.
    const held = hasPersistedSafetyHold(job.diagnosis?.result) || lineageHeld === true;
    return res.status(created ? 201 : 200).json({
      success: true,
      created,
      lifecycleNumber: job.jobId,
      jobId: job.jobId,
      status: job.status,
      relationship: job.relationship,
      safetyDisposition: held ? 'DO_NOT_DRIVE' : 'NO_RECORDED_HOLD',
      customer: job.customer,
      vehicle: job.vehicle
    });
  } catch (err) {
    const unavailable = ['PERSISTENCE_READ_FAILED','PERSISTENCE_WRITE_FAILED','PERSISTENCE_UNAVAILABLE'].includes(err.code);
    if (unavailable) return fail(res, 503, 'Return-visit storage is unavailable', { lifecycleNumber: req.params.id, code: err.code });
    if (['INVALID_RETURN_VISIT_REQUEST_KEY', 'RETURN_VISIT_KEY_REUSED'].includes(err.code)) {
      return fail(res, err.statusCode, err.message, { lifecycleNumber: req.params.id, code: err.code });
    }
    return fail(res, 409, err.message || 'Unable to create return visit', { lifecycleNumber: req.params.id });
  }
});

router.get('/:id', async (req, res) => {
  // S9: Express 4 does not catch async rejections; a storage outage is a 503,
  // not 404 "not found" or a hung request.
  let job;
  try {
    job = await getJob(req.params.id, req.shopId, { strict: true });
  } catch (err) {
    const unavailable = ['PERSISTENCE_READ_FAILED', 'PERSISTENCE_UNAVAILABLE'].includes(err?.code);
    if (res.headersSent) return undefined;
    return fail(res, unavailable ? 503 : 500, unavailable ? 'Job storage is temporarily unavailable. Try again shortly.' : 'Could not load lifecycle', { lifecycleNumber: req.params.id, ...(unavailable ? { code: err.code } : {}) });
  }
  if (!job) return fail(res, 404, 'Lifecycle number not found', { lifecycleNumber: req.params.id });
  let returnVisits;
  try {
    returnVisits = await findReturnVisits(job.jobId, req.shopId, { strict: true });
  } catch (err) {
    if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, { lifecycleNumber: req.params.id });
    return fail(res, 500, 'Could not load return visits', { lifecycleNumber: req.params.id });
  }
  return res.json({
    success: true,
    ...estimateCenterSummary(job),
    safetyHold: await safetyHoldStatus(job, req.shopId),
    finalInvoiceEligible: finalInvoiceEligible(job),
    relationship: job.relationship || null,
    returnVisits: returnVisits.map(visit => ({
      lifecycleNumber: visit.jobId,
      status: visit.status,
      createdAt: visit.createdAt,
      relationship: visit.relationship
    })),
    workOrders: workOrderSummary(job),
    workOrderDocuments: JSON.parse(JSON.stringify(workOrders(job)))
  });
});

router.post('/:id/from-verified-estimate', async (req, res) => {
  try {
    const result = await handoffVerifiedEstimate(req.params.id, req.shopId);
    if (!result) return fail(res, 404, 'Lifecycle number not found', { lifecycleNumber: req.params.id });
    return res.status(result.created ? 201 : 200).json({
      success: true,
      lifecycleNumber: req.params.id,
      created: result.created,
      estimate: result.estimate
    });
  } catch (err) {
    if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, { lifecycleNumber: req.params.id });
    return fail(res, 409, err.message || 'Verified estimate handoff failed', { lifecycleNumber: req.params.id, ...(err.code === 'JOB_REVISION_CONFLICT' ? { code: err.code } : {}) });
  }
});

router.post('/:id/quick', async (req, res) => {
  try {
    const estimate = await createQuickEstimate(req.params.id, req.body || {}, req.shopId);
    if (!estimate) return fail(res, 404, 'Lifecycle number not found', { lifecycleNumber: req.params.id });
    return res.status(201).json({ success: true, lifecycleNumber: req.params.id, estimate });
  } catch (err) {
    if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, { lifecycleNumber: req.params.id });
    return fail(res, 409, err.message, { lifecycleNumber: req.params.id, ...(err.code === 'JOB_REVISION_CONFLICT' ? { code: err.code } : {}) });
  }
});

router.post('/:id/quick/:estimateId/revise', async (req, res) => {
  try {
    const estimate = await reviseQuickEstimate(req.params.id, req.params.estimateId, req.body || {}, req.shopId);
    if (!estimate) return fail(res, 404, 'Lifecycle number not found', { lifecycleNumber: req.params.id });
    return res.status(201).json({ success: true, lifecycleNumber: req.params.id, estimate });
  } catch (err) {
    return fail(res, 409, err.message, { lifecycleNumber: req.params.id, ...(['JOB_REVISION_CONFLICT', 'ESTIMATE_REVISION_CONFLICT'].includes(err.code) ? { code: err.code } : {}) });
  }
});

router.post('/:id/quick/:estimateId/:revision/present', async (req, res) => {
  try {
    const estimate = await presentQuickEstimate(req.params.id, req.params.estimateId, req.params.revision, req.shopId);
    if (!estimate) return fail(res, 404, 'Lifecycle number not found', { lifecycleNumber: req.params.id });
    return res.json({ success: true, lifecycleNumber: req.params.id, estimate });
  } catch (err) {
    if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, { lifecycleNumber: req.params.id });
    return fail(res, 409, err.message, { lifecycleNumber: req.params.id, ...(err.code === 'JOB_REVISION_CONFLICT' ? { code: err.code } : {}) });
  }
});

router.post('/:id/quick/:estimateId/:revision/decisions', async (req, res) => {
  try {
    const result = await recordCustomerDecisionBatch(
      req.params.id,
      req.params.estimateId,
      req.params.revision,
      req.body?.decisions,
      req.shopId
    );
    if (!result) return fail(res, 404, 'Lifecycle number not found', { lifecycleNumber: req.params.id });
    const { estimate, appliedDecisions } = result;
    return res.json({
      success: true,
      lifecycleNumber: req.params.id,
      estimate,
      appliedDecisions,
      totalIdentified: estimate.totals.identified,
      authorizedToday: estimate.totals.authorized,
      deferred: estimate.totals.deferred,
      declined: estimate.totals.declined
    });
  } catch (err) {
    return fail(res, 409, err.message, { lifecycleNumber: req.params.id, ...(err.code === 'JOB_REVISION_CONFLICT' ? { code: err.code } : {}) });
  }
});

module.exports = router;
