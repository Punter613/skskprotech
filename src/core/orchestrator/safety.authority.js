'use strict';

const { criticalSafetyResult } = require('./reported.safety');

// Only server-derived, current-case deterministic evidence may establish
// this provisional hold. Provider safetyRisk, patterns, request flags and
// unchecked TAG data cannot establish or clear this authority.
function hasDeterministicSafetyHold({ localSafetyTriggered, tag } = {}) {
  return localSafetyTriggered === true ||
    (tag?.status === 'CHECKED' && Array.isArray(tag.overrides) &&
     tag.overrides.some(item => item?.severity === 'CRITICAL'));
}

const HOLD_WARNING = 'A critical deterministic safety finding requires professional inspection. DO NOT DRIVE until a qualified mechanic assesses the condition and clears the restriction. If moving, stop as safely as possible and arrange towing.';

// No per-component clearance inference: critical maintenance and immediate
// hazards are not synonymous. Until the disposition mapping is reviewed,
// hold operation conservatively; no repair is authorized or cause confirmed.
function deterministicSafetyHoldResult(dtcProvenance) {
  return {
    ...criticalSafetyResult({}, dtcProvenance),
    primaryCause: '',
    safetyWarning: HOLD_WARNING,
    notes: HOLD_WARNING,
    recommendedTests: [HOLD_WARNING],
    safetyAuthority: 'DETERMINISTIC_PROVISIONAL_HOLD'
  };
}

module.exports = { hasDeterministicSafetyHold, deterministicSafetyHoldResult };
