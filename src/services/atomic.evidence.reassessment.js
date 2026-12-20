'use strict';

const crypto = require('crypto');
const {
  getJob,
  patchJob,
  recordUnverifiedDiagnosis,
  normalizeRecordedTest,
  evidenceFingerprint,
  persistRecordedEvidence
} = require('./job.lifecycle');
const {
  hasNewEvidenceSinceDiagnosis,
  needsDtcProvenanceReassessment,
  reassessmentReason,
  reassessDiagnosis,
  lockReassessmentSafety,
  hasPersistedSafetyHold,
  jobDtcEvidence,
  trustedJobDtcs
} = require('./diagnostic.reassessment');
const { publicDtcEvidence, summarizeDtcProvenance } = require('../core/evidence/dtc.provenance');

const MAX_ATOMIC_EVIDENCE_ITEMS = 20;
const jobMutationQueues = new Map();

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function withJobMutationLock(jobId, operation) {
  const key = clean(jobId);
  const prior = jobMutationQueues.get(key) || Promise.resolve();
  const next = prior.catch(() => {}).then(operation);
  jobMutationQueues.set(key, next);
  return next.finally(() => {
    if (jobMutationQueues.get(key) === next) jobMutationQueues.delete(key);
  });
}

function normalizeAtomicEvidence(test = {}) {
  return normalizeRecordedTest(test, { requireId: true });
}

function normalizeEvidenceBatch(evidence = []) {
  if (!Array.isArray(evidence)) throw new Error('evidence must be an array');
  if (evidence.length > MAX_ATOMIC_EVIDENCE_ITEMS) {
    throw new Error(`Atomic evidence is limited to ${MAX_ATOMIC_EVIDENCE_ITEMS} items per request`);
  }

  const byId = new Map();
  for (const raw of evidence) {
    const normalized = normalizeAtomicEvidence(raw);
    const prior = byId.get(normalized.id);
    if (prior && evidenceFingerprint(prior) !== evidenceFingerprint(normalized)) {
      throw new Error(`Evidence id ${normalized.id} was reused with different content`);
    }
    byId.set(normalized.id, prior || normalized);
  }
  return [...byId.values()];
}

async function persistEvidenceBatchUnlocked(jobId, evidence = [], shopId = '') {
  const result = await persistRecordedEvidence(jobId, normalizeEvidenceBatch(evidence), shopId);
  if (!result) throw Object.assign(new Error('Job not found'), { statusCode: 404 });
  return result;
}

async function persistEvidenceBatch(jobId, evidence = [], shopId = '') {
  return withJobMutationLock(jobId, () => persistEvidenceBatchUnlocked(jobId, evidence, shopId));
}

async function applyReassessment(jobId, current, reason, reassessDiagnosisFn, shopId = '') {
  const provenanceRefreshRequired = needsDtcProvenanceReassessment(current);
  // Apply the existing deterministic safety policy before the provider.
  // A held case has no candidate to generate; quota must not suppress a hold.
  const hold = lockReassessmentSafety(current, null);
  const candidate = hold || await reassessDiagnosisFn(current);
  if (!candidate) throw new Error('Diagnostic reassessment produced no replacement diagnosis');
  const reassessed = hold || lockReassessmentSafety(current, candidate);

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
  // A reassessment must be chronologically newer than every evidence item it consumed.
  // The evidence saver may intentionally assign timestamps 1ms after the prior
  // diagnosis, so Date.now() alone can still land on or before that evidence on
  // a fast runner. Force the replacement diagnosis past the latest persisted test.
  const latestEvidenceMs = Math.max(0, ...(current.tests || []).map(test => Date.parse(test?.recordedAt || '') || 0));
  const previousDiagnosisMs = Date.parse(previousDiagnosis?.recordedAt || '') || 0;
  const reassessedAt = new Date(Math.max(Date.now(), latestEvidenceMs + 1, previousDiagnosisMs + 1)).toISOString();

  return patchJob(jobId, {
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
      recordedAt: reassessedAt,
      stale: false,
      staleReason: null,
      staleAt: null
    }
  }, shopId, { expectedRevision: Number(current?.revision) || 0, requireDurable: hasPersistedSafetyHold(reassessed) });
}

