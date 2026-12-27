const express = require('express');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const router = express.Router();
const { citationSanitizerMiddleware, formatKnownIssues } = require('../core/evidence/citation.sanitizer');
// Never surface unlicensed manual-mirror URLs or branding to API clients.
router.use(citationSanitizerMiddleware);
const { runDiagnosticPipeline } = require('../services/pipeline.engine');
const { aiChat } = require('../services/ai/aiClient');
const { classifyProviderFailure } = require('../services/ai/provider.failure');
const { calibrateProbabilityArray } = require('../core/metrics/index');
const { findKnownPatterns } = require('../knowledge/failure.patterns');
const { applyCompletedWorkGuard } = require('../core/orchestrator/completed.work.guard');
const { applyDiagnosticStageGuard } = require('../core/orchestrator/diagnostic.stage.guard');
const { detectCriticalSafety, applyReportedSafety, criticalSafetyResult, detectSafetyAdvisories } = require('../core/orchestrator/reported.safety');
const { evaluateTag, applyTagOverlay } = require('../core/orchestrator/tag.overlay');
const { hasDeterministicSafetyHold, deterministicSafetyHoldResult, hasModelSafetySignal, modelSafetyHoldResult } = require('../core/orchestrator/safety.authority');
const { recordGuardCatch } = require('../core/learning/guard.catch.recorder');
const { buildDiagnosticEvidencePacket, compactDiagnosticEvidencePacket } = require('../core/evidence/diagnostic.evidence.packet');
const { buildVehicleConfigurationBoundary, applyComponentApplicabilityGuard } = require('../core/evidence/component.applicability');
const { vehicleTestHypotheses } = require('../core/evidence/vehicle.test.hypotheses');
const { publicSourceHealth } = require('../core/evidence/source.resilience');
const {
  resolveRequestDtcEvidence,
  trustedDtcCodes,
  summarizeDtcProvenance,
  publicDtcEvidence
} = require('../core/evidence/dtc.provenance');
const { collectVehicleEvidence, selectRelevantTsbs, getReviewedTsbReferences } = require('../services/vehicle.evidence');
const { tsbInvestigationEnabled, buildTsbInvestigation } = require('../core/evidence/tsb.investigation');
const { resolveVehicleProfile, waitForVehicleWarmup } = require('../services/vehicle.warmup');
const { resolveVehicleIdentity, identityWarning } = require('../services/vehicle.identity');
const { hasEssentialVehicleIdentity, VEHICLE_IDENTITY_REQUIRED } = require('../core/evidence/vehicle.identity.required');
const { BoundedQuickAskRetriever } = require('../core/knowledge/quick.ask.bounded');
const { buildDtcRetrievalIntent, applyQuickAskRetrievalGuards } = require('../core/knowledge/dtc.retrieval.intent');
const { assertValidDiagnosticResult, isValidDiagnosticCandidate } = require('../core/evidence/diagnostic.candidate');
const { buildInsufficientEvidenceDiagnosis, INSUFFICIENT_EVIDENCE_CONFIDENCE } = require('../core/evidence/insufficient.evidence');

function extractJSON(text) {
  if (!text) return null;
  const raw = String(text).trim();

  try { return JSON.parse(raw); } catch {}

  const unfenced = raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  try { return JSON.parse(unfenced); } catch {}

  const start = unfenced.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < unfenced.length; i++) {
    const char = unfenced[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(unfenced.slice(start, i + 1)); }
        catch { return null; }
      }
    }
  }
  return null;
}

function safeResult(overrides = {}) {
  return {
    urgency: 'soon', safetyRisk: false, primaryCause: 'Manual inspection required', secondaryCauses: [],
    codeExplanations: {}, probability: [], knownIssues: [], repairSteps: [], proTips: [], recommendedTests: [],
    additionalChecks: [], estimatedRepairTime: 'N/A', notes: '', diagnosticConfidence: { percentage: null, rating: 'UNKNOWN' },
    localVehicleTelemetry: null, injectedFieldProtocols: [], calculatedLaborBreakdown: [], partsRiskAnalysis: [], vinManufacturingTelemetry: null,
    dtcProvenance: null,
    ...overrides
  };
}

// Fixed, provider-independent wording for known fail-closed outcomes. Never echo err.message.
const FAIL_CLOSED_DETAILS = Object.freeze({
  DIAG_NO_VALID_CANDIDATE: 'AI response did not contain a valid diagnostic candidate. No diagnosis has been generated.',
  DIAG_GENERATION_PARSE_FAILED: 'AI returned an unparseable diagnostic response. No diagnosis has been generated.',
  DIAG_GENERATION_EMPTY: 'AI provider returned an empty response. No diagnosis has been generated.',
  json_validate_failed: 'AI returned an unparseable diagnostic response (provider JSON validation failed). No diagnosis has been generated.'
});

const STRICT_CANDIDATE_INSTRUCTION = 'RETRY INSTRUCTION: The previous answer contained no usable diagnostic candidate. Return at least one testable hypothesis in primaryCause with a probability list, or set primaryCause to an empty string and explain in notes what data is missing. Never answer "Manual inspection required" as the cause. Output raw JSON only.';
// Retry outcomes that still mean "no usable candidate": the first attempt already
// returned a parsed response without one, so the honest answer is insufficient evidence.
const RETRY_INSUFFICIENT_CODES = new Set(['DIAG_NO_VALID_CANDIDATE', 'DIAG_GENERATION_PARSE_FAILED', 'DIAG_GENERATION_EMPTY', 'json_validate_failed']);

