const { normalizeVehicleIdentifier } = require('./vehicle.identifier');
const { canonicalVin, vinCheckDigit } = require('./vin.canonical');
const { parseMileage } = require('../core/mileage');
const crypto = require('crypto');
const { supabase, persistenceRequired, assertPersistenceConfigured } = require('../db');
const {
  buildVerifiedEstimateSnapshot,
  assertVerifiedEstimateSnapshot
} = require('../core/evidence/verified.estimate.snapshot');
const { buildUnverifiedDiagnosis } = require('../core/evidence/unverified.diagnosis');
const { buildVerifiedCase, verifiedEstimateInput } = require('../core/evidence/verified.case');
const { assertValidDiagnosticResult, isInsufficientEvidenceResult, isSafetyOnlyHoldResult } = require('../core/evidence/diagnostic.candidate');

const VALID_STATES = new Set([
  'DIAGNOSING', 'TESTING', 'VERIFIED', 'ESTIMATED', 'INVOICED', 'DIAG_FAILED',
  'REPAIR_COMPLETED', 'OUTCOME_CONFIRMED'
]);

const PATCH_STATUS_TRANSITIONS = Object.freeze({
  DIAGNOSING: new Set(['DIAGNOSING', 'TESTING', 'DIAG_FAILED']),
  TESTING: new Set(['TESTING', 'VERIFIED', 'DIAG_FAILED']),
  VERIFIED: new Set(['VERIFIED', 'TESTING', 'ESTIMATED']),
  ESTIMATED: new Set(['ESTIMATED', 'TESTING', 'INVOICED']),
  INVOICED: new Set(['INVOICED']),
  DIAG_FAILED: new Set(['DIAG_FAILED']),
  REPAIR_COMPLETED: new Set(['REPAIR_COMPLETED']),
  OUTCOME_CONFIRMED: new Set(['OUTCOME_CONFIRMED'])
});

function assertPatchStatusTransition(currentStatus, nextStatus, job = {}, patch = {}) {
  if (!VALID_STATES.has(nextStatus)) throw new Error(`Invalid job status: ${nextStatus}`);
  const estimateOnlyFinalInvoice = currentStatus === 'DIAGNOSING'
    && nextStatus === 'INVOICED'
    && job?.intake?.estimateOnly === true
    && patch?.invoice?.type === 'FINAL_INVOICE'
    && patch?.invoice?.status === 'FINAL';
  if (estimateOnlyFinalInvoice) return;
  const allowed = PATCH_STATUS_TRANSITIONS[currentStatus];
  if (!allowed || !allowed.has(nextStatus)) {
    throw new Error(`Illegal job status transition: ${currentStatus} -> ${nextStatus}`);
  }
}

const {
  TEST_EVIDENCE_ROLES, isMeaningfulTestResult, normalizeEvidenceRole,
  isVerificationEligibleTest, testConfirmsFault
} = require('../core/evidence/test.evidence.roles');

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function nowIso() {
  return new Date().toISOString();
}

function makeJobId() {
  const now = new Date();
  const date = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `SKSK-${date}-${suffix}`;
}

function normalizeCustomer(input = {}) {
  const customer = input.customer || input.customerInfo || {};
  return {
    name: customer.name || input.customerName || '',
    phone: customer.phone || input.phone || '',
    email: customer.email || input.email || ''
  };
}

// B22: one parser for every odometer entry (commas accepted, tenths rounded
// down); unparseable stays unknown here because routes reject it up front.
function odometer(value) {
  const parsed = parseMileage(value);
  return parsed.valid && parsed.miles !== undefined ? parsed.miles : null;
}

const VIN_CHECK_DIGIT_WARNING = 'VIN check digit does not match, so the VIN may be mistyped; confirm the VIN. This is a warning only and does not block release.';

function normalizeVehicle(input = {}) {
  const vehicle = input.vehicle || input.vehicleInfo || {};
  // S-01 / T-01 / S2-01: the VIN is stored in canonical form (or '' when it is
  // not a valid VIN, exactly as release already treats it). What was typed is
  // kept in vinEntered for the record when it differs.
  const typedVin = typeof (input.vin || vehicle.vin) === 'string' ? String(input.vin || vehicle.vin).trim() : '';
  const vin = canonicalVin(typedVin) || '';
  const checkDigit = vinCheckDigit(vin);
  return {
    year: vehicle.year || input.year || '',
    make: vehicle.make || input.make || '',
    model: vehicle.model || input.model || '',
    trim: vehicle.trim || input.trim || '',
    engine: vehicle.engine || input.engine || '',
    vin,
    ...(typedVin && typedVin !== vin ? { vinEntered: typedVin.slice(0, 64) } : {}),
    // Owner ruling A1 (Dec 27 2026): MISMATCH is a warning only, never a block.
    vinCheckDigit: checkDigit,
    ...(checkDigit === 'MISMATCH' ? { vinWarning: VIN_CHECK_DIGIT_WARNING } : {}),
    // Stride H1: shop plate or unit number; invalid input never persists.
    identifier: normalizeVehicleIdentifier(vehicle.identifier),
    mileage: odometer(input.mileage) ?? odometer(vehicle.mileage)
  };
}

function memoryStore() {
  global.__jobs = global.__jobs || {};
  return global.__jobs;
}

function normalizeShopId(shopId) {
  return String(shopId || '').trim();
}

function cacheKey(jobId, shopId = '') {
  const shop = normalizeShopId(shopId);
  return shop ? `${shop}::${jobId}` : jobId;
}

// An empty caller shop no longer means "every shop": it can only see jobs that
// were themselves stored without a shop (unscoped development/test jobs).
function jobBelongsToShop(job, shopId = '') {
  return normalizeShopId(job?.shopId) === normalizeShopId(shopId);
}

function clonePayload(job) {
  return job ? JSON.parse(JSON.stringify(job)) : job;
}

function storedRevision(job) {
  const revision = Number(job?.revision);
  return Number.isInteger(revision) && revision > 0 ? revision : 0;
}

function revisionConflictError(jobId, expectedRevision) {
  const conflict = new Error('Job was changed by another request; reload the job and try again');
  conflict.code = 'JOB_REVISION_CONFLICT';
  conflict.statusCode = 409;
  conflict.jobId = jobId;
  conflict.expectedRevision = expectedRevision;
  return conflict;
}

// Optimistic concurrency: every stored job carries payload.revision. A write
// succeeds only if the stored revision still equals the revision the caller
// loaded; otherwise it fails with JOB_REVISION_CONFLICT (409) instead of
// silently overwriting another request's change. Rows written before this
// guard have no revision and are treated as revision 0.
// The memory cache is updated only after the durable write succeeds, so a
// failed write can never be served back as if it had been saved.
// Stride R1: a keyed initial diagnosis carries diagnosisAttempt.fence, a random
// token minted with the claim in the first insert. A completion or failure
// write names the fence it holds; the write commits only while the stored
// attempt is still PROCESSING under that same fence (and at the same revision),
// so a stale worker can never overwrite an UNRESOLVED or completed attempt.
function attemptFenceError(jobId) {
  const error = new Error('This diagnosis attempt is no longer the active claim; its result was not recorded');
  error.code = 'DIAGNOSIS_ATTEMPT_FENCED';
  error.statusCode = 409;
  error.jobId = jobId;
  return error;
}

function holdsAttemptFence(job, expectedFence) {
  return typeof expectedFence === 'string' && !!expectedFence &&
    job?.diagnosisAttempt?.state === 'PROCESSING' && job.diagnosisAttempt.fence === expectedFence;
}

