const express = require('express');
const router = express.Router();
const {
  getJob, patchJob, persistSingleEvidence, verifyJob, recordUnverifiedDiagnosis,
  initialDiagnosisJobId, publicDiagnosisAttempt, withPublicDiagnosisAttempt, creationRequestKeyFormat
} = require('../services/job.lifecycle');
const {
  hasNewEvidenceSinceDiagnosis,
  needsDtcProvenanceReassessment,
  reassessmentReason,
  reassessDiagnosis,
  hasPersistedSafetyHold,
  jobDtcEvidence,
  trustedJobDtcs
} = require('../services/diagnostic.reassessment');
const { publicDtcEvidence, summarizeDtcProvenance } = require('../core/evidence/dtc.provenance');
const {
  buildRepairCompletedEvent,
  buildOutcomeEvent
} = require('../core/evidence/confirmed.repair.case');
const { projectActiveOutcome } = require('../services/outcome.learning.projection');
const { recordOutcomeEvent, getJobOutcomeEvents, outcomeRevision } = require('../services/job.outcome.events');
const { isStorageUnavailable, sendStorageUnavailable } = require('./storage.unavailable');
const { safetyHoldStatus, clearSafetyHold, setClearanceCode, resetClearanceCode, clearanceCodeStatus } = require('../services/hold.clearance');

// Stride R1 (#216): shop-scoped, read-only status of a keyed initial
// diagnosis, addressed by the same requestId the browser sent. It lets a
// client whose POST outcome is unknown (timeout, network loss) find out what
// happened without resubmitting. Status only: no result, no partial evidence.
router.get('/diagnosis-attempts/:requestId', async (req, res) => {
  const requestId = req.params.requestId;
  if (!creationRequestKeyFormat(requestId)) {
    return res.status(400).json({ success: false, error: 'Invalid diagnosis request ID', code: 'INVALID_DIAGNOSIS_CREATION_KEY' });
  }
  let job;
  try {
    job = await getJob(initialDiagnosisJobId(req.shopId, requestId), req.shopId, { fresh: true });
  } catch (err) {
    if (isStorageUnavailable(err) || err?.code === 'PERSISTENCE_READ_FAILED') {
      return res.status(503).json({ success: false, error: 'Job storage is temporarily unavailable. Try again shortly.', code: err.code });
    }
    return res.status(500).json({ success: false, error: 'Could not load diagnosis attempt' });
  }
  res.set('Cache-Control', 'no-store');
  if (!job) {
    return res.status(404).json({
      success: false,
      code: 'DIAGNOSIS_ATTEMPT_NOT_FOUND',
      error: 'No job was recorded for this diagnosis request. Retrying the same request is safe.'
    });
  }
  const attempt = publicDiagnosisAttempt(job);
  const safetyHold = await safetyHoldStatus(job, req.shopId);
  return res.json({
    success: true,
    jobId: job.jobId,
    status: job.status,
    attempt: attempt || { state: 'LEGACY' },
    safetyDisposition: safetyHold.safetyDisposition,
    safetyHold
  });
});

router.get('/:id', async (req, res) => {
  // Express 4 does not catch async rejections, and a swallowed DB read error
  // used to read as 404 "Job not found" during an outage. Report 503 instead.
  let job;
  try {
    job = await getJob(req.params.id, req.shopId, { strict: true });
  } catch (err) {
    const unavailable = ['PERSISTENCE_READ_FAILED', 'PERSISTENCE_UNAVAILABLE'].includes(err?.code);
    if (!res.headersSent) {
      return res.status(unavailable ? 503 : 500).json({
        success: false,
        error: unavailable ? 'Job storage is temporarily unavailable. Try again shortly.' : 'Could not load job'
      });
    }
    return undefined;
  }

  if (!job) {
    return res.status(404).json({ success: false, error: 'Job not found' });
  }

  return res.json({
    success: true,
    status: job.status,
    // Any job on a VIN with an uncleared hold reads DO NOT DRIVE.
    safetyHold: await safetyHoldStatus(job, req.shopId),
    // Stride R1: the attempt is exposed as status only (no fence, no stored response).
    job: withPublicDiagnosisAttempt(job),
    result: job.diagnosis?.result || job.result || null,
    unverifiedDiagnosis: job.unverifiedDiagnosis || null,
    estimate: job.estimate || null,
    invoice: job.invoice || null
  });
});

