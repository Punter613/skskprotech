'use strict';

const { isMeaningfulTestResult } = require('./test.evidence.roles');

const INVALID_CANDIDATE_PATTERNS = Object.freeze([
  /^manual inspection required$/i,
  /^unable to determine(?:\s*[—-]\s*)?manual inspection required$/i,
  // Stride J2 R1 (owner ruling Brian, Dec 26 2026): whole-phrase non-answers.
  // None names a part or a fault, so the result is INSUFFICIENT_EVIDENCE.
  // Whole phrase only: "Insufficient fuel pressure from weak pump" is a cause.
  /^(?:insufficient|not enough|inadequate|limited)\s+(?:diagnostic\s+)?(?:data|evidence|information|info)(?:\s+(?:provided|available|to\s+(?:diagnose|determine)(?:\s+(?:the\s+)?(?:cause|fault))?))?$/i,
  /^(?:more|additional|further)\s+(?:diagnostic\s+)?(?:data|evidence|information|info|testing)\s+(?:is\s+)?(?:needed|required)$/i,
  /^(?:need|needs)\s+(?:more|additional|further)\s+(?:diagnostic\s+)?(?:data|evidence|information|info|testing)$/i,
  /^(?:cannot|can\s*not|can.t|unable\s+to)\s+be\s+determined(?:\s+without\s+(?:further|more|additional)\s+(?:testing|diagnosis|data|information|inspection))?$/i,
  /^(?:further|more|additional)\s+diagnosis\s+(?:is\s+)?(?:needed|required)$/i,
  /^(?:unable\s+to|cannot|can\s*not|can.t)\s+diagnose(?:\s+(?:the\s+)?(?:fault|issue|problem|cause))?$/i,
  /^no\s+diagnosis\s+(?:is\s+)?possible$/i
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
  const candidate = clean(value, 300).replace(/[.!\s]+$/, '');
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
