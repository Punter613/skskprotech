/**
 * PIPELINE ENGINE (PLANNER + DETERMINISTIC CONTEXT ADAPTER)
 * - NO AI CALLS INSIDE
 * - RETURNS THE CONTRACT CURRENTLY CONSUMED BY /api/diagnose
 *
 * This module used to return only { type, steps }, while diagnose.js destructured
 * richer fields from it. That mismatch failed open as undefined values and silently
 * disconnected vehicle-profile context. Keep this adapter deterministic and explicit
 * until the Diagnose route is migrated to the canonical diagnostic evidence packet.
 */

const { getVehicleRiskProfile } = require('../knowledge/vehicle.risk.table');

function runDiagnosticPipeline(input = {}) {
  const plan = buildPlan(input);
  const profile = getVehicleRiskProfile(input.vehicle || {}, input.vin || '') || null;

  return {
    ...plan,
    profile,
    vinBuildProfile: null,
    // PR-A: this adapter performs no safety assessment, so it reports none.
    // Live safety holds come from reported.safety and the TAG overlay in
    // /api/diagnose (req.deterministicSafetyEvidence), never from here.
    matchedPatterns: [],
    assemblyData: null,
    confidence: { percentage: null, rating: 'UNKNOWN' },
    symptomTelemetry: {
      hasMismatchedSignals: null,
      categories: {},
      overlappingClassesCount: null
    }
  };
}

/**
 * Pure deterministic planner.
 */
function buildPlan(input) {
  return {
    type: 'diagnostic_plan',
    steps: [
      {
        step: 'analyze_symptoms',
        input
      },
      {
        step: 'generate_diagnosis'
      }
    ]
  };
}

module.exports = {
  runDiagnosticPipeline,
  buildPlan
};
