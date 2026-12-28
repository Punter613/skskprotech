'use strict';

const express = require('express');
const router = express.Router({ mergeParams: true });
const { getJob } = require('../services/job.lifecycle');
const {
  createWorkOrder,
  getWorkOrder,
  listWorkOrders,
  updateWorkItemState,
  reissueCancelledWorkItem,
  authorizeReissuedWorkItem
} = require('../services/work.order');

const STORAGE_UNAVAILABLE = ['PERSISTENCE_READ_FAILED', 'PERSISTENCE_WRITE_FAILED', 'PERSISTENCE_UNAVAILABLE'];

function fail(res, error, extra = {}) {
  // S9: storage failures are 503, not a 409 Work Order conflict.
  if (STORAGE_UNAVAILABLE.includes(error?.code)) {
    return res.status(503).json({ success: false, error: 'Job storage is temporarily unavailable. Try again shortly.', code: error.code, ...extra });
  }
  return res.status(error.statusCode || 409).json({
    success: false,
    error: error.message || 'Work Order request failed',
    code: error.code || 'WORK_ORDER_REQUEST_FAILED',
    ...extra
  });
}

router.get('/', async (req, res) => {
  try {
    const workOrders = await listWorkOrders(req.params.id, req.shopId);
    if (!workOrders) {
      return res.status(404).json({
        success: false,
        error: 'Lifecycle number not found',
        code: 'LIFECYCLE_NOT_FOUND',
        lifecycleNumber: req.params.id
      });
    }
    return res.json({ success: true, lifecycleNumber: req.params.id, workOrders });
  } catch (error) {
    return fail(res, error, { lifecycleNumber: req.params.id });
  }
});

router.post('/', async (req, res) => {
  try {
    const result = await createWorkOrder(req.params.id, req.body || {}, req.shopId);
    return res.status(result.created ? 201 : 200).json({
      success: true,
      created: result.created,
      lifecycleNumber: req.params.id,
      workOrder: result.workOrder
    });
  } catch (error) {
    return fail(res, error, { lifecycleNumber: req.params.id });
  }
});

router.get('/:workOrderId', async (req, res) => {
  try {
    const workOrder = await getWorkOrder(req.params.id, req.params.workOrderId, req.shopId);
    if (!workOrder) {
      return res.status(404).json({
        success: false,
        error: 'Work Order not found',
        code: 'WORK_ORDER_NOT_FOUND',
        lifecycleNumber: req.params.id,
        workOrderId: req.params.workOrderId
      });
    }
    return res.json({ success: true, lifecycleNumber: req.params.id, workOrder });
  } catch (error) {
    return fail(res, error, {
      lifecycleNumber: req.params.id,
      workOrderId: req.params.workOrderId
    });
  }
});

router.post('/:workOrderId/items/:workItemId/state', async (req, res) => {
  try {
    const job = await getJob(req.params.id, req.shopId, { strict: true });
    if (!job) {
      return res.status(404).json({
        success: false,
        error: 'Lifecycle number not found',
        code: 'LIFECYCLE_NOT_FOUND',
        lifecycleNumber: req.params.id
      });
    }
    if (job.invoice) {
      return res.status(409).json({
        success: false,
        error: 'Work Order execution is locked after the final invoice is created.',
        code: 'FINAL_INVOICE_LOCKS_WORK_ORDER',
        lifecycleNumber: req.params.id,
        workOrderId: req.params.workOrderId,
        workItemId: req.params.workItemId
      });
    }

    const workOrder = await updateWorkItemState(
      req.params.id,
      req.params.workOrderId,
      req.params.workItemId,
      req.body || {},
      req.shopId
    );
    return res.json({
      success: true,
      lifecycleNumber: req.params.id,
      workOrderId: req.params.workOrderId,
      workOrder
    });
  } catch (error) {
    return fail(res, error, {
      lifecycleNumber: req.params.id,
      workOrderId: req.params.workOrderId,
      workItemId: req.params.workItemId
    });
  }
});

// Ruling 10 (Brian, Dec 26 2026): a CANCELLED item may be reissued with an
// audit trail. The original stays untouched; the reissue is a new item that
// needs a fresh customer authorization before any work or billing.
function reissueResponse(res, req, result) {
  return res.status(result.created ? 201 : 200).json({
    success: true,
    created: result.created,
    lifecycleNumber: req.params.id,
    workOrderId: req.params.workOrderId,
    lifecycleRevision: result.lifecycleRevision,
    reissuedFrom: result.reissuedFrom,
    workItem: result.workItem,
    workOrder: result.workOrder
  });
}

router.post('/:workOrderId/items/:workItemId/reissue', async (req, res) => {
  try {
    const result = await reissueCancelledWorkItem(
      req.params.id, req.params.workOrderId, req.params.workItemId, req.body || {}, req.shopId, req.auth || null
    );
    return reissueResponse(res, req, result);
  } catch (error) {
    return fail(res, error, {
      lifecycleNumber: req.params.id,
      workOrderId: req.params.workOrderId,
      workItemId: req.params.workItemId,
      ...(error?.reissuedTo ? { reissuedTo: error.reissuedTo } : {}),
      ...(error?.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {})
    });
  }
});

router.post('/:workOrderId/items/:workItemId/authorization', async (req, res) => {
  try {
    const result = await authorizeReissuedWorkItem(
      req.params.id, req.params.workOrderId, req.params.workItemId, req.body || {}, req.shopId, req.auth || null
    );
    return reissueResponse(res, req, result);
  } catch (error) {
    return fail(res, error, {
      lifecycleNumber: req.params.id,
      workOrderId: req.params.workOrderId,
      workItemId: req.params.workItemId,
      ...(error?.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {})
    });
  }
});

module.exports = router;
