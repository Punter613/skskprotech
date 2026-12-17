'use strict';

const { criticalSafetyResult } = require('./reported.safety');

// Explicit inventory of the existing CRITICAL TAG rule dispositions.
// This retains the owner's conservative policy from #305. No metric is
// certified as a permanent physical hazard class or clearance criterion.
const TAG_CRITICAL_DISPOSITIONS = Object.freeze(Object.fromEntries([
  'brakes.padThickness', 'brakes.rotorRunout',
  'timing_belt.mileage', 'timing_belt.age', 'tires.treadDepth',
  'engine_oil.level', 'coolant.level', 'transmission.slipDetected',
  'steering.play', 'steering.leak', 'electrical.alternatorOutput',
  'exhaust.leakBeforeCatalytic', 'exhaust.carbonMonoxide'
].map(rule => [rule, 'DO_NOT_DRIVE'])));

function tagDrivingDisposition(tag) {
  if (tag?.status !== 'CHECKED' || !Array.isArray(tag.overrides)) return 'NOT_ASSESSED';
  for (const override of tag.overrides) {
    if (override?.severity !== 'CRITICAL') continue;
    const rule = `${override.component}.${override.metric}`;
    // Unmapped future critical rules fail closed; the catalog inventory test
    // forces explicit review before the next rule change can merge.
    if (!Object.hasOwn(TAG_CRITICAL_DISPOSITIONS, rule) ||
        TAG_CRITICAL_DISPOSITIONS[rule] === 'DO_NOT_DRIVE') return 'DO_NOT_DRIVE';
  }
  return 'NOT_ASSESSED';
}

// Only server-derived, current-case deterministic evidence establishes
// deterministic authority. The provider signal is a separate input.
function hasDeterministicSafetyHold({ localSafetyTriggered, tag } = {}) {
  return localSafetyTriggered === true || tagDrivingDisposition(tag) === 'DO_NOT_DRIVE';
}

function hasModelSafetySignal(parsed) {
  return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
    Object.hasOwn(parsed, 'safetyRisk') && parsed.safetyRisk === true;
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

const MODEL_WARNING = 'The AI flagged a possible safety risk that has not been independently verified. As a precaution, DO NOT DRIVE until a qualified mechanic assesses the condition and clears the restriction. If moving, stop as safely as possible and arrange towing for professional inspection. No fault or repair is confirmed.';

function modelSafetyHoldResult(dtcProvenance) {
  return {
    ...criticalSafetyResult({}, dtcProvenance),
    primaryCause: '',
    safetyWarning: MODEL_WARNING,
    notes: MODEL_WARNING,
    recommendedTests: [MODEL_WARNING],
    safetyAuthority: 'MODEL_SIGNAL_PRECAUTIONARY_HOLD',
    safetyTriage: 'PRECAUTIONARY'
  };
}

module.exports = { TAG_CRITICAL_DISPOSITIONS, tagDrivingDisposition, hasDeterministicSafetyHold, deterministicSafetyHoldResult, hasModelSafetySignal, modelSafetyHoldResult };