async function persist(job, shopId = '', { create = false, requireDurable = false, expectedFence } = {}) {
  assertPersistenceConfigured();
  const ownerShopId = normalizeShopId(shopId || job.shopId);
  if (ownerShopId) job.shopId = ownerShopId;
  const expectedRevision = create ? 0 : storedRevision(job);
  const key = cacheKey(job.jobId, ownerShopId);
  const saved = { ...job, revision: expectedRevision + 1 };
  const fenced = !create && expectedFence !== undefined;

  if (!supabase) {
    const cached = memoryStore()[key];
    if (fenced && !holdsAttemptFence(cached, expectedFence)) throw attemptFenceError(job.jobId);
    if (create ? cached : (cached && storedRevision(cached) !== expectedRevision)) {
      throw revisionConflictError(job.jobId, expectedRevision);
    }
    memoryStore()[key] = clonePayload(saved);
    job.revision = saved.revision;
    return saved;
  }

  const row = {
    job_id: saved.jobId,
    // PR-B: the server-resolved owner is written to the durable column on
    // every save, never from user-editable input. An unscoped (auth-off,
    // development) job stays NULL; it is never assigned a default shop.
    // Deploy order: supabase/migrations/20260930040500 must be applied first.
    shop_id: normalizeShopId(saved.shopId) || null,
    status: saved.status,
    customer_name: saved.customer.name || null,
    customer_phone: saved.customer.phone || null,
    customer_email: saved.customer.email || null,
    vehicle_year: Number(saved.vehicle.year) || null,
    vehicle_make: saved.vehicle.make || null,
    vehicle_model: saved.vehicle.model || null,
    vehicle_vin: saved.vehicle.vin || null,
    mileage: odometer(saved.vehicle.mileage),
    payload: saved,
    updated_at: nowIso()
  };

  let written = 0;
  try {
    if (create) {
      const { error } = await supabase.from('service_jobs').insert(row);
      if (error) {
        if (error.code === '23505') throw revisionConflictError(saved.jobId, 0);
        throw error;
      }
      written = 1;
    } else {
      let query = supabase.from('service_jobs').update(row).eq('job_id', saved.jobId);
      query = expectedRevision > 0
        ? query.eq('payload->>revision', String(expectedRevision))
        : query.is('payload->revision', null);
      if (fenced) {
        query = query.eq('payload->diagnosisAttempt->>fence', String(expectedFence))
          .eq('payload->diagnosisAttempt->>state', 'PROCESSING');
      }
      const { data, error } = await query.select('job_id');
      if (error) throw error;
      written = Array.isArray(data) ? data.length : 0;
    }
  } catch (err) {
    if (['JOB_REVISION_CONFLICT', 'DIAGNOSIS_ATTEMPT_FENCED'].includes(err?.code)) {
      invalidateJobCache(saved.jobId, ownerShopId);
      throw err;
    }
    console.error('[JobLifecycle] Supabase persist failed:', err.message || err);
    // PR-B cache ordering: the database commits first and the cache follows.
    // A failed database write never leaves the cache claiming a state that
    // was not stored, in any environment; the old development fallback that
    // kept the unsaved job in memory is retired.
    invalidateJobCache(saved.jobId, ownerShopId);
    const persistenceError = new Error('Persistent job storage is unavailable');
    persistenceError.code = 'PERSISTENCE_WRITE_FAILED';
    persistenceError.cause = err;
    throw persistenceError;
  }

  if (written !== 1) {
    invalidateJobCache(saved.jobId, ownerShopId);
    // A fenced write cannot tell a moved fence from a moved revision by row
    // count alone; either way the caller no longer holds the active claim.
    if (fenced) throw attemptFenceError(saved.jobId);
    throw revisionConflictError(saved.jobId, expectedRevision);
  }
  memoryStore()[key] = clonePayload(saved);
  job.revision = saved.revision;
  return saved;
}

// Diagnostic hypotheses never confer repair authority; mechanic verification is
// stored separately on the job and is not modified by this read projection.
const { POST_CLEARANCE_MODEL_ADVISORY } = require('../core/evidence/post.clearance.advisory');

function projectStoredDiagnosis(diagnosis) {
  // Only the server result contract may enter the initial diagnosis record.
  // Server-derived evidence objects are produced by the route, not the model.
  const allowed = [
    'urgency', 'safetyRisk', 'primaryCause', 'secondaryCauses', 'codeExplanations',
    'probability', 'knownIssues', 'repairSteps', 'proTips', 'recommendedTests',
    'additionalChecks', 'estimatedRepairTime', 'notes', 'diagnosticConfidence',
    'localVehicleTelemetry', 'injectedFieldProtocols', 'calculatedLaborBreakdown',
    'partsRiskAnalysis', 'vinManufacturingTelemetry', 'dtcProvenance', 'evidence',
    'vehicleConfiguration', 'vehicleIdentity', 'tagStatus', 'tagOverrides', 'tagError',
    'primaryCauseFlaggedForReview', 'safetyAuthority', 'safetyTriage', 'safetyWarning',
    'driveDisposition', 'diagnosticStatus', 'diagnosisGenerated', 'reassessment', 'diagnosis', 'generationFailed', 'parseFailed'
  ];
  const result = Object.fromEntries(allowed.filter(key => Object.hasOwn(diagnosis, key))
    .map(key => [key, diagnosis[key]]));
  // Stride J2 R2: only the server's own post-clearance advisory is kept.
  const advisory = diagnosis.safetyAdvisory;
  if (advisory && advisory.source === 'MODEL_SIGNAL_AFTER_CLEARANCE' && advisory.message === POST_CLEARANCE_MODEL_ADVISORY) {
    result.safetyAdvisory = { source: advisory.source, message: advisory.message };
  }
  if (Array.isArray(result.probability)) {
    result.probability = result.probability
      .filter(value => value && typeof value.cause === 'string' && Number.isFinite(value.likelihood))
      .map(({ cause, likelihood }) => ({ cause, likelihood }));
  }
  for (const key of ['secondaryCauses','repairSteps','proTips','recommendedTests','additionalChecks']) {
    if (Object.hasOwn(result,key)) result[key] = Array.isArray(result[key]) ? result[key].filter(v => typeof v === 'string') : [];
  }
  result.repairAuthorized = false;
  if (diagnosis.driveDisposition === 'DO_NOT_DRIVE' && diagnosis.diagnosticStatus === 'SAFETY_TRIAGE_ONLY' && diagnosis.diagnosisGenerated === false) {
    result.diagnosticStatus = 'SAFETY_TRIAGE_ONLY';
    result.diagnosisGenerated = false;
  } else if (!isInsufficientEvidenceResult(result) && !isSafetyOnlyHoldResult(result)) {
    result.diagnosticStatus = 'UNVERIFIED';
    result.diagnosisGenerated = true;

  }
  return result;
}

function safeJobRead(job) {
  const copy = clonePayload(job);
  if (copy.diagnosis?.result) copy.diagnosis.result = projectStoredDiagnosis(copy.diagnosis.result);
  if (copy.result && typeof copy.result === 'object') copy.result = projectStoredDiagnosis(copy.result);
  if (Array.isArray(copy.diagnosisHistory)) {
    for (const entry of copy.diagnosisHistory) if (entry?.result) entry.result = projectStoredDiagnosis(entry.result);
  }
  return copy;
}

