'use strict';

const {
  normalizeDtcEvidence,
  trustedDtcCodes,
  summarizeDtcProvenance,
  DTC_SOURCES
} = require('./dtc.provenance');
const { assertValidDiagnosticResult, candidateFromResult, isValidDiagnosticCandidate } = require('./diagnostic.candidate');
const { formatUnverifiedLikelihood, UNVERIFIED_LIKELIHOOD_LABEL } = require('../../contracts/likelihood.wording');

const SCHEMA_VERSION = 1;
const STATE = 'UNVERIFIED_DIAGNOSIS';

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function clean(value, max = 1000) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function list(values, maxItems = 12, maxLen = 500) {
  return (Array.isArray(values) ? values : [])
    .map(value => clean(value, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function jobDtcEvidence(job = {}) {
  if (Array.isArray(job.intake?.dtcEvidence) && job.intake.dtcEvidence.length) {
    return normalizeDtcEvidence(job.intake.dtcEvidence);
  }
  return normalizeDtcEvidence(job.intake?.obdCodes || [], {
    fallbackSource: DTC_SOURCES.LEGACY_UNSPECIFIED
  });
}

function normalizeConfidence(result = {}) {
  return require('./confidence').normalizeConfidence(result.diagnosticConfidence);
}

// The unverified-diagnosis confidence is an estimate, never a test result.
// It carries the shared display text so API consumers render one wording.
function unverifiedConfidence(result = {}) {
  const confidence = normalizeConfidence(result);
  return {
    ...confidence,
    verificationStatus: 'UNVERIFIED',
    likelihoodText: formatUnverifiedLikelihood(confidence.percentage),
    likelihoodLabel: UNVERIFIED_LIKELIHOOD_LABEL
  };
}

function selectMostLikelyCause(result = {}) {
  return assertValidDiagnosticResult(result, 'Unverified diagnosis requires a persisted diagnostic candidate');
}

function completedTestNames(job = {}) {
  return new Set((job.tests || []).map(test => clean(test?.name, 500).toLowerCase()).filter(Boolean));
}

function remainingVerificationSteps(job = {}, result = {}) {
  const completed = completedTestNames(job);
  const recommended = list(result.recommendedTests || result.tests || result.confirmWithTests, 20, 800);
  return recommended.filter(step => !completed.has(step.toLowerCase())).slice(0, 12);
}

function buildRationale(job = {}, result = {}, mostLikelyCause) {
  const reasons = [];
  const dtcEvidence = jobDtcEvidence(job);
  const dtcs = trustedDtcCodes(dtcEvidence);
  const dtcSummary = summarizeDtcProvenance(dtcEvidence);
  const customer = list(job.intake?.customerStates, 6, 300);
  const mechanic = list(job.intake?.mechanicNotices, 6, 300);
  const ranked = Array.isArray(result.probability) ? result.probability : [];
  const matching = ranked.find(item => clean(item?.cause, 300).toLowerCase() === mostLikelyCause.toLowerCase()) || ranked[0];

  if (dtcs.length) reasons.push(`Verified scan-tool DTC context: ${dtcs.join(', ')}`);
  if (dtcSummary.excludedCount) reasons.push(`${dtcSummary.excludedCount} entered DTC record${dtcSummary.excludedCount === 1 ? ' was' : 's were'} excluded because the source was not verified scan-tool evidence.`);
  if (customer.length) reasons.push(`Customer symptoms: ${customer.join(' | ')}`);
  if (mechanic.length) reasons.push(`Mechanic observations: ${mechanic.join(' | ')}`);
  if (matching?.cause) {
    // Ruling 8: an estimated likelihood is shown only with the shared wording.
    const likelihoodText = formatUnverifiedLikelihood(matching.likelihood);
    reasons.push(likelihoodText
      ? `Candidate ranking: ${clean(matching.cause, 300)} at ${likelihoodText}`
      : `Candidate ranking: ${clean(matching.cause, 300)}`);
  }
  if (result.notes) reasons.push(clean(result.notes, 500));
  return reasons.slice(0, 8);
}

function uniqueAlternatives(values = [], mostLikelyCause = '') {
  const primaryKey = clean(mostLikelyCause, 300).toLowerCase();
  const seen = new Set();
  return values.filter(value => {
    const cleaned = clean(value, 300);
    const key = cleaned.toLowerCase();
    if (!key || key === primaryKey || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 5);
}

function buildPossibleCauseChain(job = {}, result = {}) {
  const candidates = [
    clean(result.primaryCause, 300),
    ...list(result.secondaryCauses, 8, 300),
    ...(Array.isArray(result.probability) ? result.probability.map(item => clean(item?.cause, 300)) : [])
  ].filter(Boolean);
  const unique = [...new Map(candidates.map(value => [value.toLowerCase(), value])).values()];
  const pressureDrivers = unique.filter(value => /\bpcv\b|positive crankcase|crankcase pressure|crankcase ventilation/i.test(value));
  const leakPoints = unique.filter(value => /valve cover|oil filter housing|oil (?:leak|leaking)|gasket (?:leak|breach)|seal (?:leak|failure)/i.test(value));
  const observations = [
    ...list(job.intake?.customerStates, 8, 300),
    ...list(job.intake?.mechanicNotices, 8, 300)
  ];
  const consequences = observations.filter(value => /smoke|burning oil|oil.+exhaust|exhaust.+oil|hot (?:exhaust|surface)/i.test(value));

  if (!pressureDrivers.length && leakPoints.length < 2) return null;
  if (!leakPoints.length) return null;

  return Object.freeze({
    status: 'HYPOTHESIS_ONLY',
    pressureDrivers: pressureDrivers.slice(0, 3),
    leakPoints: leakPoints.slice(0, 5),
    observedConsequences: consequences.slice(0, 5),
    warning: 'Possible causal relationships only. Each fault remains independently unverified until physical evidence confirms it.'
  });
}

function reassessmentSummary(job, mostLikelyCause) {
  const current = job.diagnosis;
  const prior = job.diagnosisHistory?.at(-1);
  if (!prior || Number(current.revision) !== Number(prior.revision || 1) + 1) return null;
  const start = Date.parse(prior.recordedAt);
  const end = Date.parse(current.recordedAt);
  const observations = (job.tests || []).filter(test => {
    const at = Date.parse(test.recordedAt);
    return at > start && at <= end;
  }).map(({ name, result, evidenceRole, confirmedFault }) => ({
    name, result, evidenceRole: evidenceRole || 'NEUTRAL', confirmedFault
  }));
  if (!observations.length) return null;

  // Avoid resurfacing superseded pre-provenance guidance or old safety instructions.
  const comparable = current.reassessmentReason === 'NEW_TEST_EVIDENCE' &&
    prior.evidencePacket?.schemaVersion >= 2 &&
    current.result.driveDisposition !== 'DO_NOT_DRIVE' && prior.result?.driveDisposition !== 'DO_NOT_DRIVE';
  const candidate = comparable ? candidateFromResult(prior.result) : '';
  const previousCause = isValidDiagnosticCandidate(candidate) ? candidate : null;
  return {
    fromRevision: Number(prior.revision) || 1,
    previousCause,
    sameLead: previousCause ? previousCause.toLowerCase() === mostLikelyCause.toLowerCase() : null,
    observations
  };
}

function buildUnverifiedDiagnosis(job = {}, recordedAt = new Date().toISOString()) {
  const result = job.diagnosis?.result;
  if (!result) throw new Error('Unverified diagnosis requires a persisted diagnosis');

  const mostLikelyCause = selectMostLikelyCause(result);
  const evidencePacket = job.diagnosis?.evidencePacket || {};
  const evidence = result.evidence || {};
  const dtcEvidence = jobDtcEvidence(job);
  const alternatives = uniqueAlternatives([
    ...list(result.secondaryCauses, 5, 300),
    ...(Array.isArray(result.probability) ? result.probability.map(item => clean(item?.cause, 300)) : [])
  ], mostLikelyCause);

  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    state: STATE,
    jobId: clean(job.jobId, 120),
    recordedAt,
    mostLikelyCause,
    reassessmentSummary: reassessmentSummary(job, mostLikelyCause),
    confidence: unverifiedConfidence(result),
    alternatives,
    possibleCauseChain: buildPossibleCauseChain(job, result),
    whySkskThinksThis: buildRationale(job, result, mostLikelyCause),
    whatRemainsUnverified: remainingVerificationSteps(job, result),
    evidenceUsed: {
      vehicle: clone(evidencePacket.vehicle || job.vehicle || {}),
      dtcs: trustedDtcCodes(dtcEvidence),
      dtcProvenance: summarizeDtcProvenance(dtcEvidence),
      customerStates: list(job.intake?.customerStates, 8, 400),
      mechanicNotices: list(job.intake?.mechanicNotices, 8, 400),
      recordedTests: clone(job.tests || []),
      oemReferenceCount: Array.isArray(evidence.oem) ? evidence.oem.length : Array.isArray(evidencePacket.oemReferences) ? evidencePacket.oemReferences.length : 0,
      tsbReferenceCount: Array.isArray(evidence.tsbs) ? evidence.tsbs.length : Array.isArray(evidencePacket.tsbReferences) ? evidencePacket.tsbReferences.length : 0,
      evidencePacketSchemaVersion: evidencePacket.schemaVersion ?? null
    },
    physicallyVerified: false,
    repairAuthorized: false,
    estimateReady: false,
    learningEligible: false,
    warning: 'This diagnosis has not been physically verified. It does not authorize a repair and does not unlock Estimate.'
  });
}

module.exports = {
  SCHEMA_VERSION,
  STATE,
  buildUnverifiedDiagnosis,
  normalizeConfidence,
  selectMostLikelyCause,
  remainingVerificationSteps,
  uniqueAlternatives,
  buildPossibleCauseChain,
  jobDtcEvidence
};
