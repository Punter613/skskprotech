'use strict';

const { isMeaningfulTestResult } = require('./test.evidence.roles');

const INVALID_CANDIDATE_PATTERNS = Object.freeze([
  /^manual inspection required$/i,
  /^unable to determine(?:\s*[—-]\s*)?manual inspection required$/i
]);

function clean(value, max = 500) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function candidateFromResult(result = {}) {
  const direct = clean(result?.primaryCause || result?.diagnosis, 300);
  if (direct) return direct;

  const ranked = Array.isArray(result?.probability) ? result.probability : [];
  const best = ranked
    .map(item => ({ cause: clean(item?.cause, 300), likelihood: Number(item?.likelihood) || 0 }))
    .filter(item => item.cause)
    .sort((a, b) => b.likelihood - a.likelihood)[0];

  return best?.cause || '';
}

// B15 (EVID-001): a placeholder answer ("Unknown", "N/A", "TBD", "?") is not a
// diagnostic candidate. The same placeholder set used for mechanic test
// results applies, plus cause-specific non-answers.
const PLACEHOLDER_CANDIDATES = new Set([
  'none', 'nothing', 'null', 'undefined', 'undetermined', 'not determined', 'indeterminate',
  'unknown cause', 'unknown fault', 'unknown issue', 'cause unknown', 'no diagnosis', 'no cause',
  'no candidate', 'not applicable', 'n a', 'cannot determine', 'unable to determine', 'insufficient information'
]);

function isPlaceholderCandidate(candidate) {
  if (!isMeaningfulTestResult(candidate)) return true;
  const normalized = candidate.toLowerCase()
    .replace(/^[^\p{L}\p{N}]+/gu, '')
    .replace(/[^\p{L}\p{N}]+$/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return PLACEHOLDER_CANDIDATES.has(normalized);
}

function isValidDiagnosticCandidate(value) {
  const candidate = clean(value, 300);
  if (!candidate) return false;
  if (isPlaceholderCandidate(candidate)) return false;
  return !INVALID_CANDIDATE_PATTERNS.some(pattern => pattern.test(candidate));
}

function assertValidDiagnosticResult(result = {}, message = 'A valid persisted diagnostic candidate is required') {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(message);
  if (result.generationFailed === true || result.parseFailed === true) throw new Error(message);
  // Historical reassessment records may have a safety-only placeholder in
  // primaryCause. It is not a candidate and cannot authorize VERIFY.
  if (result.diagnosticStatus === 'SAFETY_TRIAGE_ONLY' && result.diagnosisGenerated === false) throw new Error(message);

  const candidate = candidateFromResult(result);
  if (!isValidDiagnosticCandidate(candidate)) throw new Error(message);
  return candidate;
}

// An honest "cannot be pinpointed" diagnosis carries no candidate at all. It may
// be persisted so the mechanic can record tests, but it can never be verified,
// estimated or repair-authorized: those paths still require a valid candidate.
const INSUFFICIENT_EVIDENCE_STATUS = 'INSUFFICIENT_EVIDENCE';

function isInsufficientEvidenceResult(result = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  if (result.diagnosticStatus !== INSUFFICIENT_EVIDENCE_STATUS) return false;
  if (result.generationFailed === true || result.parseFailed === true) return false;
  if (result.repairAuthorized === true) return false;
  if (candidateFromResult(result)) return false;
  return true;
}

// A server-established safety-only hold is persistable evidence,
// never a diagnostic candidate or permission to proceed to commercial work.
function isSafetyOnlyHoldResult(result = {}) {
  return !!result && typeof result === 'object' && !Array.isArray(result) &&
    ((['DETERMINISTIC_PROVISIONAL_HOLD', 'DETERMINISTIC_REPORTED_HOLD'].includes(result.safetyAuthority) &&
      result.safetyTriage === 'DETERMINISTIC') ||
     (['MODEL_SIGNAL_PRECAUTIONARY_HOLD', 'PRIOR_LIFECYCLE_PRECAUTIONARY_HOLD'].includes(result.safetyAuthority) && result.safetyTriage === 'PRECAUTIONARY')) &&
    result.diagnosticStatus === 'SAFETY_TRIAGE_ONLY' &&
    result.diagnosisGenerated === false &&
    result.driveDisposition === 'DO_NOT_DRIVE' &&
    result.safetyRisk === true && result.urgency === 'immediate' &&
    result.repairAuthorized === false &&
    result.generationFailed !== true && result.parseFailed !== true &&
    !candidateFromResult(result);
}

module.exports = {
  INSUFFICIENT_EVIDENCE_STATUS,
  isInsufficientEvidenceResult,
  isSafetyOnlyHoldResult,
  INVALID_CANDIDATE_PATTERNS,
  candidateFromResult,
  isValidDiagnosticCandidate,
  assertValidDiagnosticResult
};
