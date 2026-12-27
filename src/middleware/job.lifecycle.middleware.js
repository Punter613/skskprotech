const { parseVehicleIdentifier } = require('../services/vehicle.identifier');
const { canonicalVin } = require('../services/vin.canonical');
const { parseMileage } = require('../core/mileage');
const {
  createJob,
  createInitialDiagnosisJob,
  resolveDiagnosisAttempt,
  recordDiagnosisAttempt,
  attemptLeaseExpired,
  diagnosisAttemptClock,
  getJob,
  patchJob,
  recordDiagnosis,
  recordDiagnosisFailure,
  attachEstimate,
  hydrateEstimateInput
} = require('../services/job.lifecycle');
const { buildDiagnosticEvidencePacket } = require('../core/evidence/diagnostic.evidence.packet');
const {
  resolveRequestDtcEvidence,
  trustedDtcCodes,
  publicDtcEvidence
} = require('../core/evidence/dtc.provenance');
const {
  buildVehicleConfigurationBoundary,
  applyComponentApplicabilityGuard
} = require('../core/evidence/component.applicability');
const { resolveVehicleProfile } = require('../services/vehicle.warmup');

function wrapJson(res, handler) {
  const originalJson = res.json.bind(res);
  res.json = async payload => {
    try {
      const next = await handler(payload);
      return originalJson(next === undefined ? payload : next);
    } catch (err) {
      // Required persistence must complete before the client sees success.
      // The former availability-over-durability fallback returned the original
      // AI payload even when the job write failed, concealing lost work.
      const persistenceFailure = err?.code === 'PERSISTENCE_WRITE_FAILED';
      const configurationFailure = err?.code === 'PERSISTENCE_UNAVAILABLE';
      const clientStatus = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 500
        ? err.statusCode : null;
      const status = persistenceFailure || configurationFailure ? 503 : clientStatus || 500;
      const code = persistenceFailure ? 'PERSISTENCE_WRITE_FAILED'
        : configurationFailure ? err.code
          : clientStatus && typeof err.code === 'string' && err.code ? err.code : 'JOB_LIFECYCLE_FAILED';
      console.error('[JobLifecycle] response bridge failed closed:', code, err?.message);
      if (res.headersSent) return res.end();
      res.status(status);
      return originalJson({ success: false, error: persistenceFailure
        ? 'Persistent job storage is unavailable'
         : configurationFailure ? 'Job storage configuration is unavailable'
          : clientStatus ? err.message : 'Job lifecycle processing failed', code });
    }
  };
}

function forwardLifecycleError(err, res, next) {
  if (['PERSISTENCE_WRITE_FAILED', 'PERSISTENCE_READ_FAILED', 'PERSISTENCE_UNAVAILABLE'].includes(err?.code)) {
    if (res.headersSent) return res.end();
    return res.status(503).json({
      success: false,
      error: err.code === 'PERSISTENCE_UNAVAILABLE'
        ? 'Job storage configuration is unavailable'
        : 'Persistent job storage is unavailable',
      code: err.code
    });
  }
  if (['INVALID_DIAGNOSIS_CREATION_KEY', 'DIAGNOSIS_CREATION_KEY_REUSED', 'DIAGNOSIS_ATTEMPT_FENCED'].includes(err?.code)) {
    return res.status(err.statusCode).json({ success: false, error: err.message, code: err.code });
  }
  return next(err);
}

function committedHold(job) {
  return job?.diagnosis?.result?.driveDisposition === 'DO_NOT_DRIVE' || job?.diagnosis?.result?.safetyTriage === 'DETERMINISTIC';
}

const HOLD_WARNING = 'DO NOT DRIVE. No clearance is recorded. Arrange towing and professional stationary inspection.';

function creationRecovery(job) {
  const held = committedHold(job);
  return {
    success: false,
    code: 'DIAGNOSIS_CREATION_ALREADY_EXISTS',
    error: 'This creation request already has a lifecycle. Use Resume Job to review its current state; no new diagnosis was generated.',
    jobId: job.jobId,
    status: job.status,
    safetyDisposition: held ? 'DO_NOT_DRIVE' : 'NO_RECORDED_HOLD',
    ...(held ? { safetyWarning: HOLD_WARNING } : {})
  };
}

