'use strict';

const PLACEHOLDER_RESULTS = new Set([
  '?', '??', '???', 'unknown', 'tbd', 'pending', 'n/a', 'na',
  'not sure', 'unsure', 'uncertain', 'maybe', 'possibly', 'probably',
  'not tested', 'not performed'
]);

const TEST_EVIDENCE_ROLES = Object.freeze({
  NEUTRAL: 'NEUTRAL',
  SUPPORTS: 'SUPPORTS',
  REFUTES: 'REFUTES',
  CONFIRMS: 'CONFIRMS'
});

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function isMeaningfulTestResult(value) {
  const result = clean(value);
  if (!result || !/[\p{L}\p{N}]/u.test(result)) return false;

  // Treat punctuation-wrapped placeholder tokens as the same placeholder. This
  // strips only leading/trailing non-alphanumeric characters for the comparison;
  // the persisted mechanic result itself is left unchanged.
  const placeholderCandidate = result
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+/gu, '')
    .replace(/[^\p{L}\p{N}]+$/gu, '')
    .trim();

  return !PLACEHOLDER_RESULTS.has(placeholderCandidate);
}

function normalizeEvidenceRole(value) {
  const raw = clean(value).toUpperCase().replace(/[\s-]+/g, '_');
  if (!raw) return TEST_EVIDENCE_ROLES.NEUTRAL;

  const aliases = {
    OBSERVED: TEST_EVIDENCE_ROLES.NEUTRAL,
    OBSERVED_NEUTRAL: TEST_EVIDENCE_ROLES.NEUTRAL,
    NEUTRAL: TEST_EVIDENCE_ROLES.NEUTRAL,
    SUPPORT: TEST_EVIDENCE_ROLES.SUPPORTS,
    SUPPORTS: TEST_EVIDENCE_ROLES.SUPPORTS,
    REFUTE: TEST_EVIDENCE_ROLES.REFUTES,
    REFUTES: TEST_EVIDENCE_ROLES.REFUTES,
    CONFIRM: TEST_EVIDENCE_ROLES.CONFIRMS,
    CONFIRMS: TEST_EVIDENCE_ROLES.CONFIRMS,
    CONFIRMED: TEST_EVIDENCE_ROLES.CONFIRMS
  };
  return aliases[raw] || null;
}

function normalizeFault(value) {
  return clean(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isVerificationEligibleTest(test = {}) {
  return normalizeEvidenceRole(test.evidenceRole) === TEST_EVIDENCE_ROLES.CONFIRMS
    && isMeaningfulTestResult(test.result)
    && !!clean(test.confirmedFault);
}

function testConfirmsFault(test = {}, confirmedCause = '') {
  if (!isVerificationEligibleTest(test)) return false;
  const testFault = normalizeFault(test.confirmedFault);
  const requestedFault = normalizeFault(confirmedCause);
  return !!testFault && !!requestedFault && testFault === requestedFault;
}

module.exports = {
  TEST_EVIDENCE_ROLES, isMeaningfulTestResult, normalizeEvidenceRole,
  normalizeFault, isVerificationEligibleTest, testConfirmsFault
};