async function getJob(jobId, shopId = '', { fresh = false, strict = false } = {}) {
  if (!jobId) return null;
  const ownerShopId = normalizeShopId(shopId);
  const memory = memoryStore()[cacheKey(jobId, ownerShopId)];
  if ((!fresh || !supabase) && memory && jobBelongsToShop(memory, ownerShopId)) return safeJobRead(memory);
  if (!supabase) return null;

  try {
    let query = supabase
      .from('service_jobs')
      .select('payload')
      .eq('job_id', jobId);
    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    if (!data?.payload || !jobBelongsToShop(data.payload, ownerShopId)) {
      if (fresh) delete memoryStore()[cacheKey(jobId, ownerShopId)];
      return null;
    }
    const job = data.payload;
    memoryStore()[cacheKey(jobId, ownerShopId || job.shopId)] = clonePayload(job);
    return safeJobRead(job);
  } catch (err) {
    // strict: a caller that must tell "not found" from "storage down" (Resume
    // Job) still gets the cached copy first, but a failed DB read throws
    // instead of reading as a missing job.
    if (fresh || strict) {
      const readError = new Error('Persistent job storage is unavailable');
      readError.code = 'PERSISTENCE_READ_FAILED';
      readError.cause = err;
      throw readError;
    }
    return null;
  }
}

function invalidateJobCache(jobId, shopId = '') {
  const shop = normalizeShopId(shopId);
  if (shop) delete memoryStore()[cacheKey(jobId, shop)];
  else {
    for (const key of Object.keys(memoryStore())) {
      if (key === jobId || key.endsWith(`::${jobId}`)) delete memoryStore()[key];
    }
  }
}

function buildNewJob(input = {}, shopId = '') {
  const jobId = input.jobId || makeJobId();
  // PR-B: ownership comes only from the server-resolved caller, never input.
  const ownerShopId = normalizeShopId(shopId);
  const createdAt = nowIso();
  const job = {
    jobId,
    invoiceNumber: jobId,
    shopId: ownerShopId || '',
    status: 'DIAGNOSING',
    createdAt,
    updatedAt: createdAt,
    customer: normalizeCustomer(input),
    vehicle: normalizeVehicle(input),
    intake: {
      customerStates: input.customerStates || input.symptoms || [],
      mechanicNotices: input.mechanicNotices || input.notes || [],
      obdCodes: input.obdCodes || input.codes || []
    },
    diagnosis: null,
    unverifiedDiagnosis: null,
    tests: [],
    verification: null,
    estimate: null,
    invoice: null
  };
  return job;
}

async function createJob(input = {}, shopId = '') {
  const job = buildNewJob(input, shopId);
  return persist(job, job.shopId, { create: true });
}

// Stable shop-scoped creation identity. Each operation has its own namespace;
// the existing job_id unique constraint arbitrates competing inserts.
function creationRequestKey(input, invalid) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const parse = value => {
    if (value === undefined) return '';
    if (typeof value !== 'string' || !value.length || value.length > 160 || /[^A-Za-z0-9._:-]/.test(value)) throw invalid();
    return value;
  };
  const requestId = parse(input.requestId);
  const alias = parse(input.idempotencyKey);
  if (requestId && alias && requestId !== alias) throw invalid();
  return requestId || alias;
}

function creationKeyError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function estimateJobRequestKey(input) {
  return creationRequestKey(input, () => creationKeyError(
    'Invalid estimate-only creation request key or conflicting aliases', 'INVALID_ESTIMATE_JOB_REQUEST_KEY', 400));
}

function creationRequestHash(value) {
  // Object order is immaterial; array order and JSON value types remain meaningful.
  const json = JSON.stringify(value, (_, entry) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]]))
      : entry);
  return crypto.createHash('sha256').update(json).digest('hex');
}

function initialDiagnosisJobId(shopId, key) {
  return 'SKSK-D-' + creationRequestHash(['INITIAL_DIAGNOSIS_V1', normalizeShopId(shopId), key]).slice(0, 32).toUpperCase();
}

function replayInitialDiagnosisJob(existing, proposal) {
  if (existing.jobId !== proposal.jobId || existing.creationRequest?.kind !== 'INITIAL_DIAGNOSIS' ||
      existing.creationRequest?.version !== 1 || existing.creationRequest?.intakeFingerprint !== proposal.creationRequest.intakeFingerprint) {
    throw creationKeyError('The initial diagnosis creation key was already used with a different intake',
      'DIAGNOSIS_CREATION_KEY_REUSED', 409);
  }
  return { created: false, job: existing };
}

// Stride R1 (#216, no migration): the claim lease uses the application
// server's clock, not the database clock. #216 asks for database now(); that
// needs an RPC or migration and is approximated here. Tests replace now().
const diagnosisAttemptClock = { now: () => Date.now() };
const DEFAULT_DIAGNOSIS_LEASE_MS = 15 * 60 * 1000; // longer than the 12-minute browser budget

function diagnosisLeaseMs() {
  const configured = Number(process.env.DIAGNOSIS_CLAIM_LEASE_MS);
  return Number.isSafeInteger(configured) && configured >= 1000 ? configured : DEFAULT_DIAGNOSIS_LEASE_MS;
}

function attemptLeaseExpired(attempt, nowMs = diagnosisAttemptClock.now()) {
  const expires = Date.parse(attempt?.leaseExpiresAt || '');
  return !Number.isFinite(expires) || nowMs >= expires;
}

// Reads the truth about a keyed attempt for a same-key, same-intake retry.
// It never runs or re-runs the engine. An expired PROCESSING claim is
// recorded durably as UNRESOLVED (fenced) so a late, stale worker can no
// longer complete it; a storage failure while recording it surfaces as 503.
async function resolveDiagnosisAttempt(job, shopId = '') {
  const attempt = job?.diagnosisAttempt;
  if (!attempt || attempt.version !== 1) return { state: 'LEGACY', job };
  if (attempt.state !== 'PROCESSING') return { state: attempt.state, job };
  if (!attemptLeaseExpired(attempt)) return { state: 'PROCESSING', job };
  try {
    const marked = await patchJob(job.jobId, {
      diagnosisAttempt: {
        ...attempt,
        state: 'UNRESOLVED',
        unresolvedAt: new Date(diagnosisAttemptClock.now()).toISOString(),
        reason: 'LEASE_EXPIRED_WITHOUT_COMPLETION'
      }
    }, shopId, { expectedRevision: storedRevision(job), expectedFence: attempt.fence, requireDurable: true });
    return { state: 'UNRESOLVED', job: marked };
  } catch (error) {
    if (!['JOB_REVISION_CONFLICT', 'DIAGNOSIS_ATTEMPT_FENCED'].includes(error?.code)) throw error;
    // Another request settled the attempt first; report what it committed.
    const current = await getJob(job.jobId, shopId, { fresh: true });
    if (!current) throw error;
    if (current.diagnosisAttempt?.version !== 1) return { state: 'LEGACY', job: current };
    return { state: current.diagnosisAttempt.state, job: current };
  }
}

// Read-only status view of a keyed attempt for shop-scoped polling: never the
// fence, never the stored response, never partial evidence. An expired
// PROCESSING claim reads as UNRESOLVED (its worker refuses to record late).
function publicDiagnosisAttempt(job, nowMs = diagnosisAttemptClock.now()) {
  const attempt = job?.diagnosisAttempt;
  if (!attempt || attempt.version !== 1) return null;
  const state = attempt.state === 'PROCESSING' && attemptLeaseExpired(attempt, nowMs) ? 'UNRESOLVED' : attempt.state;
  return {
    state,
    claimedAt: attempt.claimedAt || null,
    leaseExpiresAt: attempt.leaseExpiresAt || null,
    ...(attempt.settledAt ? { settledAt: attempt.settledAt } : {}),
    ...(attempt.unresolvedAt ? { unresolvedAt: attempt.unresolvedAt } : {}),
    clock: attempt.clock || 'APP_SERVER'
  };
}

