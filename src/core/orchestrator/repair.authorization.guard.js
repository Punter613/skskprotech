'use strict';

function clean(value) {
  return String(value || '').trim();
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value == null || value === '') return [];
  return [value];
}

// The guard is a policy check, not persistence attestation. The HTTP
// estimate boundary separately requires the canonical stored VERIFIED_CASE.
const { isMeaningfulTestResult, normalizeFault, testConfirmsFault } = require('../evidence/test.evidence.roles');

function meaningfulText(value) {
  return typeof value === 'string' && isMeaningfulTestResult(value);
}

function canonicalId(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function normalizeVerification(input = {}) {
  const rawFaults = asArray(input.verifiedFaults || input.verifiedRepairs || input.confirmedFaults);
  const diagnosticTests = Array.isArray(input.diagnosticTests) ? input.diagnosticTests : [];
  const explicitVerified = input.diagnosisVerified === true && input.verificationStatus === 'VERIFIED';
  const verifiedFaults = rawFaults.filter(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const fault = item.cause ?? item.component;
    if (!meaningfulText(fault) || !meaningfulText(item.finding)) return false;
    if (item.component != null && (!meaningfulText(item.component) || normalizeFault(item.component) !== normalizeFault(fault))) return false;
    return true;
  });
  const ids = Array.isArray(input.evidenceTestIds) ? input.evidenceTestIds.map(canonicalId) : [];
  const selectedIds = new Set(ids);
  const byId = new Map();
  const ambiguousIds = new Set();
  for (const item of diagnosticTests) {
    const id = canonicalId(item?.id);
    if (!id) continue;
    if (byId.has(id)) ambiguousIds.add(id);
    byId.set(id, item);
  }
  const selected = ids.map(id => byId.get(id));
  const confirms = (test, fault) => test?.evidenceRole === 'CONFIRMS' &&
    meaningfulText(test.result) && meaningfulText(test.confirmedFault) &&
    testConfirmsFault(test, fault.cause ?? fault.component);
  const boundedEvidence = verifiedFaults.length > 0 && verifiedFaults.length === rawFaults.length &&
    ids.length > 0 && ids.length === selectedIds.size &&
    ids.every(id => id && !ambiguousIds.has(id)) &&
    selected.every(test => verifiedFaults.some(fault => confirms(test, fault))) &&
    verifiedFaults.every(fault => selected.some(test => confirms(test, fault)));

  return {
    status: explicitVerified && boundedEvidence ? 'VERIFIED' : 'UNVERIFIED',
    verifiedFaults,
    diagnosticTests,
    explicitVerified
  };
}

function evaluateRepairAuthorization(input = {}) {
  const verification = normalizeVerification(input);
  const authorized = verification.status === 'VERIFIED' && verification.explicitVerified && verification.verifiedFaults.length > 0;

  return {
    authorized,
    status: authorized ? 'REPAIR_AUTHORIZED' : 'DIAGNOSIS_REQUIRED',
    reason: authorized
      ? 'The mechanic explicitly verified at least one bounded fault for repair.'
      : 'Repair authorization requires explicit VERIFIED status, a bounded fault and selected, meaningful CONFIRMS evidence tied to that fault.',
    verification,
    repairScope: authorized ? verification.verifiedFaults : []
  };
}

function buildStagedRepairPlan(items = []) {
  return asArray(items)
    .map((item, index) => {
      const source = typeof item === 'string' ? { component: item } : (item || {});
      const safety = Number(source.safetyPriority || source.safety || 0);
      const damage = Number(source.damagePropagationRisk || source.damageRisk || 0);
      const dependency = Number(source.repairDependencyRisk || source.dependencyRisk || 0);
      const leverage = Number(source.diagnosticLeverage || source.causalLeverage || 0);
      const affordability = Number(source.affordabilityPriority || 0);
      const score = safety * 5 + damage * 4 + dependency * 4 + leverage * 2 + affordability;
      return {
        ...source,
        stageScore: score,
        originalOrder: index,
        retestRequired: source.retestRequired !== false
      };
    })
    .sort((a, b) => b.stageScore - a.stageScore || a.originalOrder - b.originalOrder)
    .map((item, index) => ({ ...item, stage: index + 1 }));
}

module.exports = {
  normalizeVerification,
  evaluateRepairAuthorization,
  buildStagedRepairPlan
};
