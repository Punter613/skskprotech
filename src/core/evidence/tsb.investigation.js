'use strict';

const { applyTsbWeights } = require('../../brain/tsb.weight.engine');

function tsbInvestigationEnabled(env = process.env) {
  return env.SKSK_TSB_INVESTIGATION_ENABLED === 'true';
}

// A fresh response advisory. It is intentionally not part of the persisted
// diagnosis contract, evidence packet, candidate probability, or verification.
// No advisory is safer than incomplete identity, applicability or safety risk.
function buildTsbInvestigation(result, vehicle, reviewedReferences) {
  if (!result || result.diagnosticStatus !== 'UNVERIFIED' || result.diagnosisGenerated !== true ||
      result.safetyRisk !== false || result.driveDisposition !== 'NOT_ASSESSED' ||
      result.safetyTriage || result.safetyAdvisories?.length || result.vehicleConfiguration?.guardApplied ||
      result.vehicleIdentity?.mismatches?.length || result.primaryCauseFlaggedForReview ||
      !Array.isArray(reviewedReferences) || !reviewedReferences.length) return null;
  const candidates = result.probability;
  if (!Array.isArray(candidates) || !candidates.length || candidates.length > 12 ||
      candidates.some(item => typeof item?.cause !== 'string' || !item.cause.trim() ||
        !Number.isFinite(item.likelihood) || item.likelihood < 0 || item.likelihood > 100)) return null;
  const weighted = applyTsbWeights(candidates.map(item => ({
    cause: item.cause, rawScore: item.likelihood / 100, possibleIssues: [item.cause]
  })), vehicle, reviewedReferences, { sortByRankScore: true, requireReviewed: true });
  if (!weighted.some(item => item.tsbTier === 'SUPPORTS' && item.tsbRefs.length)) return null;
  return {
    mode: 'TSB_INVESTIGATION_ONLY',
    candidates: weighted.map(item => ({
      cause: item.cause,
      ...(item.tsbTier === 'SUPPORTS' && item.tsbRefs.length ? {
        support: 'SUPPORTS',
        bulletins: item.tsbRefs.map(ref => ({ bulletinNumber: ref.bulletinNumber, sourceUrl: ref.sourceUrl }))
      } : {})
    }))
  };
}

module.exports = { tsbInvestigationEnabled, buildTsbInvestigation };