function failClosedAfterEvidence(error, saveResult, reason) {
  const failure = new Error(
    'Evidence is saved, but diagnostic reassessment failed. The prior diagnosis is stale and will not be presented as current.'
  );
  failure.code = 'REASSESSMENT_FAILED_AFTER_EVIDENCE_SAVE';
  failure.statusCode = 409;
  failure.evidenceSaved = saveResult.saved.length > 0;
  failure.evidenceSavedCount = saveResult.saved.length;
  failure.evidenceReusedCount = saveResult.reused.length;
  failure.savedEvidence = saveResult.saved;
  failure.reusedEvidence = saveResult.reused;
  failure.diagnosisStale = true;
  failure.reassessmentReason = reason || 'NEW_TEST_EVIDENCE';
  failure.internalCause = error;
  return failure;
}

async function atomicUnverifiedDiagnosis(jobId, evidence = [], options = {}, shopId = '') {
  return withJobMutationLock(jobId, async () => {
    const saveResult = await persistEvidenceBatchUnlocked(jobId, evidence, shopId);
    let current = saveResult.job;
    if (!current?.diagnosis?.result) throw new Error('Diagnosis must exist before requesting an unverified diagnosis');

    const reason = reassessmentReason(current);
    const provenanceRefreshRequired = needsDtcProvenanceReassessment(current);
    const newEvidenceAvailable = hasNewEvidenceSinceDiagnosis(current);
    const reassessDiagnosisFn = options.reassessDiagnosisFn || reassessDiagnosis;

    if (reason) {
      try {
        current = await applyReassessment(jobId, current, reason, reassessDiagnosisFn, shopId);
      } catch (error) {
        if (newEvidenceAvailable) {
          console.warn(`[atomic-reassessment] evidence persisted but reassessment failed for ${jobId}:`, error.message);
          throw failClosedAfterEvidence(error, saveResult, reason);
        }
        if (provenanceRefreshRequired) {
          console.warn(`[atomic-reassessment] required DTC provenance reassessment failed for ${jobId}:`, error.message);
          throw new Error('This diagnosis predates DTC provenance enforcement and could not be safely refreshed. Re-run Diagnose before relying on an unverified diagnosis.');
        }
        throw error;
      }
    }

    if (!current) throw new Error('Diagnostic reassessment could not be persisted');
    if (needsDtcProvenanceReassessment(current)) {
      throw new Error('This diagnosis predates DTC provenance enforcement. Re-run Diagnose before relying on an unverified diagnosis.');
    }
    if (current.diagnosis?.stale === true || hasNewEvidenceSinceDiagnosis(current)) {
      throw failClosedAfterEvidence(new Error('Diagnosis remains stale after reassessment'), saveResult, reason);
    }

    // A safety-only result is a successful restriction, not a new diagnosis.
    // Retain the established 409 contract and report the committed evidence.
    if (hasPersistedSafetyHold(current.diagnosis?.result)) {
      throw Object.assign(new Error('DO NOT DRIVE — safety hold remains active. No fresh diagnosis is available.'), {
        code: 'SAFETY_HOLD_ACTIVE', statusCode: 409,
        safetyDisposition: 'DO_NOT_DRIVE',
        evidenceSaved: saveResult.saved.length > 0,
        evidenceSavedCount: saveResult.saved.length, evidenceReusedCount: saveResult.reused.length,
        savedEvidence: saveResult.saved, reusedEvidence: saveResult.reused,
        diagnosisStale: current.diagnosis?.stale === true, reassessmentReason: reason
      });
    }

    const job = await recordUnverifiedDiagnosis(jobId, shopId);
    if (!job) throw Object.assign(new Error('Job not found'), { statusCode: 404 });

    return {
      job,
      savedEvidence: saveResult.saved,
      reusedEvidence: saveResult.reused,
      evidenceSavedCount: saveResult.saved.length,
      evidenceReusedCount: saveResult.reused.length,
      reassessmentReason: job.diagnosis?.result?.reassessment?.reason || job.diagnosis?.reassessmentReason || null,
      reassessmentApplied: job.diagnosis?.result?.reassessment?.applied === true
    };
  });
}

module.exports = {
  MAX_ATOMIC_EVIDENCE_ITEMS,
  normalizeAtomicEvidence,
  normalizeEvidenceBatch,
  evidenceFingerprint,
  withJobMutationLock,
  persistEvidenceBatch,
  atomicUnverifiedDiagnosis,
  failClosedAfterEvidence
};