function withPublicDiagnosisAttempt(job) {
  if (!job || !job.diagnosisAttempt) return job;
  return { ...job, diagnosisAttempt: publicDiagnosisAttempt(job) };
}

// A fenced write of the attempt record alone (used when a committed
// deterministic hold refuses a contradictory downstream answer).
async function recordDiagnosisAttempt(jobId, attempt, shopId = '', { expectedRevision, expectedFence } = {}) {
  return patchJob(jobId, { diagnosisAttempt: attempt }, shopId, { expectedRevision, expectedFence, requireDurable: true });
}

// Null means the caller did not opt into keyed creation. Legacy unkeyed callers
// keep their existing lifecycle behavior. A successful insert alone admits the
// initial route; replay never claims an old diagnostic result is current.
async function createInitialDiagnosisJob(input = {}, shopId = '') {
  const key = creationRequestKey(input, () => creationKeyError(
    'Invalid initial diagnosis creation request key or conflicting aliases', 'INVALID_DIAGNOSIS_CREATION_KEY', 400));
  if (!key) return null;
  assertPersistenceConfigured();
  const owner = normalizeShopId(shopId);
  const { requestId, idempotencyKey, jobId: ignoredJobId, shopId: ignoredShopId, ...intake } = input;
  const jobId = initialDiagnosisJobId(owner, key);
  const job = buildNewJob({ ...intake, jobId }, owner);
  // Bind all submitted diagnostic input, including non-persisted measurement,
  // provenance and pricing fields. Only key aliases and untrusted identity are
  // excluded. Store the fingerprint, not the raw key or another intake copy.
  job.creationRequest = { kind: 'INITIAL_DIAGNOSIS', version: 1, intakeFingerprint: creationRequestHash(intake) };
  const { resolveRequestDtcEvidence, publicDtcEvidence, trustedDtcCodes, summarizeDtcProvenance } = require('../core/evidence/dtc.provenance');
  const records = resolveRequestDtcEvidence(intake);
  const list = value => Array.isArray(value) ? value : [];
  job.intake = {
    ...job.intake,
    customerStates: [...list(intake.symptoms), ...list(intake.customerStates)],
    mechanicNotices: [...list(intake.mechanicNotices), ...list(intake.notes)],
    dtcEvidence: publicDtcEvidence(records),
    obdCodes: trustedDtcCodes(records)
  };
  // A committed-but-unacknowledged insert must not strand reported critical
  // observations without their deterministic restriction. Run the same
  // reported-symptom detector as the route, before the first durable write.
  const { detectCriticalSafety, criticalSafetyResult } = require('../core/orchestrator/reported.safety');
  const observations = [...job.intake.customerStates, ...job.intake.mechanicNotices].map(value => String(value).trim()).filter(Boolean);
  const detected = detectCriticalSafety(observations);
  if (detected.triggered) {
    const result = {
      ...criticalSafetyResult(detected, { ...summarizeDtcProvenance(records), records: publicDtcEvidence(records) }),
      primaryCause: '', safetyAuthority: 'DETERMINISTIC_REPORTED_HOLD'
    };
    job.status = 'TESTING';
    job.diagnosis = { result, traceLog: null, revision: 1, recordedAt: job.createdAt };
  }
  // Stride R1: the claim is committed in the same first insert as the job, so
  // "job exists" and "an attempt was claimed" can never disagree. The lease is
  // read from this server's clock (no migration; see diagnosisAttemptClock).
  const claimedAtMs = diagnosisAttemptClock.now();
  job.diagnosisAttempt = {
    version: 1,
    state: 'PROCESSING',
    claimedAt: new Date(claimedAtMs).toISOString(),
    leaseExpiresAt: new Date(claimedAtMs + diagnosisLeaseMs()).toISOString(),
    clock: 'APP_SERVER',
    fence: crypto.randomBytes(16).toString('hex')
  };
  const existing = await getJob(jobId, owner, { fresh: true });
  if (existing) return replayInitialDiagnosisJob(existing, job);
  try {
    const created = await persist(job, owner, { create: true, requireDurable: true });
    return { created: true, job: created, fence: created.diagnosisAttempt.fence };
  } catch (error) {
    if (error?.code !== 'JOB_REVISION_CONFLICT') throw error;
    const existing = await getJob(jobId, owner, { fresh: true });
    if (!existing) throw error;
    return replayInitialDiagnosisJob(existing, job);
  }
}

function replayEstimateJob(existing, proposal) {
  if (existing.jobId !== proposal.jobId || existing.intake?.estimateOnly !== true ||
      existing.creationRequest?.kind !== 'ESTIMATE_ONLY' ||
      existing.creationRequest?.version !== 1 ||
      existing.creationRequest?.intakeFingerprint !== proposal.creationRequest.intakeFingerprint) {
    const error = new Error('The estimate-only creation request key was already used with a different intake');
    error.code = 'ESTIMATE_JOB_IDEMPOTENCY_KEY_REUSED';
    error.statusCode = 409;
    throw error;
  }
  return { created: false, job: existing };
}

async function createEstimateOnlyJob(input = {}, shopId = '') {
  assertPersistenceConfigured();
  const key = estimateJobRequestKey(input);
  const owner = normalizeShopId(shopId);
  // Keyed IDs have their own deterministic namespace, independent of date.
  // This preserves the existing date-based ID format for unkeyed jobs and
  // uses the existing unique job_id constraint without any new migration.
  const jobId = key
    ? `SKSK-Q-${creationRequestHash(['ESTIMATE_ONLY_V1', owner, key]).slice(0, 32).toUpperCase()}`
    : undefined;
  const job = buildNewJob({ ...input, jobId, shopId: undefined }, owner);
  job.intake = {
    ...job.intake,
    estimateOnly: true,
    requestedService: clean(input.requestedService || input.title).slice(0, 600)
  };

  if (key) {
    job.creationRequest = {
      kind: 'ESTIMATE_ONLY',
      version: 1,
      intakeFingerprint: creationRequestHash({ customer: job.customer, vehicle: job.vehicle, intake: job.intake })
    };
    const existing = await getJob(job.jobId, owner, { fresh: true });
    if (existing) return replayEstimateJob(existing, job);
  }

  try {
    return { created: true, job: await persist(job, owner, { create: true, requireDurable: true }) };
  } catch (error) {
    // A concurrent insert may win after the fresh read. A unique violation
    // never authorizes modifying an existing row; re-read in the same shop.
    if (!key || error?.code !== 'JOB_REVISION_CONFLICT') throw error;
    const existing = await getJob(job.jobId, owner, { fresh: true });
    if (!existing) throw error;
    return replayEstimateJob(existing, job);
  }
}

