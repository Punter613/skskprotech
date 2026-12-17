'use strict';

// Honest fallback when the AI produced no usable diagnostic candidate even after
// one stricter retry. It never names a cause. Tests are deterministic, generic,
// non-invasive verification steps chosen from the symptom wording only.

const { INSUFFICIENT_EVIDENCE_STATUS } = require('./diagnostic.candidate');

const INSUFFICIENT_EVIDENCE_NOTES = 'The fault cannot be pinpointed from the information provided; more data is needed. '
  + 'Helpful additional data: stored, pending and history codes with freeze-frame from a scan tool; exactly when the symptom occurs '
  + '(speed, load, engine temperature, throttle tip-in or release, shifting, braking, turning, bumps); how long it has been present; '
  + 'and any recent repairs, maintenance or modifications. No cause has been assigned and no repair is authorized.';

const VERIFY_COMPLAINT = 'Verify the complaint: reproduce the symptom with the customer description in hand and record the exact operating conditions when it occurs.';
const SCAN_CODES = 'Scan all modules with a scan tool and record stored, pending and history codes plus freeze-frame data.';
const RECORD_HISTORY = 'Record recent repairs, maintenance and any modifications before code- or component-specific diagnosis.';

const CATEGORY_TESTS = Object.freeze([
  {
    category: 'NOISE',
    pattern: /\b(?:clunk|klunk|thump|knock|rattle|bang|clank|pop|squeak|creak|grind|grinding|noise|sound)\w*\b/i,
    tests: [
      'With the vehicle safely supported, visually inspect engine and transmission mounts for cracks, separation or excessive movement.',
      'Check suspension and steering joints, bushings and links for play, looseness or damage.',
      'Inspect exhaust hangers, heat shields and underbody components for contact or looseness.',
      'Check axle shaft joints and boots for play, damage or grease loss.'
    ]
  },
  {
    category: 'VIBRATION',
    pattern: /\b(?:vibrat|shake|shudder|shimmy|wobble)\w*\b/i,
    tests: [
      'Inspect tires and wheels for damage, uneven wear, correct pressure and lug-nut security.',
      'Note whether the vibration follows vehicle speed, engine speed or braking during a controlled road test.',
      'Check suspension and steering joints and bushings for play or damage.'
    ]
  },
  {
    category: 'LEAK',
    pattern: /\b(?:leak|drip|puddle|seep)\w*\b/i,
    tests: [
      'Identify the fluid by color, smell and location, and check all fluid levels.',
      'Clean the suspected area and re-inspect after a controlled run to locate the source.'
    ]
  },
  {
    category: 'START_IDLE',
    pattern: /\b(?:no[- ]start|won'?t start|crank|stall|rough idle|idle|hesitat|misfire)\w*\b/i,
    tests: [
      'Test battery state of charge and cranking voltage, and check battery terminals and grounds.',
      'Monitor live engine data (fuel trims, misfire counters, coolant temperature) with a scan tool while reproducing the symptom.'
    ]
  }
]);

function symptomCategories(observations = []) {
  const text = (Array.isArray(observations) ? observations : [observations]).map(value => String(value ?? '')).join(' ');
  return CATEGORY_TESTS.filter(entry => entry.pattern.test(text));
}

function insufficientEvidenceTests(observations = []) {
  const categoryTests = symptomCategories(observations).flatMap(entry => entry.tests);
  return [...new Set([VERIFY_COMPLAINT, SCAN_CODES, ...categoryTests, RECORD_HISTORY])];
}

function buildInsufficientEvidenceDiagnosis(observations = []) {
  return {
    urgency: 'soon',
    safetyRisk: false,
    primaryCause: '',
    secondaryCauses: [],
    codeExplanations: {},
    probability: [],
    knownIssues: [],
    repairSteps: [],
    proTips: [],
    recommendedTests: insufficientEvidenceTests(observations),
    additionalChecks: [],
    estimatedRepairTime: 'N/A',
    notes: INSUFFICIENT_EVIDENCE_NOTES,
    diagnosticStatus: INSUFFICIENT_EVIDENCE_STATUS,
    repairAuthorized: false
  };
}

const INSUFFICIENT_EVIDENCE_CONFIDENCE = Object.freeze({ percentage: null, rating: 'UNKNOWN', basis: INSUFFICIENT_EVIDENCE_STATUS });

module.exports = {
  INSUFFICIENT_EVIDENCE_NOTES,
  INSUFFICIENT_EVIDENCE_CONFIDENCE,
  insufficientEvidenceTests,
  buildInsufficientEvidenceDiagnosis
};
