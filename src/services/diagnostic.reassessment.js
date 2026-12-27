'use strict';

const { detectCriticalSafety, criticalSafetyResult, mergeCriticalSafetyDiagnosis } = require('../core/orchestrator/reported.safety');
const { aiChat } = require('./ai/aiClient');
const {
  normalizeDtcEvidence,
  publicDtcEvidence,
  trustedDtcCodes,
  summarizeDtcProvenance,
  DTC_SOURCES,
  TRUST_POLICY
} = require('../core/evidence/dtc.provenance');
const {
  buildVehicleConfigurationBoundary,
  applyComponentApplicabilityGuard
} = require('../core/evidence/component.applicability');

function clean(value, max = 1200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function list(values, maxItems = 20, maxLen = 800) {
  return (Array.isArray(values) ? values : [])
    .filter(value => typeof value === 'string')
    .map(value => clean(value, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function jobDtcEvidence(job = {}) {
  if (Array.isArray(job.intake?.dtcEvidence) && job.intake.dtcEvidence.length) {
    return normalizeDtcEvidence(job.intake.dtcEvidence);
  }
  // Pre-provenance jobs are fail-closed. A legacy obdCodes array does not prove
  // where the values came from, so reassessment must not silently trust it.
  return normalizeDtcEvidence(job.intake?.obdCodes || [], {
    fallbackSource: DTC_SOURCES.LEGACY_UNSPECIFIED
  });
}

function trustedJobDtcs(job = {}) {
  return trustedDtcCodes(jobDtcEvidence(job));
}

function legacyDiagnosisDtcValues(job = {}) {
  const packetDtcs = Array.isArray(job.diagnosis?.evidencePacket?.dtcs) ? job.diagnosis.evidencePacket.dtcs : [];
  const intakeDtcs = Array.isArray(job.intake?.obdCodes) ? job.intake.obdCodes : [];
  return [...new Set([...packetDtcs, ...intakeDtcs].map(value => clean(value, 32).toUpperCase()).filter(Boolean))];
}

function isPreviewUnverifiedRuntimeCanary(job = {}) {
  return process.env.IS_PULL_REQUEST === 'true'
    && /^SKSK-PREVIEW-UNVERIFIED-/i.test(clean(job.jobId, 120));
}

function needsDtcProvenanceReassessment(job = {}) {
  if (!job.diagnosis?.result) return false;

  // The legacy unverified runtime canary intentionally seeds an old V1-shaped
  // job so the integration workflow can exercise TESTING -> UNVERIFIED ->
  // VERIFY boundaries. DTC provenance has its own exact-head runtime gate.
  // Keep this exemption preview-only and canary-ID-only so production jobs
  // still fail closed and require provenance migration.
  if (isPreviewUnverifiedRuntimeCanary(job)) return false;

  const packet = job.diagnosis?.evidencePacket || {};
  const provenance = packet.dtcProvenance || {};
  const alreadyCurrent = Number(packet.schemaVersion) >= 2 && provenance.policy === TRUST_POLICY;
  if (alreadyCurrent) return false;
  return legacyDiagnosisDtcValues(job).length > 0;
}

function reassessmentReason(job = {}) {
  const newEvidence = hasNewEvidenceSinceDiagnosis(job);
  const provenanceMigration = needsDtcProvenanceReassessment(job);
  if (newEvidence && provenanceMigration) return 'NEW_TEST_EVIDENCE_AND_DTC_PROVENANCE';
  if (provenanceMigration) return 'DTC_PROVENANCE_MIGRATION';
  if (newEvidence) return 'NEW_TEST_EVIDENCE';
  return null;
}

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

function hasNewEvidenceSinceDiagnosis(job = {}) {
  const diagnosisAt = Date.parse(job.diagnosis?.recordedAt || '') || 0;
  return (job.tests || []).some(test => (Date.parse(test?.recordedAt || '') || 0) > diagnosisAt);
}

function symptomRequiresVehicleMotion(job = {}) {
  const text = [
    ...(job.intake?.customerStates || []),
    ...(job.tests || []).map(test => `${test?.name || ''} ${test?.result || ''} ${test?.notes || ''}`)
  ].join(' ').toLowerCase();
  return /(deceler|off[- ]?throttle|throttle release|releasing (?:the )?accelerator|torque reversal|while driving|road[- ]?test|vehicle speed|under load)/i.test(text);
}

function isStationaryOnlyTest(test = '') {
  const text = clean(test, 800).toLowerCase();
  return /(wiggle|move|tap).*(connector|sensor|harness).*(engine running|idle)|engine running.*(wiggle|move|tap).*(connector|sensor|harness)/i.test(text)
    && !/(road|driv|moving|deceler|vehicle speed|under load)/i.test(text);
}

function normalizeProbability(values = []) {
  const byCause = new Map();
  for (const item of Array.isArray(values) ? values : []) {
    const cause = clean(item?.cause, 300);
    if (!cause) continue;
    const key = cause.toLowerCase();
    const likelihood = Number(item?.likelihood);
    const normalized = Number.isFinite(likelihood) ? Math.max(0, Math.min(100, Math.round(likelihood))) : null;
    const prior = byCause.get(key);
    if (!prior || (normalized ?? -1) > (prior.likelihood ?? -1)) byCause.set(key, { cause, likelihood: normalized });
  }
  return [...byCause.values()].sort((a, b) => (b.likelihood ?? 0) - (a.likelihood ?? 0)).slice(0, 8);
}

function normalizeConfidence(value = {}) {
  return require('../core/evidence/confidence').normalizeConfidence(value);
}

function sanitizeNotes(notes, dtcs = []) {
  let output = clean(notes, 1200);
  if (dtcs.length && /no dtcs? (?:are )?(?:present|stored|available)/i.test(output)) {
    output = output.replace(/(?:^|[.!?]\s*)[^.!?]*no dtcs? (?:are )?(?:present|stored|available)[^.!?]*[.!?]?/ig, ' ').replace(/\s+/g, ' ').trim();
    output = `${output}${output ? ' ' : ''}Verified scan-tool DTC context is present and must be interpreted with the rest of the case evidence.`;
  }
  return output;
}

function vehicleConfigurationBoundaryFromJob(job = {}) {
  const persisted = job.diagnosis?.evidencePacket?.vehicleConfiguration || job.diagnosis?.result?.vehicleConfiguration;
  if (persisted?.policy === 'PROVE_COMPONENT_EXISTS_OR_QUALIFY_IF_EQUIPPED') return persisted;
  const vehicle = job.vehicle || {};
  return buildVehicleConfigurationBoundary({
    vin: vehicle.vin || '',
    suppliedVehicle: vehicle,
    resolvedVehicle: vehicle,
    vinDecoded: persisted?.vinStatus === 'VIN_VERIFIED'
  });
}

function applicabilityMechanicObservations(job = {}) {
  return [
    ...(Array.isArray(job.intake?.mechanicNotices) ? job.intake.mechanicNotices : []),
    ...(job.tests || []).flatMap(test => [test?.name, test?.result, test?.notes].filter(Boolean))
  ];
}

// Reassessment cannot clear a critical restriction. Only deterministic observations
// and the persisted diagnosis establish the lock, never candidate safety fields.
function hasPersistedSafetyHold(result) {
  return result?.driveDisposition === 'DO_NOT_DRIVE' || result?.safetyTriage === 'DETERMINISTIC';
}

// Stride H1 (Brian's ruling, Dec 26 2026): the audited clearance of the job's
// current hold, when there is one. Bound to the exact hold revision.
function clearedCurrentHold(job) {
  if (!hasPersistedSafetyHold(job?.diagnosis?.result)) return null;
  const records = Array.isArray(job?.safetyClearances) ? job.safetyClearances : [];
  const last = records[records.length - 1];
  const revision = Number(job.diagnosis.revision) || 0;
  const recordedAt = String(job.diagnosis.recordedAt || '');
  return last && last.hold?.diagnosisRevision === revision && last.hold?.recordedAt === recordedAt &&
    Number.isFinite(Date.parse(last.clearedAt || '')) ? last : null;
}

// The clearance that still scopes this job's evidence: the one that cleared
// the current hold, or the latest one when no hold has formed since.
function clearanceInForce(job) {
  const current = clearedCurrentHold(job);
  if (current) return current;
  if (hasPersistedSafetyHold(job?.diagnosis?.result)) return null;
  const records = Array.isArray(job?.safetyClearances) ? job.safetyClearances : [];
  const last = records[records.length - 1];
  return last && Number.isFinite(Date.parse(last.clearedAt || '')) ? last : null;
}

// S2-06: hazard text typed into a recorded test's confirmedFault, units or
// name holds like result and notes. A name phrased as a procedure or a
// question ("Verify whether the pedal sinks", "Check for smoke?") or carrying
// server-authored warning text is a prompt, not an observation, and is not
// scanned; every other field always is.
const procedureName = /^\s*(?:verify|check|test|inspect|confirm|measure|look|evaluate|perform|assess|determine|monitor|scan|whether|if|does|do|is|are|can|could|try|see|arrange|record|compare|observe|attempt|with)\b|\?|\bdo not drive\b|^\s*reported\b/i;
function recordedTestObservations(t) {
  if (!t || typeof t !== 'object') return [];
  const name = typeof t.name === 'string' && !procedureName.test(t.name) ? t.name : '';
  return [t.result, t.notes].filter(Boolean)
    .concat([t.confirmedFault, t.units, name].filter(value => typeof value === 'string' && value.trim()));
}
function lockReassessmentSafety(job, candidate, previous = job.diagnosis?.result || {}) {
  // After an audited clearance of the current hold, only evidence recorded
  // after that clearance can re-hold. The cleared hold and the intake
  // symptoms that raised it are not re-run as if fresh; a real hazard in new
  // evidence still re-holds. Evidence with no readable time counts as new.
  const cleared = previous === job.diagnosis?.result ? clearanceInForce(job) : null;
  let intake = job.intake || {};
  let tests = job.tests || [];
  if (cleared) {
    const clearedMs = Date.parse(cleared.clearedAt);
    tests = tests.filter(t => {
      const at = Date.parse(t?.recordedAt || '');
      // Same-millisecond evidence counts as new (fail closed).
      return !Number.isFinite(at) || at >= clearedMs;
    });
    intake = {};
    previous = {};
  }
  const observations = ['symptoms','customerStates','mechanicNotices','notes'].flatMap(k => Array.isArray(intake[k]) ? intake[k] : [])
    .concat(tests.flatMap(recordedTestObservations));
  const detected = detectCriticalSafety(observations);
  if (!detected.triggered && !hasPersistedSafetyHold(previous)) return candidate;
  const critical = criticalSafetyResult(detected, summarizeDtcProvenance(jobDtcEvidence(job)));
  const warnings = [...new Set([hasPersistedSafetyHold(previous) && previous.safetyWarning, critical.safetyWarning].filter(v => typeof v === 'string' && v.trim()))];
  if (!warnings.length) warnings.push('DO NOT DRIVE. Arrange towing and professional inspection.');
  critical.safetyWarning = warnings.join(' ');
  critical.recommendedTests = [...warnings, 'Arrange stationary professional inspection before any road test.'];
  // Arbitrary model prose and nested fields cannot be proven safe under a critical
  // lock. Keep only deterministic guidance and server-generated reassessment metadata.
  const locked = mergeCriticalSafetyDiagnosis({}, critical);
  // Never manufacture a diagnostic cause or promote a prior precautionary
  // signal to deterministic authority without a newly detected observation.
  const authority = detected.triggered ? 'DETERMINISTIC_REPORTED_HOLD' : previous.safetyAuthority;
  return {...critical, ...locked, primaryCause:'',
    safetyAuthority: authority,
    safetyTriage: detected.triggered || previous.safetyTriage === 'DETERMINISTIC' ? 'DETERMINISTIC' : 'PRECAUTIONARY',
    diagnosisGenerated:false, diagnosticStatus:'SAFETY_TRIAGE_ONLY',
    reassessment: {applied:true, reason:reassessmentReason(job) || 'NEW_TEST_EVIDENCE',
      evidenceCount:Array.isArray(job.tests)?job.tests.length:0, reassessedAt:new Date().toISOString()}};
}

// Pure revision projection shared by saved-evidence safety and reassessment.
function buildReassessmentRevisionPatch(current, reassessed, reason) {
  const provenanceRefreshRequired = needsDtcProvenanceReassessment(current);
  const previousDiagnosis = current.diagnosis || {};
  const revision = current.diagnosis ? Math.max(1, Number(previousDiagnosis.revision) || 1) + 1 : 1;
  const migrationRecords = provenanceRefreshRequired ? jobDtcEvidence(current) : null;
  const migratedEvidencePacket = provenanceRefreshRequired
    ? {
        ...(previousDiagnosis.evidencePacket || {}),
        schemaVersion: 2,
        dtcs: trustedJobDtcs(current),
        dtcProvenance: summarizeDtcProvenance(migrationRecords)
      }
    : previousDiagnosis.evidencePacket;
  // A reassessment must be chronologically newer than every evidence item it consumed.
  // The evidence saver may intentionally assign timestamps 1ms after the prior
  // diagnosis, so Date.now() alone can still land on or before that evidence on
  // a fast runner. Force the replacement diagnosis past the latest persisted test.
  const latestEvidenceMs = Math.max(0, ...(current.tests || []).map(test => Date.parse(test?.recordedAt || '') || 0));
  const previousDiagnosisMs = Date.parse(previousDiagnosis?.recordedAt || '') || 0;
  const reassessedAt = new Date(Math.max(Date.now(), latestEvidenceMs + 1, previousDiagnosisMs + 1)).toISOString();

  return {
    ...(provenanceRefreshRequired ? {
      intake: {
        ...(current.intake || {}),
        dtcEvidence: publicDtcEvidence(migrationRecords),
        obdCodes: trustedJobDtcs(current)
      }
    } : {}),
    diagnosisHistory: [...(current.diagnosisHistory || []), ...(current.diagnosis ? [previousDiagnosis] : [])],
    diagnosis: {
      ...previousDiagnosis,
      evidencePacket: migratedEvidencePacket,
      result: reassessed,
      revision,
      reassessmentReason: reason || reassessed.reassessment?.reason || 'REASSESSMENT',
      recordedAt: reassessedAt,
      stale: false,
      staleReason: null,
      staleAt: null
    }
  };
}

const CLEARED_HOLD_FIELDS = new Set(['driveDisposition', 'safetyRisk', 'safetyWarning', 'safetyAuthority', 'safetyTriage', 'urgency']);
const { POST_CLEARANCE_MODEL_ADVISORY } = require('../core/evidence/post.clearance.advisory');

function sanitizeReassessment(job = {}, previous = {}, candidate = {}, reason = reassessmentReason(job) || 'NEW_TEST_EVIDENCE') {
  const primaryCause = clean(candidate.primaryCause || candidate.diagnosis, 300);
  if (!primaryCause) {
    const error = new Error('Diagnostic reassessment returned no primary cause');
    error.code = 'DIAG_REASSESSMENT_INCOMPLETE';
    throw error;
  }
  const primaryKey = primaryCause.toLowerCase();
  const probability = normalizeProbability(candidate.probability?.length ? candidate.probability : previous.probability);
  const seenSecondary = new Set();
  const secondaryCauses = [
    ...list(candidate.secondaryCauses, 8, 300),
    ...probability.map(item => item.cause)
  ].filter(cause => {
    const key = cause.toLowerCase();
    if (!key || key === primaryKey || seenSecondary.has(key)) return false;
    seenSecondary.add(key);
    return true;
  }).slice(0, 5);

  let recommendedTests = list(candidate.recommendedTests?.length ? candidate.recommendedTests : previous.recommendedTests, 12, 800);
  if (symptomRequiresVehicleMotion(job)) recommendedTests = recommendedTests.filter(test => !isStationaryOnlyTest(test));

  // Stride J2 R2 (owner ruling Brian, Dec 26 2026, Option B): once an
  // audited clearance is in force, the cleared hold's disposition fields are
  // not carried into the new revision, and a model do-not-drive signal is an
  // advisory for the mechanic, never a hold. lockReassessmentSafety still
  // re-holds on a real reported hazard in post-clearance evidence. Without a
  // clearance nothing changes.
  const cleared = previous === job.diagnosis?.result ? clearanceInForce(job) : null;
  const carried = cleared ? CLEARED_HOLD_FIELDS : new Set();
  const modelSignal = !!candidate && typeof candidate === 'object' &&
    (candidate.safetyRisk === true || candidate.driveDisposition === 'DO_NOT_DRIVE');

  const normalizedResult = {
    // Preserve server-owned context from the prior diagnosis only. Model
    // reassessment output cannot replace these fields or clear a safety lock.
    ...Object.fromEntries([
      'evidence', 'knownIssues', 'codeExplanations', 'dtcProvenance',
      'driveDisposition', 'safetyRisk', 'safetyWarning', 'localVehicleTelemetry',
      'vinManufacturingTelemetry', 'calculatedLaborBreakdown', 'partsRiskAnalysis',
      'injectedFieldProtocols', 'vehicleIdentity', 'tagStatus', 'tagOverrides',
      'tagError', 'primaryCauseFlaggedForReview', 'safetyAuthority', 'safetyTriage'
    ].filter(key => Object.hasOwn(previous, key) && !carried.has(key)).map(key => [key, previous[key]])),
    ...Object.fromEntries(['urgency','estimatedRepairTime'].filter(k => typeof previous[k] === 'string' && !carried.has(k)).map(k => [k, previous[k]])),
    ...(cleared ? { driveDisposition: 'NOT_ASSESSED', safetyRisk: false } : {}),
    ...(cleared && modelSignal ? { safetyAdvisory: { source: 'MODEL_SIGNAL_AFTER_CLEARANCE', message: POST_CLEARANCE_MODEL_ADVISORY } } : {}),
    ...Object.fromEntries(['repairSteps','proTips','additionalChecks'].filter(k => Array.isArray(previous[k])).map(k => [k, list(previous[k])])),
    repairAuthorized: false,
    diagnosticStatus: 'UNVERIFIED',
    diagnosisGenerated: true,
    primaryCause,
    secondaryCauses,
    probability,
    recommendedTests,
    notes: sanitizeNotes(candidate.notes ?? previous.notes, trustedJobDtcs(job)),
    diagnosticConfidence: normalizeConfidence(candidate.diagnosticConfidence),
    reassessment: {
      applied: true,
      reason,
      evidenceCount: Array.isArray(job.tests) ? job.tests.length : 0,
      reassessedAt: new Date().toISOString()
    }
  };

  const guarded = applyComponentApplicabilityGuard(
    normalizedResult,
    vehicleConfigurationBoundaryFromJob(job),
    { mechanicObservations: applicabilityMechanicObservations(job) }
  ).output;
  return lockReassessmentSafety(job, guarded, previous);
}

function buildReassessmentPayload(job = {}, reason = reassessmentReason(job)) {
  const previous = job.diagnosis?.result || {};
  const dtcEvidence = jobDtcEvidence(job);
  return {
    reassessmentReason: reason || null,
    vehicle: job.vehicle || {},
    vehicleConfiguration: vehicleConfigurationBoundaryFromJob(job),
    dtcs: trustedDtcCodes(dtcEvidence),
    dtcProvenance: summarizeDtcProvenance(dtcEvidence),
    customerStates: list(job.intake?.customerStates, 8, 500),
    mechanicNotices: list(job.intake?.mechanicNotices, 8, 500),
    previousDiagnosis: {
      primaryCause: clean(previous.primaryCause || previous.diagnosis, 300),
      secondaryCauses: list(previous.secondaryCauses, 8, 300),
      probability: normalizeProbability(previous.probability),
      recommendedTests: list(previous.recommendedTests, 12, 800),
      diagnosticConfidence: previous.diagnosticConfidence || null
    },
    recordedEvidence: (job.tests || []).map(test => ({
      id: clean(test?.id, 120),
      name: clean(test?.name, 500),
      result: clean(test?.result, 800),
      notes: clean(test?.notes, 500),
      passed: typeof test?.passed === 'boolean' ? test.passed : null,
      evidenceRole: clean(test?.evidenceRole || 'NEUTRAL', 30).toUpperCase(),
      confirmedFault: clean(test?.confirmedFault, 300),
      recordedAt: test?.recordedAt || null
    }))
  };
}

async function reassessDiagnosis(job = {}) {
  if (!job.diagnosis?.result) return null;
  const reason = reassessmentReason(job);
  if (!reason) return null;

  const previous = job.diagnosis.result;
  const packet = buildReassessmentPayload(job, reason);
  const migrationInstruction = reason.includes('DTC_PROVENANCE')
    ? '\n- PROVENANCE MIGRATION: the previous diagnosis may have been influenced by legacy DTC values whose source was not recorded. Those legacy values are not authorized now. Re-rank the case from the current packet and do not preserve a prior candidate merely because an excluded legacy code once supported it.'
    : '';
  const systemPrompt = `You are SKSK ProTech's diagnostic reassessment unit. Re-rank an existing diagnosis after the case evidence boundary has changed. Return one JSON object only.\n\nRequired shape:\n{"primaryCause":"string","secondaryCauses":["string"],"probability":[{"cause":"string","likelihood":0}],"recommendedTests":["string"],"notes":"string","diagnosticConfidence":{"percentage":0,"rating":"LOW|MODERATE|HIGH"}}\n\nRules:\n- New physical observations and measurements can and should overturn the previous hypothesis when they conflict with it. Do not anchor on recently replaced parts merely because they are mentioned.\n- Rank causes by the full evidence packet, especially the operating condition under which the symptom occurs.\n- Evidence roles are semantic boundaries: NEUTRAL is an observation only; SUPPORTS raises a hypothesis but does not verify it; REFUTES lowers a hypothesis; CONFIRMS is mechanic-classified confirmation evidence tied to a named confirmedFault.\n- Use words such as observed, reproduced, supports, or points toward for NEUTRAL/SUPPORTS evidence. Do not say that a component fault was confirmed unless the packet contains matching CONFIRMS evidence for that named fault.\n- Distinguish separate faults when evidence supports more than one condition.\n- Never call an unverified cause repair-authorized.\n- vehicleConfiguration is a hard applicability boundary. Manual engine/drivetrain entries are not fitment proof. Do not name a configuration-sensitive component as the diagnosis unless its presence is established by the current configuration or physical mechanic evidence. Otherwise stay at system level or explicitly say if equipped / configuration not verified.\n- recommendedTests must be physically possible and must reproduce or discriminate the actual operating condition. If a proposed test names a component whose presence is not established, phrase the test as if-equipped and verify fitment first.\n- If a symptom occurs only while the vehicle is moving, do not propose a stationary-only test as though it can reproduce that symptom.\n- Do not duplicate the primary cause in secondaryCauses.\n- dtcs contains the ONLY DTC values authorized as diagnostic evidence. dtcProvenance may report excluded entries, but their code values are intentionally unavailable and must not be guessed.\n- If verified dtcs are supplied, never say that no DTCs are present.\n- probability values are candidate weights, not physical-verification confidence.\n- diagnosticConfidence represents confidence in the current diagnostic direction based on evidence sufficiency, not the top candidate's weight.\n- Do not invent TSBs, measurements, completed repairs, components, or vehicle-specific facts absent from the packet.${migrationInstruction}`;

  const aiRes = await aiChat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `CASE_WITH_CURRENT_EVIDENCE_BOUNDARY:\n${JSON.stringify(packet)}` }
    ],
    max_tokens: 1800,
    temperature: 0.1,
    reasoning_effort: 'low',
    response_format: { type: 'json_object' }
  });
  const text = typeof aiRes === 'string' ? aiRes : (aiRes?.choices?.[0]?.message?.content || '');
  const parsed = extractJSON(text);
  if (!parsed || typeof parsed !== 'object') throw new Error('Diagnostic reassessment returned invalid JSON');
  return sanitizeReassessment(job, previous, parsed, reason);
}

module.exports = {
  buildReassessmentPayload,
  hasNewEvidenceSinceDiagnosis,
  needsDtcProvenanceReassessment,
  reassessmentReason,
  legacyDiagnosisDtcValues,
  isPreviewUnverifiedRuntimeCanary,
  normalizeProbability,
  reassessDiagnosis,
  sanitizeReassessment,
  lockReassessmentSafety,
  clearedCurrentHold,
  hasPersistedSafetyHold,
  buildReassessmentRevisionPatch,
  symptomRequiresVehicleMotion,
  isStationaryOnlyTest,
  jobDtcEvidence,
  trustedJobDtcs,
  vehicleConfigurationBoundaryFromJob,
  applicabilityMechanicObservations,
  extractJSON
};