// Audited clearance (owner ruling, Dec 23 2026). The code is checked and
// discarded; it is never stored in plaintext, logged or returned.
function sendClearanceError(res, err, extra = {}) {
  if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, extra);
  const status = Number(err?.statusCode) || 500;
  return res.status(status).json({
    success: false,
    error: status === 500 ? 'Safety clearance could not be recorded. DO NOT DRIVE stands.' : err.message,
    ...(err?.code ? { code: err.code } : {}),
    safetyDisposition: 'DO_NOT_DRIVE',
    ...extra
  });
}

router.get('/clearance-code/status', async (req, res) => {
  try {
    return res.json({ success: true, ...(await clearanceCodeStatus(req.shopId)) });
  } catch (err) {
    return sendClearanceError(res, err);
  }
});

router.post('/clearance-code', async (req, res) => {
  try {
    const { code, currentCode, holder } = req.body || {};
    const result = await setClearanceCode(req.shopId, { code, currentCode, holder }, req.auth || null);
    return res.status(result.changed ? 200 : 201).json({ success: true, ...result });
  } catch (err) {
    const status = Number(err?.statusCode) || 500;
    return res.status(status).json({ success: false, error: status === 500 ? 'Clearance code could not be saved.' : err.message, ...(err?.code ? { code: err.code } : {}) });
  }
});

// Owner-only reset (ruling 6): no current code needed, clears any lockout, audited.
router.post('/clearance-code/reset', async (req, res) => {
  try {
    const { code, holder } = req.body || {};
    const result = await resetClearanceCode(req.shopId, { code, holder }, req.auth || null);
    return res.json({ success: true, ...result });
  } catch (err) {
    const status = Number(err?.statusCode) || 500;
    return res.status(status).json({ success: false, error: status === 500 ? 'Clearance code could not be reset.' : err.message, ...(err?.code ? { code: err.code } : {}) });
  }
});

router.post('/:id/safety-clearance', async (req, res) => {
  try {
    const { code, evidence, attestation } = req.body || {};
    const clearance = await clearSafetyHold(req.params.id, req.shopId, { code, evidence, attestation }, req.auth || null);
    return res.status(201).json({ success: true, jobId: req.params.id, safetyDisposition: 'CLEARED', clearance });
  } catch (err) {
    return sendClearanceError(res, err, { jobId: req.params.id });
  }
});