// Stride R1 (#216): a same-key, same-intake retry of a keyed initial diagnosis
// gets the truth about the original attempt and never runs the engine again.
//   PROCESSING (lease live)  -> 202 status only, no partial evidence
//   UNRESOLVED (lease ended) -> 409, outcome unknown, never re-executed
//   COMPLETED / FAILED       -> the committed response, replayed exactly
// Keyed jobs written before this change carry no attempt record and keep the
// existing 409 DIAGNOSIS_CREATION_ALREADY_EXISTS recovery.
function attemptView(attempt) {
  return {
    state: attempt.state,
    claimedAt: attempt.claimedAt,
    leaseExpiresAt: attempt.leaseExpiresAt,
    ...(attempt.unresolvedAt ? { unresolvedAt: attempt.unresolvedAt } : {})
  };
}

function holdFields(job) {
  return committedHold(job)
    ? { safetyDisposition: 'DO_NOT_DRIVE', safetyWarning: job.diagnosis?.result?.safetyWarning || HOLD_WARNING }
    : { safetyDisposition: 'NO_RECORDED_HOLD' };
}

function storedBodyCarriesHold(text) {
  try {
    const body = JSON.parse(text);
    return body?.safetyDisposition === 'DO_NOT_DRIVE' || body?.result?.driveDisposition === 'DO_NOT_DRIVE';
  } catch (_) {
    return false;
  }
}

function sendAttemptReplay(res, state, job) {
  const attempt = job.diagnosisAttempt || {};
  res.set('Idempotency-Status', state);
  if (state === 'PROCESSING') {
    const remainingMs = Math.max(0, Date.parse(attempt.leaseExpiresAt) - diagnosisAttemptClock.now());
    res.set('Retry-After', String(Math.min(30, Math.max(1, Math.ceil(remainingMs / 1000)))));
    return res.status(202).json({
      success: false,
      code: 'DIAGNOSIS_PROCESSING',
      error: 'The original diagnosis request is still running. No new diagnosis was started. Check the job status instead of resubmitting.',
      jobId: job.jobId,
      status: job.status,
      attempt: attemptView(attempt),
      ...holdFields(job)
    });
  }
  if (state === 'UNRESOLVED') {
    return res.status(409).json({
      success: false,
      code: 'DIAGNOSIS_ATTEMPT_UNRESOLVED',
      error: 'The original diagnosis attempt did not record an outcome before its claim expired. It was not run again. Review the job with Resume Job; a new diagnosis needs a new, deliberate request.',
      jobId: job.jobId,
      status: job.status,
      attempt: attemptView(attempt),
      ...holdFields(job)
    });
  }
  const stored = attempt.response;
  const usable = stored && Number.isInteger(stored.status) && stored.status >= 200 && stored.status < 600 &&
    typeof stored.body === 'string';
  // A committed deterministic hold always survives replay: a stored body that
  // does not carry it (or no stored body) is never replayed over the hold.
  if (!usable || (committedHold(job) && !storedBodyCarriesHold(stored.body))) {
    res.status(409);
    return res.json({ ...creationRecovery(job), attempt: attemptView(attempt) });
  }
  res.set('Idempotent-Replayed', 'true');
  return res.status(stored.status).type('application/json').send(stored.body);
}

function settledAttempt(attempt, state, status, body) {
  return {
    ...(attempt || {}),
    state,
    settledAt: new Date(diagnosisAttemptClock.now()).toISOString(),
    response: { status, body: JSON.stringify(body) }
  };
}

function diagnosisMechanicObservations(body = {}) {
  return [
    ...(Array.isArray(body.mechanicNotices) ? body.mechanicNotices : []),
    ...(Array.isArray(body.notes) ? body.notes : [])
  ];
}