// S9: strict callers get PERSISTENCE_READ_FAILED on a failed lookup instead of
// a memory-only list that can silently omit return visits (and their holds).
async function findReturnVisits(priorJobId, shopId = '', { strict = false } = {}) {
  if (!priorJobId) return [];
  const ownerShopId = normalizeShopId(shopId);
  const seen = new Map();

  for (const job of Object.values(memoryStore())) {
    if (jobBelongsToShop(job, ownerShopId) && job?.relationship?.type === 'RETURN_VISIT' && job.relationship.priorLifecycleNumber === priorJobId) {
      seen.set(job.jobId, job);
    }
  }

  if (supabase) {
    try {
      const pageSize = 100;
      let afterJobId = null;
      for (;;) {
        let query = supabase.from('service_jobs').select('job_id,payload')
          .eq('payload->relationship->>type', 'RETURN_VISIT')
          .eq('payload->relationship->>priorLifecycleNumber', priorJobId);
        query = ownerShopId
          ? query.eq('payload->>shopId', ownerShopId)
          : query.or('payload->>shopId.eq.,payload->>shopId.is.null');
        if (afterJobId !== null) query = query.gt('job_id', afterJobId);
        const { data, error } = await query.order('job_id', { ascending: true }).limit(pageSize);
        if (error) throw error;
        if (!data?.length) break;
        for (const row of data) {
          const job = row?.payload;
          if (jobBelongsToShop(job, ownerShopId) && job?.relationship?.type === 'RETURN_VISIT' && job.relationship.priorLifecycleNumber === priorJobId) {
            seen.set(job.jobId, job);
            memoryStore()[cacheKey(job.jobId, ownerShopId || job.shopId)] = job;
          }
        }
        const nextJobId = data[data.length - 1].job_id;
        if (!nextJobId || nextJobId === afterJobId) throw new Error('Return-visit pagination did not advance');
        afterJobId = nextJobId;
      }
    } catch (err) {
      if (strict) {
        console.warn('[JobLifecycle] Return-visit lookup failed');
        const readError = new Error('Return-visit storage is unavailable');
        readError.code = 'PERSISTENCE_READ_FAILED';
        throw readError;
      }
      console.warn('[JobLifecycle] Return-visit lookup failed, memory results retained');
    }
  }

  return [...seen.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

// An explicit return visit is a same-vehicle lineage, not proof that an
// earlier recorded restriction was resolved. Read ancestors in the caller's
// shop so older, pre-hold-propagation intermediate visits cannot hide it.
async function returnVisitHoldSource(prior, shopId) {
  const { hasPersistedSafetyHold } = require('./diagnostic.reassessment');
  const seen = new Set();
  let current = prior;
  while (current) {
    if (seen.has(current.jobId) || seen.size >= 100) throw new Error('Return-visit safety history could not be resolved');
    seen.add(current.jobId);
    if (hasPersistedSafetyHold(current.diagnosis?.result)) return current;
    if (current.relationship?.type !== 'RETURN_VISIT') return null;
    const parentId = current.relationship.priorLifecycleNumber;
    current = parentId ? await getJob(parentId, shopId, { fresh: true }) : null;
    if (!current) throw new Error('Return-visit safety history could not be resolved');
  }
  return null;
}

function returnVisitRequestKey(input) {
  return creationRequestKey(input, () => creationKeyError(
    'Invalid return-visit creation request key or conflicting aliases', 'INVALID_RETURN_VISIT_REQUEST_KEY', 400));
}

// Bind only what the caller submitted (plus the parent), never values copied
// from the parent, so a later edit to the parent cannot turn an honest retry
// into a false key-reuse conflict.
function returnVisitFingerprint(priorJobId, input) {
  const list = value => Array.isArray(value) ? value : [];
  return creationRequestHash({
    priorLifecycleNumber: priorJobId,
    mileage: odometer(input.mileage) ?? null,
    customerStates: list(input.customerStates),
    mechanicNotices: list(input.mechanicNotices),
    obdCodes: list(input.obdCodes)
  });
}

function replayReturnVisit(existing, priorJobId, fingerprint) {
  if (existing.relationship?.type !== 'RETURN_VISIT' || existing.relationship?.priorLifecycleNumber !== priorJobId ||
      existing.creationRequest?.kind !== 'RETURN_VISIT' || existing.creationRequest?.version !== 1 ||
      existing.creationRequest?.intakeFingerprint !== fingerprint) {
    throw creationKeyError('The return-visit creation key was already used with a different parent or intake',
      'RETURN_VISIT_KEY_REUSED', 409);
  }
  return existing;
}

function buildReturnVisit(prior, source, input, shopId, jobId) {
  const job = buildNewJob({
    ...(jobId ? { jobId } : {}),
    customer: clonePlain(prior.customer || {}),
    vehicle: {
      ...clonePlain(prior.vehicle || {}),
      mileage: odometer(input.mileage) ?? odometer(prior.vehicle?.mileage)
    },
    customerStates: Array.isArray(input.customerStates) ? input.customerStates : [],
    mechanicNotices: Array.isArray(input.mechanicNotices) ? input.mechanicNotices : [],
    obdCodes: Array.isArray(input.obdCodes) ? input.obdCodes : []
  }, shopId);
  job.relationship = {
    type: 'RETURN_VISIT',
    priorLifecycleNumber: prior.jobId,
    rootLifecycleNumber: prior.relationship?.rootLifecycleNumber || prior.jobId,
    createdFromPriorAt: job.createdAt
  };
  // Only the restriction and its scoped provenance travel across the visit.
  // Do not copy old model prose, evidence, candidate, or verified authority.
  const { lockReassessmentSafety } = require('./diagnostic.reassessment');
  const inherited = source ? {
    driveDisposition: 'DO_NOT_DRIVE',
    safetyTriage: 'PRECAUTIONARY',
    safetyAuthority: 'PRIOR_LIFECYCLE_PRECAUTIONARY_HOLD',
    safetyWarning: 'A DO NOT DRIVE restriction was recorded in this vehicle’s linked lifecycle history. No clearance is recorded. Arrange towing and professional stationary inspection.'
  } : {};
  const result = lockReassessmentSafety(job, null, inherited);
  if (result) {
    delete result.reassessment; // new visit, not a reassessment of prior evidence
    job.status = 'TESTING';
    job.diagnosis = {
      result, traceLog: null, revision: 1, recordedAt: job.createdAt,
      ...(source ? { inheritedSafetyHold: {
        priorLifecycleNumber: prior.jobId,
        sourceLifecycleNumber: source.jobId,
        sourceJobRevision: storedRevision(source)
      } } : {})
    };
  }
  return job;
}

// Returns { job, created, lineageHeld } or null when the parent is not in the
// caller's shop. Unkeyed calls keep the existing behavior. A keyed call has a
// deterministic shop-scoped SKSK-R- identity; the existing unique job_id
// constraint arbitrates competing inserts, and the first durable insert
// carries the relationship, the inherited restriction and the creation
// binding. Replay never writes. Its lineageHeld reports a restriction recorded
// in the lineage now, even one recorded after this visit was created, so a
// replay never reads as clearer than the history (fail closed).
async function createReturnVisitResult(priorJobId, input = {}, shopId = '') {
  input = input || {};
  const key = returnVisitRequestKey(input);
  if (key) assertPersistenceConfigured();
  const owner = normalizeShopId(shopId);
  const prior = await getJob(priorJobId, owner, { fresh: true });
  if (!prior) return null;
  const source = await returnVisitHoldSource(prior, owner);
  if (!key) {
    const job = buildReturnVisit(prior, source, input, owner);
    // The relationship and restriction must exist in the first durable insert.
    // No successful orphan child and no memory fallback on configured DB failure.
    return { job: await persist(job, job.shopId, { create: true, requireDurable: true }), created: true, lineageHeld: !!source };
  }
  const fingerprint = returnVisitFingerprint(prior.jobId, input);
  const jobId = 'SKSK-R-' + creationRequestHash(['RETURN_VISIT_V1', owner, key]).slice(0, 32).toUpperCase();
  const existing = await getJob(jobId, owner, { fresh: true });
  if (existing) return { job: replayReturnVisit(existing, prior.jobId, fingerprint), created: false, lineageHeld: !!source };
  const job = buildReturnVisit(prior, source, input, owner, jobId);
  job.creationRequest = { kind: 'RETURN_VISIT', version: 1, intakeFingerprint: fingerprint };
  try {
    return { job: await persist(job, owner, { create: true, requireDurable: true }), created: true, lineageHeld: !!source };
  } catch (error) {
    // A concurrent insert may win after the fresh read. A unique violation
    // never authorizes modifying an existing row; re-read in the same shop.
    if (error?.code !== 'JOB_REVISION_CONFLICT') throw error;
    const winner = await getJob(jobId, owner, { fresh: true });
    if (!winner) throw error;
    return { job: replayReturnVisit(winner, prior.jobId, fingerprint), created: false, lineageHeld: !!source };
  }
}

async function createReturnVisit(priorJobId, input = {}, shopId = '') {
  const result = await createReturnVisitResult(priorJobId, input, shopId);
  return result ? result.job : null;
}

async function patchJob(jobId, patch = {}, shopId = '', { expectedRevision, requireDurable = false, expectedFence } = {}) {
  const job = await getJob(jobId, shopId);
  if (!job) return null;
  if (expectedFence !== undefined && !holdsAttemptFence(job, expectedFence)) throw attemptFenceError(jobId);
  if (expectedRevision !== undefined && storedRevision(job) !== expectedRevision) {
    throw revisionConflictError(jobId, expectedRevision);
  }
  const nextStatus = patch.status || job.status;
  assertPatchStatusTransition(job.status, nextStatus, job, patch);
  const { revision: _ignoredRevision, ...safePatch } = patch || {};
  const updated = { ...job, ...safePatch, status: nextStatus, updatedAt: nowIso() };
  return persist(updated, shopId, { requireDurable, ...(expectedFence !== undefined ? { expectedFence } : {}) });
}

function comparableVin(value) {
  return canonicalVin(value) || String(value || '').toUpperCase().replace(/[\s-]+/g, '');
}

// PR-B: an evidence packet binds to the job's VIN. A packet that names a VIN
// must match the job's VIN exactly (case, spaces and dashes aside); a packet
// for one vehicle never attaches to another job or vehicle. A packet with no
// VIN is stamped with the job's VIN so the binding is recorded.
function bindEvidencePacketVin(packet, job) {
  if (!job) return packet;
  const jobVin = comparableVin(job.vehicle?.vin);
  const packetVin = comparableVin(packet?.vehicle?.vin);
  if (packetVin && packetVin !== jobVin) {
    throw Object.assign(new Error('Evidence packet VIN does not match this job\'s VIN. Nothing was recorded.'), {
      code: 'EVIDENCE_PACKET_VIN_MISMATCH', statusCode: 409
    });
  }
  if (!packetVin && jobVin) return { ...packet, vehicle: { ...(packet.vehicle || {}), vin: String(job.vehicle.vin).trim() } };
  return packet;
}

// B7: an optional evidencePacket and sanitized intake are written in the SAME
// revision-guarded write as the result, so a diagnosis result can never be
// stored without the packet that VERIFY, reassessment and the knowledge core read.
async function recordDiagnosis(jobId, diagnosis, traceLog = null, shopId = '', options = {}) {
  const { evidencePacket, intake, diagnosisAttempt, ...writeOptions } = options || {};
  // An explicit insufficient-evidence result (no candidate, not repair-authorized)
  // may be persisted for testing; an explicit safety-only hold may
  // also be retained without a cause. VERIFY and Estimate still require a candidate.
  if (!isInsufficientEvidenceResult(diagnosis) && !isSafetyOnlyHoldResult(diagnosis)) {
    assertValidDiagnosticResult(diagnosis, 'Diagnosis persistence requires a valid diagnostic candidate');
  }
  const result = projectStoredDiagnosis(diagnosis);
  if (!isInsufficientEvidenceResult(result) && !isSafetyOnlyHoldResult(result)) {
    assertValidDiagnosticResult(result, 'Diagnosis persistence requires a valid diagnostic candidate');
  }
  const boundPacket = evidencePacket ? bindEvidencePacketVin(evidencePacket, await getJob(jobId, shopId)) : evidencePacket;
  return patchJob(jobId, {
    status: 'TESTING',
    ...(intake ? { intake } : {}),
    ...(diagnosisAttempt ? { diagnosisAttempt } : {}),
    diagnosis: { result, traceLog, revision: 1, recordedAt: nowIso(), ...(boundPacket ? { evidencePacket: boundPacket } : {}) }
  }, shopId, writeOptions);
}

async function recordDiagnosisFailure(jobId, error, shopId = '', options = {}) {
  const { diagnosisAttempt, ...writeOptions } = options || {};
  return patchJob(jobId, {
    status: 'DIAG_FAILED',
    ...(diagnosisAttempt ? { diagnosisAttempt } : {}),
    diagnosis: { error: String(error || 'Diagnosis failed'), recordedAt: nowIso() }
  }, shopId, writeOptions);
}

async function recordUnverifiedDiagnosis(jobId, shopId = '') {
  const job = await getJob(jobId, shopId);
  if (!job) return null;
  if (!job.diagnosis?.result) throw new Error('Diagnosis must exist before requesting an unverified diagnosis');
  if (!['TESTING', 'DIAGNOSING'].includes(job.status)) {
    throw new Error(`Unverified diagnosis is unavailable while job is ${job.status}`);
  }

  const unverifiedDiagnosis = buildUnverifiedDiagnosis(job, nowIso());
  job.unverifiedDiagnosis = {
    ...unverifiedDiagnosis,
    diagnosisRevision: Math.max(1, Number(job.diagnosis?.revision) || 1),
    stale: false
  };
  job.updatedAt = nowIso();
  await persist(job, shopId);
  return job;
}

// The single and batch endpoints share one identity, content and commit contract.
function normalizeRecordedTest(test = {}, { requireId = false } = {}) {
  const ids = [test.id, test.evidenceId, test.clientEvidenceId]
    .filter(value => value !== undefined && value !== null);
  if (ids.some(value => typeof value !== 'string' || !clean(value))) {
    throw new Error('Evidence id must be a non-empty string');
  }
  const id = clean(ids[0]);
  if (ids.some(value => clean(value) !== id)) throw new Error('Conflicting evidence ids');
  if (requireId && !id) throw new Error('Atomic evidence requires a stable evidence id for retry safety');
  if (id.length > 160) throw new Error('Evidence id is too long');

  const name = clean(test.name || test.test);
  const result = clean(test.result);
  if (!name) throw new Error('Recorded test requires a test name');
  if (!isMeaningfulTestResult(result)) {
    throw new Error('Recorded test requires an actual observation or measurement; placeholders do not count as evidence');
  }
  const requestedRole = clean(test.evidenceRole || test.evidenceStrength || test.role);
  const evidenceRole = normalizeEvidenceRole(requestedRole);
  if (!evidenceRole) {
    throw new Error('Recorded test evidence role must be NEUTRAL, SUPPORTS, REFUTES, or CONFIRMS');
  }
  const confirmedFault = evidenceRole === TEST_EVIDENCE_ROLES.CONFIRMS ? clean(test.confirmedFault) : '';
  if (evidenceRole === TEST_EVIDENCE_ROLES.CONFIRMS && !confirmedFault) {
    throw new Error('A CONFIRMS test must name the exact fault that the physical evidence confirms');
  }
  return {
    id, name, result, units: clean(test.units), notes: clean(test.notes),
    passed: typeof test.passed === 'boolean' ? test.passed : null,
    evidenceRole, confirmedFault
  };
}

function evidenceFingerprint(test = {}) {
  return JSON.stringify({
    name: clean(test.name),
    result: clean(test.result),
    units: clean(test.units),
    notes: clean(test.notes),
    passed: typeof test.passed === 'boolean' ? test.passed : null,
    evidenceRole: clean(test.evidenceRole).toUpperCase(),
    confirmedFault: clean(test.confirmedFault)
  });
}

function compareRecordedEvidence(job, evidence) {
  if (!['TESTING', 'DIAGNOSING'].includes(job.status)) {
    throw new Error(`Tests cannot be added while job is ${job.status}`);
  }
  const existingById = new Map();
  for (const item of job.tests || []) {
    const id = clean(item?.id);
    if (!id) continue;
    if (existingById.has(id)) {
      throw new Error('Job contains ambiguous duplicate evidence ids; audited correction is required before saving evidence');
    }
    existingById.set(id, item);
  }
  const reused = [], newItems = [];
  for (const item of evidence) {
    const existing = existingById.get(item.id);
    if (!existing) newItems.push(item);
    else {
      if (evidenceFingerprint(existing) !== evidenceFingerprint(item)) {
        throw new Error(`Evidence id ${item.id} already exists with different content`);
      }
      reused.push(existing);
    }
  }
  return { reused, newItems };
}

// Accept normalized, request-deduplicated items only. A CAS loser may return
// an already committed identical result, never overwrite or blindly retry.
async function persistRecordedEvidence(jobId, evidence, shopId = '') {
  assertPersistenceConfigured();
  let job = await getJob(jobId, shopId, { fresh: true });
  if (!job) return null;
  const { reused, newItems } = compareRecordedEvidence(job, evidence);
  if (!newItems.length) return { job, saved: [], reused };

  const diagnosisMs = Date.parse(job.diagnosis?.recordedAt || '') || 0;
  const latestTestMs = Math.max(0, ...(job.tests || []).map(item => Date.parse(item?.recordedAt || '') || 0));
  // Stride J2: evidence saved after a clearance is strictly newer than it, so
  // a retest in the same millisecond is never read as pre-clearance evidence.
  const latestClearanceMs = Math.max(0, ...(job.safetyClearances || []).map(item => Date.parse(item?.clearedAt || '') || 0));
  const baseMs = Math.max(Date.now(), diagnosisMs + 1, latestTestMs + 1, latestClearanceMs + 1);
  const entries = newItems.map((item, index) => ({
    ...item, recordedAt: new Date(baseMs + index).toISOString()
  }));
  const recordedAt = entries[entries.length - 1].recordedAt;
  job.tests = [...(job.tests || []), ...entries];
  // Evaluate only recorded result/notes and intake through the same safety
  // policy as reassessment. The new evidence and restriction share one CAS
  // commit: no window in which a critical test can authorize VERIFY.
  const { lockReassessmentSafety, buildReassessmentRevisionPatch, reassessmentReason } = require('./diagnostic.reassessment');
  const hold = lockReassessmentSafety(job, null);
  if (hold) {
    job = { ...job, ...buildReassessmentRevisionPatch(job, hold, reassessmentReason(job)) };
  } else if (job.diagnosis) {
    job.diagnosis = { ...job.diagnosis, stale: true, staleReason: 'NEW_TEST_EVIDENCE', staleAt: recordedAt };
  }
  if (job.unverifiedDiagnosis?.state === 'UNVERIFIED_DIAGNOSIS') {
    job.unverifiedDiagnosis = {
      ...job.unverifiedDiagnosis, stale: true,
      supersededBy: 'NEW_TEST_EVIDENCE', supersededAt: recordedAt
    };
  }
  job.status = 'TESTING';
  job.updatedAt = hold ? job.diagnosis.recordedAt : recordedAt;
  try {
    job = await persist(job, shopId, { requireDurable: true });
    return { job, saved: entries, reused };
  } catch (error) {
    if (error.code !== 'JOB_REVISION_CONFLICT') throw error;
    const committed = await getJob(jobId, shopId, { fresh: true });
    if (!committed) throw error;
    const replay = compareRecordedEvidence(committed, evidence);
    if (replay.newItems.length) throw error;
    return { job: committed, saved: [], reused: replay.reused };
  }
}

async function persistSingleEvidence(jobId, test = {}, shopId = '') {
  const item = normalizeRecordedTest(test);
  // Without a client id this is a new observation, not a retry identity.
  if (!item.id) item.id = crypto.randomUUID();
  return persistRecordedEvidence(jobId, [item], shopId);
}

async function addTest(jobId, test = {}, shopId = '') {
  const result = await persistSingleEvidence(jobId, test, shopId);
  return result ? result.saved[0] || result.reused[0] : null;
}

function positiveVerificationInput(verification) {
  if (verification?.confirmed !== true) throw new Error('A committed verification cannot be changed by a different request');
  const confirmedCause = typeof verification.confirmedCause === 'string' ? clean(verification.confirmedCause) : '';
  if (!confirmedCause) throw new Error('Verification requires an explicit confirmed cause/fault');
  const conclusion = clean(verification.conclusion || verification.notes);
  if (!conclusion) {
    throw new Error('Verification requires a mechanic conclusion explaining why the selected test evidence confirms the fault');
  }
  const evidenceTestIds = [...new Set(
    (Array.isArray(verification.evidenceTestIds) ? verification.evidenceTestIds : [])
      .map(clean)
      .filter(Boolean)
  )];
  if (!evidenceTestIds.length) throw new Error('Verification requires at least one explicitly selected confirmation-grade test');
  return { confirmed: true, conclusion, confirmedCause, evidenceTestIds, notes: clean(verification.notes) };
}

function verificationDiagnosisRevision(job) {
  return Math.max(1, Number(job.diagnosis?.revision) || 1);
}

function assertVerificationPrerequisites(job) {
  if (!job.diagnosis?.result) throw new Error('Diagnosis must exist before verification');
  assertValidDiagnosticResult(job.diagnosis.result, 'Verification requires a valid persisted diagnostic candidate');
  if (!Array.isArray(job.tests) || job.tests.length === 0) throw new Error('At least one recorded test is required before verification');
}

function assertVerificationEvidence(job, verification) {
  const { evidenceTestIds, confirmedCause } = verification;
  const testsById = new Map();
  const duplicateIds = new Set();
  for (const test of job.tests) {
    const id = clean(test.id);
    if (testsById.has(id)) duplicateIds.add(id);
    testsById.set(id, test);
  }
  if (evidenceTestIds.some(id => duplicateIds.has(id))) {
    throw new Error('Selected verification evidence contains an ambiguous duplicate test id');
  }
  const selectedTests = evidenceTestIds.map(id => testsById.get(id));
  if (selectedTests.some(test => !test)) throw new Error('Verification evidence must reference tests persisted on this job');
  if (selectedTests.some(test => !isMeaningfulTestResult(test.result))) {
    throw new Error('Selected verification evidence contains a placeholder or empty result');
  }
  if (selectedTests.some(test => !isVerificationEligibleTest(test))) {
    throw new Error('Selected verification evidence must be explicitly classified CONFIRMS and bind the physical result to a named fault');
  }
  if (selectedTests.some(test => !testConfirmsFault(test, confirmedCause))) {
    throw new Error('Confirmed Cause / Fault must exactly match the fault named by every selected CONFIRMS test');
  }
  return selectedTests;
}

// A replay is a match to the original normalized mechanic request, not simply
// another request for the same fault. Selection is a set; stored order and the
// original verification timestamp are preserved in the committed response.
function sameVerificationRequest(left, right) {
  return left.confirmedCause === right.confirmedCause &&
    left.conclusion === right.conclusion &&
    left.notes === right.notes &&
    JSON.stringify([...left.evidenceTestIds].sort()) === JSON.stringify([...right.evidenceTestIds].sort());
}

function validateCommittedVerification(job, supplied) {
  assertVerificationPrerequisites(job);
  const original = job.verification;
  const stored = positiveVerificationInput(original);
  if (!sameVerificationRequest(stored, supplied)) {
    throw new Error('Verification already committed with different evidence or conclusion');
  }
  const verifiedTime = typeof original.verifiedAt === 'string' ? Date.parse(original.verifiedAt) : NaN;
  if (!Number.isFinite(verifiedTime) || original.diagnosisRevision !== verificationDiagnosisRevision(job)) {
    throw new Error('Committed verification has invalid or stale diagnosis lineage');
  }
  const selected = assertVerificationEvidence(job, stored);
  if (job.verifiedCase == null && selected.some(test => test.recordedAt && (!Number.isFinite(Date.parse(test.recordedAt)) || Date.parse(test.recordedAt) > verifiedTime))) {
    throw new Error('Committed verification references evidence recorded after verification');
  }
  return buildVerifiedCase(job);
}

function assertCommittedCase(job, canonical) {
  const stored = verifiedEstimateInput(job.verifiedCase).verifiedCase;
  if (stored.fingerprint !== canonical.fingerprint) {
    throw new Error('Committed VERIFIED_CASE does not match its persisted verification and evidence');
  }
}

async function verifyJob(jobId, verification = {}, shopId = '') {
  // A read-only replay has no CAS write to catch a stale cache. Read the
  // authoritative row when a DB is configured; a read failure is not success.
  assertPersistenceConfigured();
  const job = await getJob(jobId, shopId, { fresh: true });
  if (!job) return null;
  if (job.status === 'VERIFIED') {
    const supplied = positiveVerificationInput(verification);
    const canonical = validateCommittedVerification(job, supplied);
    if (job.verifiedCase != null) {
      assertCommittedCase(job, canonical);
      return job;
    }
    // Old two-write Verify could leave VERIFIED without a case. Recover only
    // from the original stored verification, never replace it with new input.
    job.verifiedCase = canonical;
    job.updatedAt = nowIso();
  } else {
    if (job.status !== 'TESTING') throw new Error('Verification is unavailable while job is ' + job.status);
    assertVerificationPrerequisites(job);
    if (verification.confirmed !== true) {
      job.verification = {
        confirmed: false,
        conclusion: clean(verification.conclusion),
        confirmedCause: clean(verification.confirmedCause),
        evidenceTestIds: [],
        notes: clean(verification.notes),
        diagnosisRevision: verificationDiagnosisRevision(job),
        verifiedAt: nowIso()
      };
      job.status = 'TESTING';
      job.updatedAt = nowIso();
      return persist(job, shopId, { requireDurable: true });
    }
    const supplied = positiveVerificationInput(verification);
    const selected = assertVerificationEvidence(job, supplied);
    // Evidence timestamps are monotonic even when requests land in one tick.
    const verifiedAt = new Date(Math.max(Date.now(),
      ...selected.map(item => Date.parse(item.recordedAt || '') || 0))).toISOString();
    job.verification = {
      ...supplied,
      diagnosisRevision: verificationDiagnosisRevision(job),
      verifiedAt
    };
    if (job.unverifiedDiagnosis?.state === 'UNVERIFIED_DIAGNOSIS') {
      job.unverifiedDiagnosis = {
        ...job.unverifiedDiagnosis,
        supersededBy: 'VERIFIED_CASE',
        supersededAt: verifiedAt
      };
    }
    job.status = 'VERIFIED';
    job.updatedAt = verifiedAt;
    // Both pieces are built before the only revision-checked write. Even a
    // case-construction exception leaves the original TESTING row intact.
    job.verifiedCase = buildVerifiedCase(job);
  }

  try {
    return await persist(job, shopId, { requireDurable: true });
  } catch (err) {
    // A concurrent identical Verify may have won the CAS. Return the exact
    // committed result, but never adopt a new revision for another write.
    if (err?.code !== 'JOB_REVISION_CONFLICT') throw err;
    const winner = await getJob(jobId, shopId, { fresh: true });
    if (winner?.status !== 'VERIFIED' || winner.verifiedCase == null) throw err;
    const canonical = validateCommittedVerification(winner, positiveVerificationInput(verification));
    assertCommittedCase(winner, canonical);
    return winner;
  }
}

async function attachEstimate(jobId, estimate, shopId = '') {
  const job = await getJob(jobId, shopId);
  if (!job) return null;
  if (job.status !== 'VERIFIED') throw new Error('Estimate requires a VERIFIED diagnosis');
  job.estimate = buildVerifiedEstimateSnapshot(job, estimate);
  job.status = 'ESTIMATED';
  job.updatedAt = nowIso();
  await persist(job, shopId);
  return job.estimate;
}


function hydrateEstimateInput(job, incoming = {}) {
  return {
    ...incoming,
    jobId: job.jobId,
    customer: { ...job.customer, ...(incoming.customer || {}) },
    vehicle: { ...job.vehicle, ...(incoming.vehicle || {}) },
    vin: incoming.vin || job.vehicle.vin || '',
    mileage: odometer(incoming.mileage) ?? odometer(job.vehicle.mileage),
    customerStates: incoming.customerStates?.length ? incoming.customerStates : job.intake.customerStates,
    mechanicNotices: incoming.mechanicNotices?.length ? incoming.mechanicNotices : job.intake.mechanicNotices,
    obdCodes: incoming.obdCodes?.length ? incoming.obdCodes : job.intake.obdCodes,
    diagnosticTests: incoming.diagnosticTests?.length
      ? incoming.diagnosticTests
      : (job.tests || []).map(t => `${t.name}: ${t.result}${t.units ? ` ${t.units}` : ''}${t.notes ? ` — ${t.notes}` : ''}`),
    verifiedDiagnosis: job.verification
  };
}


function clonePlain(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

module.exports = {
  makeJobId,
  createJob,
  createEstimateOnlyJob,
  createInitialDiagnosisJob,
  resolveDiagnosisAttempt,
  recordDiagnosisAttempt,
  attemptLeaseExpired,
  diagnosisAttemptClock,
  initialDiagnosisJobId,
  publicDiagnosisAttempt,
  withPublicDiagnosisAttempt,
  creationRequestKeyFormat: value => typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[^A-Za-z0-9._:-]/.test(value),
  getJob,
  patchJob,
  createReturnVisit,
  createReturnVisitResult,
  findReturnVisits,
  recordDiagnosis,
  recordDiagnosisFailure,
  recordUnverifiedDiagnosis,
  addTest,
  persistSingleEvidence,
  normalizeRecordedTest,
  evidenceFingerprint,
  persistRecordedEvidence,
  verifyJob,
  attachEstimate,
  hydrateEstimateInput,
  invalidateJobCache,
  isMeaningfulTestResult,
  normalizeEvidenceRole,
  isVerificationEligibleTest,
  testConfirmsFault,
  TEST_EVIDENCE_ROLES,
  PATCH_STATUS_TRANSITIONS,
  assertPatchStatusTransition
};