router.post('/:id/unverified-diagnosis', async (req, res) => {
  try {
    let current = await getJob(req.params.id, req.shopId, { strict: true });
    if (!current) return res.status(404).json({ success: false, error: 'Job not found' });

    const provenanceRefreshRequired = needsDtcProvenanceReassessment(current);
    const newEvidenceAvailable = hasNewEvidenceSinceDiagnosis(current);
    const reason = reassessmentReason(current);

    if (current.diagnosis?.result && (newEvidenceAvailable || provenanceRefreshRequired)) {
      try {
        const reassessed = await reassessDiagnosis(current);
        if (reassessed) {
          const previousDiagnosis = current.diagnosis;
          const revision = Math.max(1, Number(previousDiagnosis.revision) || 1) + 1;
          const migrationRecords = provenanceRefreshRequired ? jobDtcEvidence(current) : null;
          const migratedEvidencePacket = provenanceRefreshRequired
            ? {
                ...(previousDiagnosis.evidencePacket || {}),
                schemaVersion: 2,
                dtcs: trustedJobDtcs(current),
                dtcProvenance: summarizeDtcProvenance(migrationRecords)
              }
            : previousDiagnosis.evidencePacket;

          current = await patchJob(req.params.id, {
            ...(provenanceRefreshRequired ? {
              intake: {
                ...(current.intake || {}),
                dtcEvidence: publicDtcEvidence(migrationRecords),
                obdCodes: trustedJobDtcs(current)
              }
            } : {}),
            diagnosisHistory: [...(current.diagnosisHistory || []), previousDiagnosis],
            diagnosis: {
              ...previousDiagnosis,
              evidencePacket: migratedEvidencePacket,
              result: reassessed,
              revision,
              reassessmentReason: reason || reassessed.reassessment?.reason || 'REASSESSMENT',
              recordedAt: new Date().toISOString()
            }
          }, req.shopId, { expectedRevision: Number(current?.revision) || 0 });
        }
      } catch (reassessmentError) {
        if (reassessmentError.code === 'JOB_REVISION_CONFLICT') throw reassessmentError;
        if (provenanceRefreshRequired) {
          console.warn(`[jobs] required DTC provenance reassessment failed for ${req.params.id}:`, reassessmentError.message);
          throw new Error('This diagnosis predates DTC provenance enforcement and could not be safely refreshed. Re-run Diagnose before relying on an unverified diagnosis.');
        }
        console.warn(`[jobs] diagnostic reassessment failed for ${req.params.id}; retaining prior diagnosis:`, reassessmentError.message);
      }
    }

    // Never surface a stale pre-provenance candidate if the mandatory refresh
    // failed to replace and persist its DTC boundary.
    if (needsDtcProvenanceReassessment(current)) {
      throw new Error('This diagnosis predates DTC provenance enforcement. Re-run Diagnose before relying on an unverified diagnosis.');
    }

    const job = await recordUnverifiedDiagnosis(req.params.id, req.shopId);
    if (!job) return res.status(404).json({ success: false, error: 'Job not found' });

    return res.json({
      success: true,
      jobId: job.jobId,
      status: job.status,
      diagnosisState: job.unverifiedDiagnosis?.state || 'UNVERIFIED_DIAGNOSIS',
      diagnosisRevision: Number(job.diagnosis?.revision) || 1,
      reassessmentApplied: job.diagnosis?.result?.reassessment?.applied === true,
      reassessmentReason: job.diagnosis?.result?.reassessment?.reason || job.diagnosis?.reassessmentReason || null,
      unverifiedDiagnosis: job.unverifiedDiagnosis,
      verifiedCase: job.verifiedCase || null,
      estimateReady: false
    });
  } catch (err) {
    if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, { jobId: req.params.id });
    return res.status(409).json({
      success: false,
      error: err.message,
      jobId: req.params.id,
      status: 'TESTING',
      estimateReady: false
    });
  }
});

router.post('/:id/tests', async (req, res) => {
  try {
    const result = await persistSingleEvidence(req.params.id, req.body || {}, req.shopId);
    if (!result) return res.status(404).json({ success: false, error: 'Job not found' });
    const test = result.saved[0] || result.reused[0];
    const safetyDisposition = hasPersistedSafetyHold(result.job.diagnosis?.result) ? 'DO_NOT_DRIVE' : 'NO_RECORDED_HOLD';
    return res.status(201).json({ success: true, jobId: req.params.id, status: 'TESTING', test, safetyDisposition });
  } catch (err) {
    // A failed acknowledgement can follow a committed write. Read back only
    // the caller's persisted restriction; an absent read is never clearance.
    const committed = await getJob(req.params.id, req.shopId, { fresh: true }).catch(() => null);
    const hold = hasPersistedSafetyHold(committed?.diagnosis?.result) ? { safetyDisposition: 'DO_NOT_DRIVE' } : {};
    // S9: a job-store failure is a 503 (try again), not a 409 conflict verdict.
    if (isStorageUnavailable(err)) return res.status(503).json({ success: false, error: 'Job storage is temporarily unavailable. Try again shortly.', code: err.code, jobId: req.params.id, ...hold });
    return res.status(409).json({ success: false, error: err.message, jobId: req.params.id, ...hold });
  }
});

router.post('/:id/verify', async (req, res) => {
  try {
    const job = await verifyJob(req.params.id, req.body || {}, req.shopId);
    if (!job) return res.status(404).json({ success: false, error: 'Job not found' });

    return res.json({
      success: true,
      jobId: job.jobId,
      invoiceNumber: job.invoiceNumber,
      status: job.status,
      verification: job.verification,
      verifiedCase: job.verifiedCase || null,
      estimateReady: job.status === 'VERIFIED' && !!job.verifiedCase
    });
  } catch (err) {
    return res.status(409).json({ success: false, error: err.message, jobId: req.params.id });
  }
});