async function applyDiagnosisConfigurationBoundary(req, payload) {
  if (!payload?.success || !payload?.result) return payload;
  // The locked route has already constructed the closed safety packet with
  // server-authored configuration metadata. Do not run candidate guards or
  // append request-derived prose to that packet.
  if (req.diagnosticSafetyHold === true &&
      payload.result.diagnosticStatus === 'SAFETY_TRIAGE_ONLY' &&
      payload.result.driveDisposition === 'DO_NOT_DRIVE' &&
      payload.result.diagnosisGenerated === false) return payload;
  const body = req.body || {};
  // Use the actual route's completed VIN/intake snapshot instead of resolving
  // again (which could promote a manual field after a partial VIN decode).
  let boundary = req.diagnosticVehicleConfiguration;
  if (!boundary) {
    // Compatibility path for legacy callers that did not execute Diagnose.
    const suppliedVehicle = body.vehicle || {};
    const vin = body.vin || suppliedVehicle.vin || '';
    let resolvedVehicle = suppliedVehicle;
    let vinDecoded = false;
    try {
      resolvedVehicle = await resolveVehicleProfile(vin, suppliedVehicle);
      vinDecoded = /^[A-HJ-NPR-Z0-9]{17}$/i.test(String(vin || '').trim());
    } catch (err) {
      console.warn('[JobLifecycle] vehicle configuration resolution failed closed:', err.message);
    }
    boundary = buildVehicleConfigurationBoundary({ vin, suppliedVehicle, resolvedVehicle, vinDecoded });
  }
  const guarded = applyComponentApplicabilityGuard(payload.result, boundary, {
    mechanicObservations: diagnosisMechanicObservations(body)
  });

  const traceLog = payload.traceLog && typeof payload.traceLog === 'object'
    ? { ...payload.traceLog, logs: Array.isArray(payload.traceLog.logs) ? [...payload.traceLog.logs] : [] }
    : payload.traceLog;
  if (guarded.changed && traceLog?.logs) {
    traceLog.logs.push(`[COMPONENT_APPLICABILITY] Bounded ${guarded.guardedKeys.length} configuration-sensitive component candidate(s); exact fitment must be proven or labeled if equipped.`);
  }

  return { ...payload, result: guarded.output, traceLog };
}

function packetFromDiagnosisRequest(req, payload) {
  const body = req.body || {};
  const evidence = payload?.result?.evidence || {};
  const vehicle = body.vehicle || {};
  const dtcEvidence = resolveRequestDtcEvidence(body);
  const packet = buildDiagnosticEvidencePacket({
    vin: body.vin || vehicle.vin || '',
    mileage: body.mileage ?? vehicle.mileage,
    vehicle,
    customerObservations: [
      ...(Array.isArray(body.symptoms) ? body.symptoms : []),
      ...(Array.isArray(body.customerStates) ? body.customerStates : [])
    ],
    mechanicObservations: diagnosisMechanicObservations(body),
    dtcEvidence,
    symptomTelemetry: { hasMismatchedSignals: req.diagnosticSymptomConflict },
    deterministicProfile: req.diagnosticVehicleProfile ?? null,
    localSafetyTriggered: req.deterministicSafetyEvidence?.triggered === true,
    safetyNotes: req.deterministicSafetyEvidence?.triggered === true ? req.deterministicSafetyEvidence.notes : '',
    matchedPatterns: req.diagnosticPatternEvidence?.matchedPatterns || [],
    knownPatternHypotheses: req.diagnosticPatternEvidence?.knownPatternHypotheses || [],
    priorConfirmedCases: evidence.priorConfirmedCases || [],
    oemReferences: evidence.oem || [],
    tsbReferences: evidence.tsbs || [],
    sources: evidence.sources || [],
    evidenceAvailable: evidence.available === true,
    warmupStatus: evidence.warmup || null,
    sourceHealth: evidence.sourceHealth || null
  });
  return {
    ...packet,
    vehicleConfiguration: payload?.result?.vehicleConfiguration || null
  };
}

function validateDiagnoseInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Diagnosis request body must be a JSON object';
  }

  const arrayFields = ['symptoms', 'customerStates', 'mechanicNotices', 'notes', 'keywords', 'dtcEvidence', 'codes', 'obdCodes'];
  for (const field of arrayFields) {
    if (body[field] !== undefined && !Array.isArray(body[field])) {
      return `${field} must be an array`;
    }
  }
  if (body.vehicle !== undefined && (!body.vehicle || typeof body.vehicle !== 'object' || Array.isArray(body.vehicle))) {
    return 'vehicle must be an object';
  }
  if (body.vin !== undefined && typeof body.vin !== 'string') {
    return 'vin must be a string';
  }

  const vehicle = body.vehicle || {};
  for (const field of ['vin', 'make', 'model', 'engine']) {
    if (vehicle[field] !== undefined && typeof vehicle[field] !== 'string') {
      return `vehicle.${field} must be a string`;
    }
  }
  // Stride H1: shop vehicle identifier (plate or unit number), validated, never echoed.
  if (vehicle.identifier !== undefined && !parseVehicleIdentifier(vehicle.identifier).valid) {
    return 'vehicle.identifier must be 2 to 15 letters or digits (plate or unit number)';
  }
  // PR-B: one request names one vehicle. Two different VINs are refused rather
  // than letting the job and its evidence packet bind to different vehicles.
  const comparableVin = value => canonicalVin(value) || String(value || '').toUpperCase().replace(/[\s-]+/g, '');
  if (comparableVin(body.vin) && comparableVin(vehicle.vin) && comparableVin(body.vin) !== comparableVin(vehicle.vin)) {
    return 'vin and vehicle.vin name different vehicles';
  }
  // B22: commas and tenths are accepted; anything else is an error, never a guess.
  if (!parseMileage(body.mileage).valid || !parseMileage(vehicle.mileage).valid) {
    return 'Invalid mileage';
  }
  if (vehicle.year !== undefined && typeof vehicle.year !== 'string' && typeof vehicle.year !== 'number') {
    return 'vehicle.year must be a string or number';
  }

  const nonBlank = value => String(value ?? '').trim().length > 0;
  const hasListValue = field => Array.isArray(body[field]) && body[field].some(item => {
    if (item && typeof item === 'object') return Object.values(item).some(nonBlank);
    return nonBlank(item);
  });
  const hasVehicleInput = ['vin', 'year', 'make', 'model', 'engine'].some(key => nonBlank(vehicle[key]))
    || (vehicle.componentData && typeof vehicle.componentData === 'object' && Object.keys(vehicle.componentData).length > 0);
  const hasDiagnosticInput = nonBlank(body.vin)
    || hasVehicleInput
    || ['symptoms', 'customerStates', 'mechanicNotices', 'notes', 'dtcEvidence', 'codes', 'obdCodes'].some(hasListValue);

  return hasDiagnosticInput ? null : 'Provide a VIN, vehicle information, symptom/observation, or DTC evidence';
}

