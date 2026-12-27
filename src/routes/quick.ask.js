const express = require('express');
const router = express.Router();
const { citationSanitizerMiddleware } = require('../core/evidence/citation.sanitizer');
// Never surface unlicensed manual-mirror URLs or branding to API clients.
router.use(citationSanitizerMiddleware);
const { BoundedQuickAskRetriever } = require('../core/knowledge/quick.ask.bounded');
const {
  buildDtcRetrievalIntent,
  applyQuickAskRetrievalGuards,
  publicIntent
} = require('../core/knowledge/dtc.retrieval.intent');
const { decodeVinNhtsa } = require('../services/vin');
const { deidentifyQuickAskResult } = require('../core/knowledge/deidentify');
const { hasEssentialVehicleIdentity } = require('../core/evidence/vehicle.identity.required');
const { detectCriticalSafety, criticalSafetyResult, detectSafetyAdvisories } = require('../core/orchestrator/reported.safety');

function clean(value) { return String(value || '').trim(); }

async function resolveVehicle(vehicle = {}) {
  const vin = clean(vehicle.vin);
  const resolved = { ...vehicle, vin };
  if (!/^[A-HJ-NPR-Z0-9]{17}$/i.test(vin)) return { vehicle: resolved, warning: null };

  try {
    const decoded = await decodeVinNhtsa(vin);
    if (!decoded) return { vehicle: resolved, warning: 'VIN could not be decoded; manual applicability is based on the entered vehicle fields.' };
    for (const [key, value] of Object.entries(decoded)) {
      if (clean(value)) resolved[key] = value;
    }
    return { vehicle: resolved, warning: null };
  } catch (error) {
    // B8: upstream error text (hosts, stack hints) stays server-side.
    console.warn('[QuickAsk] VIN decode unavailable');
    return { vehicle: resolved, warning: 'VIN decode unavailable; manual applicability is based on the entered vehicle fields.' };
  }
}

router.post('/', async (req, res) => {
  try {
    const { vehicle = {}, query = '', limit = 5 } = req.body || {};
    const resolved = await resolveVehicle(vehicle);
    if (!hasEssentialVehicleIdentity(resolved.vehicle)) {
      // Generic, read-only assistance: no provider, applicable manual, matching
      // repair or TSB retrieval and no vehicle-specific candidate.
      const observations = [clean(query)].filter(Boolean);
      const detected = detectCriticalSafety(observations);
      const safetyWarning = detected.triggered ? criticalSafetyResult(detected).safetyWarning : '';
      return res.json({
        status: 'OK', mode: 'VEHICLE_AGNOSTIC_GUIDANCE', vehicleAgnostic: true,
        diagnosisGenerated: false, repairAuthorized: false,
        guidance: detected.triggered ? ['Vehicle-specific diagnosis requires year, make and model. The reported safety restriction takes priority.'] : [
          'Provide the vehicle year, make and model or decode its VIN for vehicle-specific evidence.',
          'Record the actual symptom, when it occurs, scan-tool codes and measured observations for further assessment.'
        ],
        safetyWarning,
        safetyAdvisories: detectSafetyAdvisories(observations)
      });
    }
    const intent = buildDtcRetrievalIntent(resolved.vehicle, query);
    const result = await new BoundedQuickAskRetriever().ask({
      vehicle: resolved.vehicle,
      query: intent.searchQuery,
      // DTC-expanded vocabulary is for retrieval, not the mechanic's manual intent.
      manualQuery: intent.originalQuery,
      limit
    });

    applyQuickAskRetrievalGuards(result, resolved.vehicle, intent);
    result.query = clean(query);
    result.retrievalIntent = publicIntent(intent);

    const guard = result.retrievalTelemetry?.applicabilityGuard || {};
    const rejected = Object.values(guard).reduce((sum, value) => sum + Number(value || 0), 0);
    const warnings = [...(result.warnings || [])];

    if (intent.mode === 'DTC_ANCHORED') {
      warnings.unshift(
        `DTC-anchored retrieval active for ${intent.anchors.map(anchor => anchor.code).join(', ')}; symptoms refine the code context and unrelated generic matches are excluded.`
      );
    } else if (intent.unresolvedDtcs.length) {
      warnings.unshift(
        `DTC ${intent.unresolvedDtcs.join(', ')} is not resolved by deterministic SKSK code context; symptom-driven retrieval was used without inventing a code meaning.`
      );
    }
    if (rejected > 0) {
      warnings.unshift(`Applicability guard rejected ${rejected} unrelated or explicitly conflicting evidence item${rejected === 1 ? '' : 's'}.`);
    }
    if (resolved.warning) warnings.unshift(resolved.warning);
    result.warnings = warnings;

    // Response boundary: cross-shop repair knowledge is shared, identity is not.
    return res.json(deidentifyQuickAskResult(result));
  } catch (error) {
    // B8: only the known input-validation message is returned; any other
    // failure gets a generic 500 so internal/DB/provider detail never reaches clients.
    const invalidInput = /requires vehicle\.make and vehicle\.model/.test(String(error?.message || ''));
    if (!invalidInput) console.error('[QuickAsk] retrieval failed:', error?.code || error?.name || 'Error');
    return res.status(invalidInput ? 400 : 500).json({
      status: 'ERROR',
      error: invalidInput ? error.message : 'Quick ask could not be completed',
      mode: 'RETRIEVAL_ONLY'
    });
  }
});

module.exports = router;
module.exports.resolveVehicle = resolveVehicle;