// completedBy/recordedBy below are self-reported request-body values, not
// authenticated actor identity. The authenticated server-side shop scope
// is separate; these values remain claimed provenance, not verified identity.

router.post('/:id/repair-completed', async (req, res) => {
  try {
    const job = await getJob(req.params.id, req.shopId, { strict: true });
    if (!job) return res.status(404).json({ success: false, error: 'Job not found' });

    const { operationIds, completedBy, notes } = req.body || {};
    const event = buildRepairCompletedEvent({ job, operationIds, completedBy, notes });
    await recordOutcomeEvent(event, req.shopId, outcomeRevision(job));
    const updated = await getJob(req.params.id, req.shopId);

    return res.status(201).json({
      success: true,
      jobId: req.params.id,
      status: updated?.status || 'REPAIR_COMPLETED',
      event
    });
  } catch (err) {
    if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, { jobId: req.params.id });
    return res.status(err.statusCode || 409).json({ success: false, error: err.message, jobId: req.params.id, ...(err.code ? { code: err.code } : {}) });
  }
});

router.post('/:id/outcome', async (req, res) => {
  try {
    const job = await getJob(req.params.id, req.shopId, { strict: true });
    if (!job) return res.status(404).json({ success: false, error: 'Job not found' });

    const events = await getJobOutcomeEvents(req.params.id, req.shopId);
    const completionEvent = events.filter(e => e.eventType === 'REPAIR_COMPLETED').slice(-1)[0];
    if (!completionEvent) {
      return res.status(409).json({ success: false, error: 'No REPAIR_COMPLETED event recorded for this job yet', jobId: req.params.id });
    }

    const { result, symptomResolved, remainingSymptoms, notes, evidenceRefs, recordedBy, supersedesEventFingerprint } = req.body || {};
    const event = buildOutcomeEvent({
      job,
      completionEvent,
      outcome: { result, symptomResolved, remainingSymptoms, notes, evidenceRefs },
      recordedBy,
      supersedesEventFingerprint
    });
    await recordOutcomeEvent(event, req.shopId, outcomeRevision(job));
    // Once the authoritative RPC succeeds, projection failure does not undo it
    // or turn an acknowledged outcome into a request to record it again.
    let learning;
    try {
      learning = await projectActiveOutcome(req.params.id, req.shopId, event.fingerprint);
    } catch (_) {
      learning = { learningIngested: false, learningStatus: 'PENDING', learningError: 'Learning projection unavailable; retry reconciliation for the current outcome.' };
    }

    return res.status(201).json({
      success: true,
      jobId: req.params.id,
      status: 'OUTCOME_CONFIRMED',
      event,
      ...learning
    });
  } catch (err) {
    if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, { jobId: req.params.id });
    return res.status(err.statusCode || 409).json({ success: false, error: err.message, jobId: req.params.id, ...(err.code ? { code: err.code } : {}) });
  }
});

router.post('/:id/outcome-learning/reconcile', async (req, res) => {
  const fingerprint = req.body?.sourceEventFingerprint;
  if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/i.test(fingerprint)) {
    return res.status(400).json({ success: false, error: 'Exact sourceEventFingerprint required' });
  }
  try {
    const learning = await projectActiveOutcome(req.params.id, req.shopId, fingerprint);
    const status = { CURRENT: 200, SUPERSEDED: 409, NOT_FOUND: 404, PENDING: 503 }[learning.learningStatus];
    return res.status(status).json({ success: status === 200, jobId: req.params.id, ...learning });
  } catch (err) {
    if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, { jobId: req.params.id });
    return res.status(503).json({ success: false, learningIngested: false, learningStatus: 'PENDING' });
  }
});

router.get('/:id/outcome-events', async (req, res) => {
  try {
    const events = await getJobOutcomeEvents(req.params.id, req.shopId);
    return res.json({ success: true, jobId: req.params.id, events });
  } catch (err) {
    if (isStorageUnavailable(err)) return sendStorageUnavailable(res, err, { jobId: req.params.id });
    return res.status(500).json({ success: false, error: 'Could not load outcome events', jobId: req.params.id });
  }
});

module.exports = router;