async function diagnosisLifecycle(req, res, next) {
  if (req.method !== 'POST' || req.path !== '/') return next();

  const validationError = validateDiagnoseInput(req.body);
  if (validationError) {
    return res.status(400).json({ success: false, error: validationError, code: 'INVALID_DIAGNOSIS_INPUT' });
  }

  // B22: every downstream reader (pipeline, evidence packet, job record) sees
  // one whole-mile value, or no mileage at all when it is unknown.
  const miles = parseMileage(req.body.mileage ?? req.body.vehicle?.mileage).miles;
  req.body = { ...req.body };
  if (miles === undefined) delete req.body.mileage; else req.body.mileage = miles;
  if (req.body.vehicle && req.body.vehicle.mileage !== undefined) {
    req.body.vehicle = { ...req.body.vehicle };
    if (miles === undefined) delete req.body.vehicle.mileage; else req.body.vehicle.mileage = miles;
  }

  try {
    const dtcEvidence = resolveRequestDtcEvidence(req.body || {});
    const { jobId: _untrustedJobId, shopId: _untrustedShopId, ...diagnosisInput } = req.body || {};
    const keyed = await createInitialDiagnosisJob(diagnosisInput, req.shopId);
    if (keyed && !keyed.created) {
      const resolved = await resolveDiagnosisAttempt(keyed.job, req.shopId);
      if (resolved.state === 'LEGACY') return res.status(409).json(creationRecovery(resolved.job));
      return sendAttemptReplay(res, resolved.state, resolved.job);
    }
    let job = keyed?.job;
    if (!job) {
      job = await createJob(diagnosisInput, req.shopId);
      // Preserve legacy unkeyed behavior. The keyed path includes sanitized
      // provenance and its creation binding in the first insert instead.
      job = await patchJob(job.jobId, {
        intake: {
          ...(job.intake || {}),
          dtcEvidence: publicDtcEvidence(dtcEvidence),
          obdCodes: trustedDtcCodes(dtcEvidence)
        }
      }, req.shopId, { expectedRevision: Number(job?.revision) || 0 });
    }
    const fence = keyed?.fence;
    const claim = keyed ? job.diagnosisAttempt : null;
    const options = { expectedRevision: job.revision, ...(keyed ? { requireDurable: true, expectedFence: fence } : {}) };

    req.jobLifecycle = job;
    const { requestId: _requestId, idempotencyKey: _idempotencyKey, ...routeInput } = diagnosisInput;
    req.body = { ...routeInput, jobId: job.jobId };

    wrapJson(res, async originalPayload => {
      const payload = await applyDiagnosisConfigurationBoundary(req, originalPayload);
      // Stride R1: a worker whose claim lease ended records nothing; the
      // attempt is (or will be) reported UNRESOLVED, never a late success.
      if (keyed && attemptLeaseExpired(claim)) {
        try {
          await resolveDiagnosisAttempt(await getJob(job.jobId, req.shopId, { fresh: true }) || job, req.shopId);
        } catch (err) {
          console.error('[JobLifecycle] expired diagnosis claim could not be marked UNRESOLVED:', err?.code || err?.message);
        }
        res.status(409);
        return {
          success: false,
          code: 'DIAGNOSIS_ATTEMPT_UNRESOLVED',
          error: 'The diagnosis ran past its claim and its outcome was not recorded. It will not be run again automatically. Review the job with Resume Job.',
          jobId: job.jobId,
          status: job.status,
          ...holdFields(job)
        };
      }
      // A deterministic reported hold already committed with a keyed intake
      // cannot be replaced by a failing or contradictory downstream response.
      if (keyed && job.diagnosis?.result?.driveDisposition === 'DO_NOT_DRIVE' &&
          !(payload?.success && payload.result?.driveDisposition === 'DO_NOT_DRIVE' &&
            payload.result?.diagnosticStatus === 'SAFETY_TRIAGE_ONLY' && payload.result?.diagnosisGenerated === false &&
            payload.result?.safetyTriage === 'DETERMINISTIC' && payload.result?.primaryCause === '' &&
            ['DETERMINISTIC_REPORTED_HOLD', 'DETERMINISTIC_PROVISIONAL_HOLD'].includes(payload.result?.safetyAuthority))) {
        res.status(409);
        const recovery = creationRecovery(job);
        // The hold answer is the committed outcome of this attempt; record it
        // (fenced) so a same-key retry replays it. A failed record still
        // returns the hold: the restriction is already durable.
        try {
          await recordDiagnosisAttempt(job.jobId, settledAttempt(claim, 'COMPLETED', 409, recovery), req.shopId,
            { expectedRevision: job.revision, expectedFence: fence });
        } catch (err) {
          console.error('[JobLifecycle] held diagnosis attempt record failed:', err?.code || err?.message);
        }
        return recovery;
      }
      if (payload?.success && payload?.result) {
        // B7: build the evidence packet first, then persist the result, the
        // packet and the sanitized intake in ONE revision-guarded write. An
        // interruption leaves either the whole completion or none of it, never
        // a result without its packet. The revision guard still refuses to
        // overwrite evidence (including a newly committed hold) that arrived
        // while the provider request was in flight; the intake is derived from
        // the snapshot at that guarded revision.
        const evidencePacket = packetFromDiagnosisRequest(req, payload);
        const body = { ...payload, jobId: job.jobId, invoiceNumber: job.jobId };
        // Stride R1: the exact response is committed in the same fenced write
        // as the result, so a same-key retry replays it byte for byte.
        await recordDiagnosis(job.jobId, payload.result, payload.traceLog || null, req.shopId, {
          ...options,
          evidencePacket,
          intake: {
            ...(job.intake || {}),
            dtcEvidence: publicDtcEvidence(dtcEvidence),
            obdCodes: trustedDtcCodes(dtcEvidence)
          },
          ...(keyed ? { diagnosisAttempt: settledAttempt(claim, 'COMPLETED', res.statusCode, body) } : {})
        });
        return body;
      }
      const body = { ...payload, jobId: job.jobId, invoiceNumber: job.jobId };
      await recordDiagnosisFailure(job.jobId, payload?.details || payload?.error || 'Diagnosis failed', req.shopId, {
        ...options,
        ...(keyed ? { diagnosisAttempt: settledAttempt(claim, 'FAILED', res.statusCode, body) } : {})
      });
      return body;
    });
    next();
  } catch (err) {
    return forwardLifecycleError(err, res, next);
  }
}

async function estimateLifecycle(req, res, next) {
  if (req.method !== 'POST' || req.path !== '/') return next();
  const jobId = req.body?.jobId;
  if (!jobId) return next();

  try {
    // S9: a failed storage read is a 503 (forwardLifecycleError), not 404.
    const job = await getJob(jobId, req.shopId, { strict: true });
    if (!job) return res.status(404).json({ success: false, error: 'Job not found', jobId });
    if (job.status !== 'VERIFIED') {
      return res.status(409).json({
        success: false,
        error: 'Diagnosis must be verified before estimate generation',
        jobId,
        status: job.status
      });
    }

    req.body = hydrateEstimateInput(job, req.body || {});
    wrapJson(res, async payload => {
      if (payload?.success && payload?.estimate) {
        const estimate = await attachEstimate(jobId, payload.estimate, req.shopId);
        return { ...payload, jobId, estimate };
      }
      return { ...payload, jobId };
    });
    next();
  } catch (err) {
    return forwardLifecycleError(err, res, next);
  }
}


module.exports = {
  validateDiagnoseInput,
  diagnosisLifecycle,
  estimateLifecycle,
  packetFromDiagnosisRequest,
  applyDiagnosisConfigurationBoundary
};