const providerErrors = new WeakSet();
async function requestDiagnosticCandidate(messages) {
  let aiRes;
  try {
    aiRes = await aiChat({
      messages,
      max_tokens: 2500,
      temperature: 0.15,
      reasoning_effort: 'low',
      response_format: { type: 'json_object' }
    });
  } catch (err) {
    if (err && typeof err === 'object') providerErrors.add(err);
    throw err;
  }
  const aiText = typeof aiRes === 'string' ? aiRes : (aiRes?.choices?.[0]?.message?.content || '');
  if (!aiText) throw Object.assign(new Error('AI provider returned empty response'), { code: 'DIAG_GENERATION_EMPTY' });
  const parsed = extractJSON(aiText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    // Provider text may contain private intake or credentials; never log its body.
    const parseError = new Error('AI returned an unparseable diagnostic response');
    parseError.code = 'DIAG_GENERATION_PARSE_FAILED';
    throw parseError;
  }
  // Recognize a strict risk flag before validating the candidate. A missing
  // cause must never trigger a second attempt that could erase the signal.
  if (hasModelSafetySignal(parsed)) return { aiRes, parsed };
  if (Object.hasOwn(parsed, 'safetyRisk') && typeof parsed.safetyRisk !== 'boolean') {
    throw Object.assign(new Error('Invalid model safety flag'), { code: 'DIAG_GENERATION_PARSE_FAILED' });
  }
  try { assertValidDiagnosticResult(parsed, 'AI response did not contain a valid diagnostic candidate'); }
  catch (candidateErr) { candidateErr.code = 'DIAG_NO_VALID_CANDIDATE'; throw candidateErr; }
  return { aiRes, parsed };
}

function withDynamicRisk(profile, dynamicRisk) {
  if (!profile) return null;
  if (dynamicRisk === undefined || dynamicRisk === null) return { ...profile };
  return { ...profile, dynamicCalculatedRisk: dynamicRisk };
}

function filterCodeExplanations(value, trustedCodes = []) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const output = {};
  for (const code of trustedCodes) {
    const explanation = (typeof source[code] === 'string' ? source[code] : '').replace(/\s+/g, ' ').trim();
    if (explanation) output[code] = explanation.slice(0, 800);
  }
  return output;
}

// Critical safety cases answer within this bound even if evidence retrieval or the AI
// provider is slow: below the shortest client diagnose timeout (45s in public/index.html).
const criticalDiagnosisLimits = { deadlineMs: 40000 };

