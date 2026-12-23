'use strict';

const express = require('express');
const router = express.Router();
const { getJob } = require('../services/job.lifecycle');
const { hasPersistedSafetyHold } = require('../services/diagnostic.reassessment');
const { isStorageUnavailable } = require('./storage.unavailable');

function safetyDisposition(job) {
  return hasPersistedSafetyHold(job?.diagnosis?.result) ? 'DO_NOT_DRIVE' : 'NO_RECORDED_HOLD';
}

// Errors can occur after evidence/reassessment has committed. Read only the
// caller's scoped lifecycle, and never imply clearance on lookup failure.
async function sendError(req, res, error) {
  const payload = errorPayload(error, req.params.id);
  if (error.safetyDisposition === 'DO_NOT_DRIVE') payload.safetyDisposition = 'DO_NOT_DRIVE';
  else if (error.statusCode !== 404) {
    try {
      const job = await getJob(req.params.id, req.shopId, { fresh: true });
      if (job && hasPersistedSafetyHold(job.diagnosis?.result)) payload.safetyDisposition = 'DO_NOT_DRIVE';
    } catch { /* unknown is not clearance */ }
  }
  // S9: a job-store failure is a 503 (try again), not a 409 conflict verdict.
  return res.status(isStorageUnavailable(error) ? 503 : (error.statusCode || 409)).json(payload);
}
const {
  persistEvidenceBatch,
  atomicUnverifiedDiagnosis
} = require('../services/atomic.evidence.reassessment');

function errorPayload(error, jobId) {
  return {
    success: false,
    error: error.message,
    code: error.code || 'ATOMIC_EVIDENCE_REASSESSMENT_FAILED',
    jobId,
    status: 'TESTING',
    estimateReady: false,
    evidenceSaved: error.evidenceSaved === true,
    evidenceSavedCount: Number(error.evidenceSavedCount || 0),
    evidenceReusedCount: Number(error.evidenceReusedCount || 0),
    savedEvidence: Array.isArray(error.savedEvidence) ? error.savedEvidence : [],
    reusedEvidence: Array.isArray(error.reusedEvidence) ? error.reusedEvidence : [],
    diagnosisStale: error.diagnosisStale === true,
    reassessmentReason: error.reassessmentReason || null
  };
}

function previewReassessmentOptions(req) {
  if (process.env.IS_PULL_REQUEST !== 'true') return {};

  const forceFailure = String(req.get('x-sksk-preview-reassessment-failure') || '').toLowerCase() === 'true';
  if (forceFailure) {
    return {
      reassessDiagnosisFn: async () => {
        throw new Error('PR preview forced reassessment failure canary');
      }
    };
  }

  // Runtime CI proves lifecycle mutation semantics independently from temporary
  // provider outages or malformed provider JSON. This hook exists only on PR
  // previews; production can never activate it.
  const forceSuccess = String(req.get('x-sksk-preview-reassessment-success') || '').toLowerCase() === 'true';
  if (forceSuccess) {
    return {
      reassessDiagnosisFn: async job => ({
        ...(job.diagnosis?.result || {}),
        primaryCause: 'Preview deterministic reassessment candidate',
        secondaryCauses: ['Preview alternate candidate'],
        probability: [
          { cause: 'Preview deterministic reassessment candidate', likelihood: 70 },
          { cause: 'Preview alternate candidate', likelihood: 30 }
        ],
        recommendedTests: ['Continue physical confirmation testing before VERIFY'],
        notes: 'PR preview deterministic canary proves atomic lifecycle ordering only.',
        diagnosticConfidence: { percentage: 55, rating: 'MODERATE' },
        reassessment: {
          applied: true,
          reason: 'NEW_TEST_EVIDENCE',
          evidenceCount: Array.isArray(job.tests) ? job.tests.length : 0,
          reassessedAt: new Date().toISOString()
        }
      })
    };
  }

  return {};
}

router.post('/:id/tests/batch', async (req, res) => {
  try {
    const result = await persistEvidenceBatch(req.params.id, req.body?.evidence || req.body?.tests || [], req.shopId);
    return res.status(result.saved.length ? 201 : 200).json({
      success: true,
      jobId: req.params.id,
      status: 'TESTING',
      safetyDisposition: safetyDisposition(result.job),
      evidenceSavedCount: result.saved.length,
      evidenceReusedCount: result.reused.length,
      tests: result.saved,
      reusedTests: result.reused,
      diagnosisStale: result.job.diagnosis?.stale === true
    });
  } catch (error) {
    return sendError(req, res, error);
  }
});

// This route intentionally shadows the legacy jobs.js unverified-diagnosis route.
// It accepts optional unsaved evidence, persists the whole batch first, marks the
// prior candidate stale, reassesses from the persisted case, and only then emits
// a fresh UNVERIFIED_DIAGNOSIS. If reassessment fails after persistence, the
// response fails closed and explicitly reports that the prior diagnosis is stale.
router.post('/:id/unverified-diagnosis', async (req, res) => {
  try {
    const result = await atomicUnverifiedDiagnosis(
      req.params.id,
      req.body?.evidence || [],
      previewReassessmentOptions(req),
      req.shopId
    );
    const job = result.job;
    return res.json({
      success: true,
      jobId: job.jobId,
      status: job.status,
      safetyDisposition: safetyDisposition(job),
      diagnosisState: job.unverifiedDiagnosis?.state || 'UNVERIFIED_DIAGNOSIS',
      diagnosisRevision: Number(job.diagnosis?.revision) || 1,
      reassessmentApplied: result.reassessmentApplied,
      reassessmentReason: result.reassessmentReason,
      unverifiedDiagnosis: job.unverifiedDiagnosis,
      verifiedCase: job.verifiedCase || null,
      estimateReady: false,
      evidenceSavedCount: result.evidenceSavedCount,
      evidenceReusedCount: result.evidenceReusedCount,
      savedEvidence: result.savedEvidence,
      reusedEvidence: result.reusedEvidence,
      diagnosisStale: false
    });
  } catch (error) {
    return sendError(req, res, error);
  }
});

module.exports = router;
module.exports.previewReassessmentOptions = previewReassessmentOptions;
