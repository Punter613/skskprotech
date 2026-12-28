/* Shared likelihood wording (Brian's ruling 8, Dec 26 2026).
 *
 * "Likelihood presentation: keep %, wording '% likelihood without verified
 * test'."
 *
 * This file is the ONE place the wording lives. The browser loads it as
 * window.SKSKLikelihood; the backend requires the same file through
 * src/contracts/likelihood.wording.js. Every rendered percentage of a
 * candidate cause must come from formatUnverifiedLikelihood (or
 * describeLikelihood), so an estimated likelihood can never be shown bare or
 * next to "confirmed", "diagnosed" or "verified".
 *
 * A test-verified finding is a different fact: it never carries the
 * unverified wording and never shows a percentage.
 *
 * Pure (no DOM) so Node tests can exercise it directly.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SKSKLikelihood = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const UNVERIFIED_LIKELIHOOD_LABEL = 'likelihood without verified test';
  const VERIFIED_FINDING_LABEL = 'Test-verified finding';
  const VERIFICATION_STATUS = Object.freeze({ UNVERIFIED: 'UNVERIFIED', TEST_VERIFIED: 'TEST_VERIFIED' });
  // Words that would present an estimate as confirmation. The label itself
  // ("without verified test") is the only permitted use of "verified" beside
  // an unverified percentage.
  const CONFIRMATION_WORDS = /\b(confirmed|diagnosed|verified)\b/i;

  function percentOf(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  // "62% likelihood without verified test", or '' when there is no number.
  function formatUnverifiedLikelihood(value) {
    const pct = percentOf(value);
    return pct === null ? '' : pct + '% ' + UNVERIFIED_LIKELIHOOD_LABEL;
  }

  function isTestVerified(entry) {
    return !!entry && typeof entry === 'object' && entry.verificationStatus === VERIFICATION_STATUS.TEST_VERIFIED;
  }

  // Display text for one candidate entry ({ cause, likelihood, verificationStatus? }).
  // Only an entry the server marked TEST_VERIFIED reads as a verified finding;
  // anything else (missing marker included) reads as an unverified estimate.
  function describeLikelihood(entry) {
    if (isTestVerified(entry)) return VERIFIED_FINDING_LABEL;
    return formatUnverifiedLikelihood(entry && typeof entry === 'object' ? entry.likelihood : entry);
  }

  // Contract annotation for API responses that carry candidate likelihoods.
  function annotateCandidate(entry, { testVerified = false } = {}) {
    const base = entry && typeof entry === 'object' ? entry : {};
    if (testVerified) {
      return { ...base, verificationStatus: VERIFICATION_STATUS.TEST_VERIFIED, likelihoodText: VERIFIED_FINDING_LABEL };
    }
    return {
      ...base,
      verificationStatus: VERIFICATION_STATUS.UNVERIFIED,
      likelihoodText: formatUnverifiedLikelihood(base.likelihood)
    };
  }

  // True when a piece of rendered text shows an unverified percentage as if it
  // were confirmation, or shows a candidate percentage without the label.
  function violatesUnverifiedWording(text) {
    const value = String(text == null ? '' : text);
    const percents = value.match(/\d{1,3}(?:\.\d+)?\s*%/g) || [];
    if (!percents.length) return false;
    if (!value.includes(UNVERIFIED_LIKELIHOOD_LABEL)) return true;
    const stripped = value.split(UNVERIFIED_LIKELIHOOD_LABEL).join('');
    return CONFIRMATION_WORDS.test(stripped);
  }

  return Object.freeze({
    UNVERIFIED_LIKELIHOOD_LABEL,
    VERIFIED_FINDING_LABEL,
    VERIFICATION_STATUS,
    CONFIRMATION_WORDS,
    formatUnverifiedLikelihood,
    describeLikelihood,
    annotateCandidate,
    isTestVerified,
    violatesUnverifiedWording
  });
});