router.post('/', async (req, res) => {
  const failureStarted = performance.now();
  const executionTrace = { traceId: 'TR-' + randomBytes(8).toString('hex').toUpperCase(), stage: 'INGESTION', logs: [], log(stage, message) { this.stage = stage; this.logs.push(`[${stage}] ${message}`); } };
  const failureMetadata = failureCategory => ({
    failureCategory, elapsedMs: Math.max(0, Math.round(performance.now() - failureStarted)),
    trace: executionTrace.traceId, diagnosisGenerated: false, repairAuthorized: false,
    recoveryGuidance: req.skskTesterMode ? 'Wait before a deliberate retry. No diagnosis or repair authorization is available.' :
      'Inspect any returned job with Resume Job. If the outcome is unknown, preserve the original request ID and intake; do not start a duplicate.'
  });
  executionTrace.log('API_ROUTER', 'Payload received.');
  let flashingMil = false;
  let sinkingBrake = false;
  let criticalSafety = null;
  let tagResult = null;
  let localSafetyEvidence = '';
  let localSafetyActive = false;
  let modelSafetyActive = false;
  let safetyDtcProvenance = null;
  // The hold can be emitted before VIN resolution (or its deadline). Cache the
  // last completed server-authored boundary, never an in-flight or model value.
  let configurationBoundary = buildVehicleConfigurationBoundary();
  const updateConfigurationBoundary = (input) => {
    configurationBoundary = buildVehicleConfigurationBoundary(input);
    req.diagnosticVehicleConfiguration = configurationBoundary;
  };
  const evidenceHold = () => hasDeterministicSafetyHold({ localSafetyTriggered: localSafetyActive, tag: tagResult });
  const updateSafetyEvidence = () => {
    const criticalTags = tagResult?.status === 'CHECKED' && Array.isArray(tagResult.overrides) ? tagResult.overrides.filter(override => override?.severity === 'CRITICAL') : [];
    const tagNotes = criticalTags.map(override => `${override.component}.${override.metric}: ${override.detail || override.action}`).join('; ');
    req.deterministicSafetyEvidence = { triggered: !!criticalSafety || evidenceHold(), notes: [localSafetyEvidence, criticalSafety?.safetyWarning || '', tagNotes].filter(Boolean).join(' ') };
  };
  let responded = false;
  const requestStarted = Date.now();
  let criticalDeadline = null;
  const sendSafetyOnly = reason => {
    if (responded) return;
    responded = true;
    updateSafetyEvidence();
    executionTrace.log('SAFETY_AUTHORITY', `Returning deterministic safety-only result (${reason}).`);
    const deterministic = !!criticalSafety || evidenceHold();
    const hold = deterministic ? {
      ...(criticalSafety || deterministicSafetyHoldResult(safetyDtcProvenance)),
      primaryCause: '',
      safetyAuthority: evidenceHold() ? 'DETERMINISTIC_PROVISIONAL_HOLD' : 'DETERMINISTIC_REPORTED_HOLD'
    } : modelSafetyHoldResult(safetyDtcProvenance);
    // Internal route marker, not a request flag. Model concern does not
    // contaminate deterministic evidence or become a verified fault.
    req.diagnosticSafetyHold = true;
    // Verified scan-tool codes may yield fixed, server-authored context.
    // A code is not a confirmed cause, and this is not an instruction to
    // start the engine or operate the vehicle.
    const codeExplanations = {};
    for (const code of trustedDtcCodes(safetyDtcProvenance?.records || [])) {
      if (/^P03(?:0[1-9]|1[0-2])$/.test(code)) {
        codeExplanations[code] = `Verified scan-tool cylinder ${Number(code.slice(3))} misfire code; underlying cause not confirmed.`;
      }
    }
    const lockedTag = tagResult?.status === 'CHECKED' ? tagResult : {
      status: tagResult?.status || 'NOT_CHECKED',
      overrides: [],
      ...(tagResult?.status === 'ERROR' ? {error:'Measurement safety check unavailable.'} : {})
    };
    // Do not run candidate/advice guards over the closed safety packet. Attach
    // only the fixed metadata contract: no candidate exists to qualify.
    const vehicleConfiguration = {
      ...configurationBoundary,
      guardApplied: configurationBoundary.contradictions.length > 0,
      guardedCandidateCount: 0
    };
    const result = applyTagOverlay({ ...hold, vehicleConfiguration, codeExplanations, notes: [hold.notes, localSafetyEvidence].filter(Boolean).join(' ') }, lockedTag);
    // No provider/stage-guard prose or source-controlled trace messages
    // may reintroduce instructions outside the result object.
    return res.json({ success: true, result: { ...result, safetyTriage: hold.safetyTriage, diagnosisGenerated: false }, traceLog: { traceId: executionTrace.traceId, logs: [deterministic ? '[SAFETY_AUTHORITY] Deterministic safety-only restriction retained.' : '[SAFETY_AUTHORITY] Unverified model concern; precautionary restriction retained.'] } });
  };
  const armSafetyDeadline = () => {
    if (!criticalDeadline && (criticalSafety || evidenceHold())) {
      criticalDeadline = setTimeout(() => sendSafetyOnly('deadline exceeded'), Math.max(0, criticalDiagnosisLimits.deadlineMs - (Date.now() - requestStarted)));
    }
  };
  try {
    const { vin = '', mileage = req.body.vehicle?.mileage, symptoms = [], customerStates = [], mechanicNotices = [], notes = [], keywords = [], vehicle = {}, laborRate, axleCode = '' } = req.body;
    updateConfigurationBoundary({ vin, suppliedVehicle: vehicle, resolvedVehicle: vehicle, vinDecoded: false });
    const normalizedDtcEvidence = resolveRequestDtcEvidence(req.body || {});
    const targetCodes = trustedDtcCodes(normalizedDtcEvidence);
    const dtcProvenance = summarizeDtcProvenance(normalizedDtcEvidence);
    safetyDtcProvenance = {...dtcProvenance, records: publicDtcEvidence(normalizedDtcEvidence)};
    if (dtcProvenance.excludedCount > 0) {
      executionTrace.log('DTC_PROVENANCE', `${dtcProvenance.excludedCount} entered DTC record(s) excluded from diagnostic reasoning because they were not verified scan-tool evidence.`);
    }
    if (dtcProvenance.verifiedCount > 0) {
      executionTrace.log('DTC_PROVENANCE', `${dtcProvenance.verifiedCount} verified scan-tool DTC record(s) admitted to diagnostic reasoning.`);
    }

    const customerSymptomContext = [...(Array.isArray(symptoms) ? symptoms : []), ...(Array.isArray(customerStates) ? customerStates : [])].map(s => String(s).toLowerCase().trim()).filter(Boolean);
    const mechanicContext = [...(Array.isArray(mechanicNotices) ? mechanicNotices : []), ...(Array.isArray(notes) ? notes : [])].map(s => String(s).trim()).filter(Boolean);
    const targetSymptoms = [...customerSymptomContext, ...(Array.isArray(mechanicNotices) ? mechanicNotices : [])].map(s => String(s).toLowerCase().trim()).filter(Boolean);

    // Raw guest intake is validated and retained by middleware, not supplied
    // as a client safety verdict. It is authoritative for matching before
    // model-only line and character caps; legacy/shop intake is unchanged.
    const safetyObservations = req.skskTesterMode && Array.isArray(req.guestSafetyObservations)
      ? req.guestSafetyObservations
      : [...customerSymptomContext, ...mechanicContext];
    const detected = detectCriticalSafety(safetyObservations);
    ({flashingMil, sinkingBrake} = detected);
    if (detected.triggered) {
      // Safety first: the deterministic result is fixed before any provider call and is
      // what the client gets if the diagnosis below fails or misses the deadline.
      criticalSafety = criticalSafetyResult(detected, {...dtcProvenance, records: publicDtcEvidence(normalizedDtcEvidence)});
      executionTrace.log('REPORTED_SAFETY', 'Critical reported symptom; deterministic safety triage locked.');
      if (req.skskTesterMode || detected.hazards.length) return sendSafetyOnly('critical hazard');
      armSafetyDeadline();
    }
    let resolvedVehicle = vehicle;
    // VIN decode + reconciliation is bounded (~4s) and fails open; the VIN is never logged.
    const identity = await resolveVehicleIdentity(vin, vehicle);
    if (responded) return;
    if (identity.resolvedVehicle) {
      resolvedVehicle = identity.resolvedVehicle;
      executionTrace.log('VIN_PROFILE', `${resolvedVehicle.year} ${resolvedVehicle.make} ${resolvedVehicle.model} ${resolvedVehicle.driveType || ''}`.trim());
      if (identity.vehicleIdentity.mismatches.length) executionTrace.log('VIN_IDENTITY_MISMATCH', `Entered ${identity.vehicleIdentity.mismatches.map(m => m.field).join(', ')} conflict with the VIN decode; diagnosing on the VIN-decoded configuration.`);
    } else if (identity.vinFormatValid) {
      executionTrace.log('VIN_PROFILE_WARN', `VIN/profile resolution failed: ${identity.decodeError || 'decode unavailable'}`);
    } else if (String(vin || '').trim().length !== 17) {
      try { resolvedVehicle = await resolveVehicleProfile(vin, vehicle); if (resolvedVehicle?.make) executionTrace.log('VIN_PROFILE', `${resolvedVehicle.year} ${resolvedVehicle.make} ${resolvedVehicle.model} ${resolvedVehicle.driveType || ''}`.trim()); }
      catch (err) { executionTrace.log('VIN_PROFILE_WARN', `VIN/profile resolution failed: ${err.message}`); }
    }
    if (identity.vehicleIdentity.checkDigitValid === false) executionTrace.log('VIN_CHECK_DIGIT', 'VIN check digit is invalid; VIN may be mistyped.');

    if (responded) return;
    updateConfigurationBoundary({
      vin, suppliedVehicle: identity.suppliedForBoundary, resolvedVehicle,
      vinDecoded: identity.vinDecoded,
      // Fail closed for any incomplete or missing field-level decode evidence.
      decodedConfiguration: identity.decodedConfiguration || { engine: false, drivetrain: false }
    });
    let compiledData = { profile: null, vinBuildProfile: null, matchedPatterns: [], assemblyData: null, confidence: { percentage: null, rating: 'UNKNOWN' }, symptomTelemetry: { hasMismatchedSignals: null, categories: {}, overlappingClassesCount: null } };
    try { compiledData = runDiagnosticPipeline({ vehicle: resolvedVehicle, vin, axleCode, symptoms: targetSymptoms, codes: targetCodes, notes, laborRate, mileage }, executionTrace); }
    catch (pipelineErr) { executionTrace.log('PIPELINE_WARN', `Pipeline skipped: ${pipelineErr.message}`); }
    const { profile, vinBuildProfile, localSafetyTriggered, safetyNotes, matchedPatterns, assemblyData, dynamicRisk, confidence, symptomTelemetry } = compiledData;

    const tagVehicle = { ...resolvedVehicle, componentData: vehicle?.componentData };
    if (responded) return;
    localSafetyActive = localSafetyTriggered === true;
    localSafetyEvidence = localSafetyActive ? safetyNotes : '';
    updateSafetyEvidence();
    armSafetyDeadline();
    const localProfile = profile || null;
    const knownPatternHypotheses = findKnownPatterns(localProfile, targetSymptoms, targetCodes).map(hit => ({
      source: 'KNOWN_PATTERN_HYPOTHESIS',
      patternId: hit.patternId,
      patternName: hit.patternName,
      possibleCause: hit.primaryCause
    }));
    if (knownPatternHypotheses.length) executionTrace.log('LOCAL_HYPOTHESES', 'Known patterns supplied as unverified candidates.');
    req.diagnosticSymptomConflict = typeof symptomTelemetry?.hasMismatchedSignals === 'boolean' ? symptomTelemetry.hasMismatchedSignals : null;
    req.diagnosticVehicleProfile = localProfile;
    req.diagnosticPatternEvidence = { matchedPatterns, knownPatternHypotheses };

    const evaluatedTag = await evaluateTag(tagVehicle, [...targetSymptoms, ...targetCodes].join('. '));
    if (responded) return;
    tagResult = evaluatedTag;
    updateSafetyEvidence();
    armSafetyDeadline();
    if (tagResult.status === 'ERROR') executionTrace.log('TAG_ERROR', tagResult.error);
    else if (tagResult.overrides.length) executionTrace.log('TAG_OVERRIDE', `${tagResult.overrides.length} safety rule(s) triggered`);
    // HK-05: a reported critical symptom (flashing MIL, sinking brake pedal)
    // already locks the deterministic result, and any model answer would be
    // discarded below, so no provider is requested. VIN, pipeline and TAG
    // evidence above are deterministic and stay on the safety-only result.
    if (criticalSafety) return sendSafetyOnly('critical hazard');

    // #209: identity completeness is a precondition for the vehicle-specific
    // model/retrieval lane, not for deterministic reported or measurement safety.
    if (!hasEssentialVehicleIdentity(resolvedVehicle)) {
      if (evidenceHold()) return sendSafetyOnly('critical safety evidence without vehicle identity');
      const safetyAdvisories = detectSafetyAdvisories(safetyObservations);
      const measurement = applyTagOverlay({}, tagResult);
      const metadata = failureMetadata('INVALID_INPUT');
      console.warn('[Diagnose] Failure:', { category: metadata.failureCategory, trace: metadata.trace, elapsedMs: metadata.elapsedMs });
      return res.status(400).json({
        success: false, code: 'VEHICLE_IDENTITY_REQUIRED', error: VEHICLE_IDENTITY_REQUIRED,
        ...metadata, safetyAdvisories,
        tagStatus: measurement.tagStatus,
        tagOverrides: measurement.tagOverrides || []
      });
    }

    const evidenceContext = { symptoms: customerSymptomContext.join(' '), mechanicNotices: mechanicContext, obdCodes: targetCodes, keywords };
    const tsbInvestigation = tsbInvestigationEnabled();
    let vehicleEvidence = { available: false, oem: { references: [] }, tsbs: { references: [] }, sources: [], errors: [], sourceHealth: null, sourceStatusMessage: '' }; let warmupStatus = { status: 'NOT_STARTED' };
    if (resolvedVehicle?.year && resolvedVehicle?.make && resolvedVehicle?.model) {
      try {
        warmupStatus = await waitForVehicleWarmup(resolvedVehicle, 2500);
        const previewLemonOutage = process.env.IS_PULL_REQUEST === 'true' && String(req.get('x-sksk-preview-source-outage') || '').toUpperCase() === 'LEMON';
        if (previewLemonOutage) executionTrace.log('EVIDENCE_SOURCE_CANARY', 'Simulating optional LEMON source outage on PR preview.');
        vehicleEvidence = await collectVehicleEvidence(resolvedVehicle, evidenceContext, {
          includeNhtsa: false,
          includeReviewedTsbSupport: tsbInvestigation,
          includeManual: !previewLemonOutage,
          includeLemonTsb: !previewLemonOutage
        });
        if (vehicleEvidence.sourceHealth?.mode === 'DEGRADED' || Number(vehicleEvidence.sourceHealth?.optionalUnavailableCount || 0) > 0) {
          executionTrace.log('EVIDENCE_SOURCE_DEGRADED', vehicleEvidence.sourceStatusMessage || 'Optional evidence source unavailable; continuing with remaining sources.');
        }
      } catch (err) { executionTrace.log('EVIDENCE_WARN', `Vehicle evidence unavailable: ${err.message}`); }
    }
    const relevantTsbs = selectRelevantTsbs(vehicleEvidence, evidenceContext, 12); const oemReferences = (vehicleEvidence.oem?.references || []).slice(0, 6);
    let priorConfirmedCases = [];
    // Advisory retrieval is deliberately outside the AI reasoning and safety path.
    if (resolvedVehicle?.year && resolvedVehicle?.make && resolvedVehicle?.model) {
      try {
        const intent = buildDtcRetrievalIntent(resolvedVehicle, [...targetSymptoms, ...targetCodes].join(' '));
        const history = { priorConfirmedCases: await new BoundedQuickAskRetriever().priorCases({vehicle: resolvedVehicle, query: intent.searchQuery}) };
        applyQuickAskRetrievalGuards(history, resolvedVehicle, intent);
        priorConfirmedCases = history.priorConfirmedCases || [];
      } catch { executionTrace.log('HISTORY_WARN', 'Optional historical repair advisory unavailable.'); }
    }
    if (responded) return;
    const evidencePacket = buildDiagnosticEvidencePacket({
      priorConfirmedCases,
      vin,
      mileage,
      vehicle: tagVehicle,
      customerObservations: customerSymptomContext,
      mechanicObservations: mechanicContext,
      dtcEvidence: normalizedDtcEvidence,
      deterministicProfile: req.diagnosticVehicleProfile,
      localSafetyTriggered: req.deterministicSafetyEvidence.triggered,
      safetyNotes: req.deterministicSafetyEvidence.notes,
      matchedPatterns,
      knownPatternHypotheses,
      symptomTelemetry,
      oemReferences,
      tsbReferences: relevantTsbs,
      sources: vehicleEvidence.sources || [],
      evidenceAvailable: vehicleEvidence.available,
      warmupStatus,
      sourceHealth: vehicleEvidence.sourceHealth
    });

    const systemPrompt = `You are the expert diagnostic logic unit of SKSK ProTech — a master automotive diagnostician with 25 years of real shop experience.
Output a single valid JSON object ONLY. No backticks, markdown, or text before/after.
{"urgency":"immediate|soon|monitor","safetyRisk":false,"primaryCause":"string","secondaryCauses":["string"],"codeExplanations":{"P0300":"string"},"probability":[{"cause":"string","likelihood":80}],"knownIssues":["string"],"repairSteps":["string"],"proTips":["string"],"recommendedTests":["string"],"additionalChecks":["string"],"estimatedRepairTime":"string","notes":"string"}
RULES:
- urgency exactly immediate, soon, or monitor. safetyRisk true only if driving the vehicle as-is risks loss of control, fire, or injury.
- DIAGNOSTIC_EVIDENCE_PACKET_V2.dtcs contains the ONLY DTC values authorized as diagnostic evidence. These codes were explicitly marked verified scan-tool evidence.
- dtcProvenance contains counts/source metadata only. Excluded DTC values are intentionally absent. Never infer, guess, or reconstruct excluded code identities.
- codeExplanations must cover every code in packet.dtcs, keyed exactly as given, and must not invent explanations for excluded/unlisted codes.
- dtcReasoning is deterministic pre-analysis. Preserve each code's individual assertion before synthesis. Never add a bank, sensor, circuit, or causal relationship that dtcReasoning does not assert.
- dtcReasoning.commonCauseCandidates are HYPOTHESIS_ONLY. They may guide ranking and tests but are not confirmation evidence. Use dtcReasoning.discriminatingTests to separate shared-cause from independent-fault explanations before synthesis.
- Do not assume a separate idle air control valve, fast-idle valve, turbocharger or other configuration-sensitive component exists. Verify fitment first. For verified cylinder-specific misfire codes, prioritize that cylinder: ignition, injector and compression tests as applicable. Confirm unverified codes with a scan tool before cylinder-specific reasoning.
- probability likelihoods should roughly sum to 100; rank by evidence, not symptom order.
- All array values must be strings.
- DIAGNOSIS STAGE IS TEST-FIRST. No component is repair-authorized yet. repairSteps MUST contain only non-invasive inspection, measurement, verification, or confirmation steps. Do not instruct removal, teardown, replacement, installation, adjustment, lubrication-as-a-fix, or alignment as a repair. Put discriminating tests in recommendedTests. Actual repair procedure belongs only after TEST -> VERIFY.
- Prefer tests that separate the highest-ranked candidate from the next candidate. Order tests by safety, diagnostic value, low invasiveness, then time/cost.
- Treat DIAGNOSTIC_EVIDENCE_PACKET_V2 as the sole structured case context for reasoning.
- Evidence source health is retrieval telemetry, not vehicle evidence. An unavailable/disabled source is not evidence that a fault is absent and must never block diagnostic reasoning from the evidence that remains.
- No single external manual provider is required. Continue from trusted measurements, mechanic observations, deterministic knowledge, stored official bulletins, and any other available sources.
- KNOWN_PATTERN_HYPOTHESIS entries are historical candidates only, not case evidence, measured confidence, or confirmation. Use them to suggest discriminating tests; never set immediate urgency or safetyRisk solely from a pattern. Independent current-case evidence is required.
- EVIDENCE HIERARCHY: trusted measurements and deterministic knowledge outrank mechanic observations; mechanic observations outrank customer symptom wording.
- Customer observations are directional context only and must not override trusted measurements or deterministic evidence.
- Never invent a TSB, recall, campaign, measurement, completed repair, or vehicle-specific fact absent from the packet.
- Never state a condition is common/known/model-specific unless packet evidence supports it; otherwise knownIssues must be empty.
- Never recommend replacing completed work listed in observations.completedWork. You MAY inspect or verify its installation, torque, fitment, binding, or measured condition when diagnostically relevant.
MULTI-CONDITION REASONING: When a symptom occurs under distinct operating conditions, analyze what changes mechanically in each condition and prioritize causes plausible under all conditions. Consider one common cause, multiple causes in one system, and two unrelated faults. Use overlap to narrow the diagnostic tree.
- Output raw JSON only.`;
    const userPrompt = `DIAGNOSTIC_EVIDENCE_PACKET_V2:\n${compactDiagnosticEvidencePacket(evidencePacket)}`;

    executionTrace.log('AI_DISPATCH', 'Sending canonical diagnostic evidence packet to shared AI provider router...');
    const baseMessages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }];
    let aiRes = null;
    let parsed = null;
    let insufficientEvidence = false;
    try {
      ({ aiRes, parsed } = await requestDiagnosticCandidate(baseMessages));
    } catch (firstErr) {
      // Only a parsed response without a usable candidate earns one stricter retry.
      // Capacity, timeout, parse and empty failures keep their existing outcome, and
      // reported/pipeline safety paths are never retried or softened (a critical
      // safety case falls back to its locked deterministic result instead).
      if (firstErr?.code !== 'DIAG_NO_VALID_CANDIDATE' || evidenceHold() || flashingMil || criticalSafety) throw firstErr;
      executionTrace.log('AI_RETRY', 'No valid diagnostic candidate; retrying once with a stricter candidate instruction.');
      try {
        ({ aiRes, parsed } = await requestDiagnosticCandidate([
          { role: 'system', content: `${systemPrompt}\n${STRICT_CANDIDATE_INSTRUCTION}` },
          { role: 'user', content: userPrompt }
        ]));
      } catch (retryErr) {
        if (!RETRY_INSUFFICIENT_CODES.has(retryErr?.code)) throw retryErr;
        insufficientEvidence = true;
        executionTrace.log('INSUFFICIENT_EVIDENCE', 'Retry produced no valid diagnostic candidate; returning an explicit insufficient-evidence result with no assigned cause.');
        parsed = buildInsufficientEvidenceDiagnosis([...customerSymptomContext, ...mechanicContext]);
      }
    }

    if (responded) return;
    // Retain the existing evidence-packet dispatch contract, but do not release
    // model-generated driving or repair advice under the newly established
    // hold. Release only deterministic safety evidence; unbounded natural-
    // language diagnosis cannot be proven safe by a denylist.
    modelSafetyActive = hasModelSafetySignal(parsed);
    if (criticalSafety || evidenceHold() || modelSafetyActive) return sendSafetyOnly('safety evidence hold');

    const stageGuard = applyDiagnosticStageGuard(parsed);
    if (stageGuard.changed) {
      executionTrace.log('DIAGNOSTIC_STAGE_GUARD', `Blocked ${stageGuard.removed.length} repair/invasive action(s) before VERIFY: ${stageGuard.removed.map(x => x.text).join(' | ')}`);
      console.log(`[Diagnose] Diagnostic-stage guard blocked ${stageGuard.removed.length} item(s):`, stageGuard.removed);
    }
    parsed = stageGuard.output;

    const completedWorkContext = [...(Array.isArray(notes) ? notes : []), ...(Array.isArray(mechanicNotices) ? mechanicNotices : [])];
    const guardResult = applyCompletedWorkGuard(parsed, completedWorkContext);
    if (guardResult.changed) {
      executionTrace.log('COMPLETED_WORK_GUARD', `Removed ${guardResult.removed.length} recommendation(s) already completed: ${guardResult.removed.join(' | ')}`);
      console.log(`[Diagnose] Completed-work guard filtered ${guardResult.removed.length} item(s):`, guardResult.removed);
      if (!req.skskTesterMode) {
        recordGuardCatch({ requestId: executionTrace.traceId, route: '/api/diagnose', vehicle: resolvedVehicle, completedWork: guardResult.completedWork, removedItems: guardResult.removed, primaryCauseFlagged: !!parsed.primaryCauseFlaggedForReview, model: aiRes?.model || (insufficientEvidence ? 'deterministic-insufficient-evidence' : 'unknown-provider-model'), shopId: req.auth?.shopId }).catch(err => console.warn('[Diagnose] recordGuardCatch failed (non-fatal):', err.message));
      }
    }
    parsed = guardResult.output;

    const finalResult = safeResult();
    for (const key of ['primaryCause', 'urgency', 'estimatedRepairTime', 'notes']) {
      if (typeof parsed[key] === 'string') finalResult[key] = parsed[key];
    }
    // B15: placeholder entries ("N/A", "Unknown", "TBD") are dropped from every
    // list; they are not causes, tests or steps.
    for (const key of ['secondaryCauses', 'repairSteps', 'proTips', 'recommendedTests', 'additionalChecks']) {
      if (Array.isArray(parsed[key])) finalResult[key] = parsed[key].filter(value => typeof value === 'string' && isValidDiagnosticCandidate(value));
    }
    if (typeof parsed.safetyRisk === 'boolean') finalResult.safetyRisk = parsed.safetyRisk;
    if (Array.isArray(parsed.probability)) {
      finalResult.probability = parsed.probability
        .filter(value => value && typeof value.cause === 'string' && Number.isFinite(value.likelihood) && isValidDiagnosticCandidate(value.cause))
        .map(({ cause, likelihood }) => ({ cause, likelihood }));
    }
    finalResult.repairAuthorized = false;
    finalResult.diagnosisGenerated = !insufficientEvidence;
    finalResult.diagnosticStatus = insufficientEvidence ? 'INSUFFICIENT_EVIDENCE' : 'UNVERIFIED';
    // Model fields cannot manufacture a server disposition or clearance.
    delete finalResult.safetyAuthority;
    delete finalResult.safetyTriage;
    delete finalResult.safetyWarning;
    finalResult.driveDisposition = 'NOT_ASSESSED';
    finalResult.codeExplanations = filterCodeExplanations(parsed.codeExplanations, targetCodes);
    finalResult.knownIssues = formatKnownIssues(relevantTsbs, 3);
    finalResult.evidence = {
      oem: oemReferences,
      tsbs: relevantTsbs.slice(0, 5),
      sources: vehicleEvidence.sources || [],
      available: vehicleEvidence.available,
      warmup: warmupStatus,
      priorConfirmedCases: evidencePacket.advisory.priorConfirmedCases,
      packetSchemaVersion: evidencePacket.schemaVersion,
      sourceHealth: publicSourceHealth(vehicleEvidence.sourceHealth || {}),
      sourceStatusMessage: vehicleEvidence.sourceStatusMessage || ''
    };
    finalResult.probability = calibrateProbabilityArray(Array.isArray(finalResult.probability) ? finalResult.probability : [], evidencePacket.dtcs.length, symptomTelemetry?.hasMismatchedSignals === true);
    finalResult.diagnosticConfidence = insufficientEvidence ? { ...INSUFFICIENT_EVIDENCE_CONFIDENCE } : (confidence || { percentage: null, rating: 'UNKNOWN' });
    finalResult.localVehicleTelemetry = withDynamicRisk(localProfile, dynamicRisk);
    finalResult.vinManufacturingTelemetry = vinBuildProfile || null;
    finalResult.injectedFieldProtocols = knownPatternHypotheses;
    finalResult.calculatedLaborBreakdown = assemblyData ? assemblyData.breakdowns : [];
    finalResult.partsRiskAnalysis = assemblyData ? assemblyData.partsRisks : [];
    finalResult.dtcProvenance = { ...dtcProvenance, records: publicDtcEvidence(normalizedDtcEvidence) };
    if (dtcProvenance.excludedCount > 0) {
      finalResult.notes = `${finalResult.notes || ''} ${dtcProvenance.excludedCount} entered DTC record${dtcProvenance.excludedCount === 1 ? ' was' : 's were'} excluded from diagnostic ranking because the source was not verified scan-tool evidence.`.trim();
    }
    if (localSafetyTriggered) { finalResult.safetyRisk = true; finalResult.urgency = 'immediate'; finalResult.notes = `${finalResult.notes || ''} ${safetyNotes || ''}`.trim(); }
    if (symptomTelemetry?.hasMismatchedSignals === true) finalResult.notes = `${finalResult.notes || ''} Multiple symptom classes detected; verify whether one fault or multiple faults are present.`.trim();
    const applicability = applyComponentApplicabilityGuard(finalResult, configurationBoundary, {mechanicObservations: []});
    const guarded = applicability.output;
    const cylinders = targetCodes.filter(code => /^P03(?:0[1-9]|1[0-2])$/.test(code)).map(code => Number(code.slice(3)));
    const verification = [];
    if (dtcProvenance.excludedCount) verification.push('Confirm entered codes using a scan tool and record stored/pending codes and freeze-frame before code-specific diagnosis.');
    for (const cylinder of cylinders) verification.push(`Verify cylinder ${cylinder} misfire counts; identify the cylinder using service information, then test ignition (if equipped), injector operation and compression as applicable before replacing parts.`);
    const vehicleHypotheses = vehicleTestHypotheses(resolvedVehicle, targetSymptoms);
    guarded.secondaryCauses = [...guarded.secondaryCauses, ...vehicleHypotheses.map(item => item.cause)];
    guarded.recommendedTests = [...verification, ...guarded.recommendedTests, ...vehicleHypotheses.flatMap(item => item.tests)];
    if (insufficientEvidence) {
      // Keep the explicit no-cause contract after every guard and overlay.
      guarded.primaryCause = '';
      guarded.probability = [];
      guarded.diagnosticStatus = 'INSUFFICIENT_EVIDENCE';
      guarded.repairAuthorized = false;
      guarded.diagnosticConfidence = { ...INSUFFICIENT_EVIDENCE_CONFIDENCE };
    }
    if (responded) return;
    responded = true;
    executionTrace.log('COMPLETE', criticalSafety ? 'Diagnostic result assembled under locked deterministic safety triage.' : 'Diagnostic result assembled.');
    const overlaid = applyTagOverlay(guarded, tagResult);
    const responseResult = applyReportedSafety(overlaid, flashingMil);
    responseResult.vehicleIdentity = identity.vehicleIdentity;
    const identityNote = identityWarning(identity.vehicleIdentity);
    if (identityNote) responseResult.notes = `${identityNote} ${responseResult.notes || ''}`.trim();
    // #373: a non-hold safety advisory leads the notes and floors urgency at
    // 'soon'. It never sets DO NOT DRIVE and never applies under a hold.
    const advisories = responseResult.driveDisposition === 'DO_NOT_DRIVE' ? [] : detectSafetyAdvisories(safetyObservations);
    if (advisories.length) {
      responseResult.safetyAdvisories = advisories;
      if (responseResult.urgency !== 'immediate') responseResult.urgency = 'soon';
      responseResult.notes = `${advisories.map(item => item.message).join(' ')} ${responseResult.notes || ''}`.trim();
    }
    if (tsbInvestigation) {
      // Advisory failure must never interfere with the existing response.
      try {
        const investigation = buildTsbInvestigation(responseResult, resolvedVehicle, getReviewedTsbReferences(vehicleEvidence));
        if (investigation) responseResult.tsbInvestigation = investigation;
      } catch { executionTrace.log('TSB_INVESTIGATION_UNAVAILABLE', 'Optional TSB investigation advisory unavailable.'); }
    }
    return res.json({ success: true, result: responseResult, traceLog: { traceId: executionTrace.traceId, logs: executionTrace.logs } });
  } catch (err) {
    const providerReason = classifyProviderFailure(err);
    const quota = providerReason !== null;
    if (responded) return;
    const failClosed = typeof err?.code === 'string' && Object.hasOwn(FAIL_CLOSED_DETAILS, err.code) ? FAIL_CLOSED_DETAILS[err.code] : null;
    // Recognize an explicit transport timeout from aiChat without changing the
    // existing HTTP/fallback policy for otherwise unclassified provider errors.
    const transportTimeout = err && typeof err === 'object' && providerErrors.has(err) &&
      ['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(err.code);
    const category = quota ? {
      quota: 'PROVIDER_QUOTA', timeout: 'PROVIDER_TIMEOUT', upstream: 'PROVIDER_UPSTREAM',
      not_configured: 'PROVIDER_NOT_CONFIGURED'
    }[providerReason] : transportTimeout ? 'PROVIDER_TIMEOUT' : failClosed ? 'INVALID_PROVIDER_RESPONSE' : 'DIAGNOSIS_FAILURE';
    const metadata = failureMetadata(category);
    // Only server-authored enums and measurements. Never echo raw provider content or codes.
    console.error('[Diagnose] Error:', { category, trace: metadata.trace, elapsedMs: metadata.elapsedMs });
    // A critical safety case never becomes a 500/503: fall back to the deterministic result.
    if (criticalSafety || evidenceHold() || modelSafetyActive || flashingMil || sinkingBrake) {
      if (!criticalSafety && (flashingMil || sinkingBrake)) criticalSafety = criticalSafetyResult({flashingMil, sinkingBrake}, safetyDtcProvenance);
      return sendSafetyOnly(quota ? 'provider capacity' : 'diagnosis failed');
    }
    responded = true;
    executionTrace.log('FATAL', quota ? 'AI provider capacity unavailable' : 'Diagnosis could not be completed');
    if (!quota && failClosed) return res.status(500).json({ success: false, code: err.code, error: 'Diagnosis failed', details: failClosed, ...metadata });
    if (quota) {
      const details = {
        not_configured: 'AI diagnosis is not available on this server right now.',
        quota: 'AI diagnostic capacity is temporarily exhausted.',
        timeout: 'AI diagnostic provider timed out.',
        upstream: 'AI diagnostic provider is temporarily unavailable.'
      }[providerReason];
      return res.status(503).json({ success: false, code: 'PROVIDER_CAPACITY', reason: providerReason, error: 'Diagnosis temporarily unavailable', details: details + ' No diagnosis has been generated.', ...metadata });
    }
    return res.status(500).json({ success: false, error: 'Diagnosis failed', details: transportTimeout ? 'AI diagnostic provider timed out. No diagnosis has been generated.' : 'Diagnosis could not be completed. No diagnosis has been generated.', ...metadata });
  } finally {
    if (criticalDeadline) clearTimeout(criticalDeadline);
  }
});


module.exports = router;
module.exports.filterCodeExplanations = filterCodeExplanations;
module.exports.extractJSON = extractJSON;
module.exports.criticalDiagnosisLimits = criticalDiagnosisLimits;
module.exports.classifyProviderFailure = classifyProviderFailure;
