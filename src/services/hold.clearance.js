'use strict';

// Audited mechanic clearance for DO NOT DRIVE safety holds (Brian's rulings,
// Dec 23 2026). A hold is cleared only by an append-only record carrying
// corrective evidence and the shop's own clearance code. Holds bind to the
// VIN inside the caller's shop: any job on a VIN with an uncleared hold reads
// DO NOT DRIVE, and the release steps (final invoice, repair completed,
// outcome confirmed) are refused until that hold is cleared. Diagnose,
// estimate, authorization and repair stay open: that is how a hazard is fixed.
// Every missing, malformed or unverifiable element leaves the hold in force.

const crypto = require('crypto');
const { supabase, assertPersistenceConfigured } = require('../db');
const { getJob, invalidateJobCache } = require('./job.lifecycle');
const { hasPersistedSafetyHold } = require('./diagnostic.reassessment');
const { normalizeVehicleIdentifier } = require('./vehicle.identifier');
const { canonicalVin } = require('./vin.canonical');

const CODE_TABLE = 'shop_clearance_codes';
const CODE_MIN = 6;
const CODE_MAX = 64;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const EVIDENCE_MIN = 3;
const EVIDENCE_MAX = 2000;
const HOLDER_MAX = 80;

function fail(message, code, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

function storageFail(cause) {
  // Unknown is never clearance: a storage problem refuses, it never passes.
  return Object.assign(new Error('Safety hold records are unavailable. DO NOT DRIVE stands.'), {
    code: 'SAFETY_HOLD_LOOKUP_FAILED', statusCode: 503, cause
  });
}

function shopOf(shopId) {
  const shop = String(shopId || '').trim();
  if (!shop || shop !== shopId) throw fail('An authenticated shop is required to clear a safety hold.', 'SHOP_REQUIRED', 403);
  return shop;
}

// ---------- authority and audit (Stride I1, Brian's rulings 3-6, Dec 26 2026) ----------
// Clearance authority belongs to a person. A shared shop key has no person
// behind it, so it can neither manage the code nor clear a hold (D2). A shop
// owner is a signed-in user whose server-set app_metadata.shop_role is
// "owner" (D1). Every code event and clearance is audited append-only, with
// the actor and time and never the code, hash or salt. An audit that cannot
// be written refuses the action: DO NOT DRIVE stands.

const ATTESTATION = 'I personally performed or verified the corrective work recorded here, and the hazard is corrected.';

function requireShopUser(principal, shop) {
  const userId = principal?.type === 'supabase_user' && typeof principal.userId === 'string' ? principal.userId.trim() : '';
  if (!userId || String(principal.shopId || '').trim() !== shop) {
    throw fail('A signed-in user of this shop is required. A shared shop key cannot clear holds or manage the clearance code. DO NOT DRIVE stands.', 'CLEARANCE_USER_REQUIRED', 403);
  }
  return userId;
}

function requireShopOwner(principal, shop) {
  const userId = requireShopUser(principal, shop);
  if (principal.shopRole !== 'owner') {
    throw fail('Only the shop owner can set, change or reset the clearance code.', 'CLEARANCE_OWNER_REQUIRED', 403);
  }
  return userId;
}

function attestationText(value) {
  if (typeof value !== 'string') return '';
  const typed = value.replace(/\s+/g, ' ').trim();
  return typed.toLowerCase() === ATTESTATION.toLowerCase() ? value : '';
}

function memoryEvents() {
  global.__clearanceCodeEvents = global.__clearanceCodeEvents || [];
  return global.__clearanceCodeEvents;
}

function codeEvent(shop, eventType, actorUserId, jobId = null, eventId = crypto.randomUUID()) {
  return { event_id: eventId, shop_id: shop, event_type: eventType,
    actor_user_id: actorUserId, job_id: jobId, occurred_at: new Date().toISOString() };
}

function codeConflict() {
  return fail('Clearance code changed during this request. Try again.', 'CLEARANCE_CODE_CONFLICT');
}

function rpcError(err) {
  if (err?.code === 'PT409' && err.message === 'CLEARANCE_CODE_CONFLICT') return codeConflict();
  if (err?.code === 'PT409' && err.message === 'JOB_REVISION_CONFLICT') {
    return fail('Job was changed by another request; reload the job and try again.', 'JOB_REVISION_CONFLICT');
  }
  if (err?.code === 'PT404' && err.message === 'JOB_NOT_FOUND') return fail('Job not found', 'JOB_NOT_FOUND', 404);
  if (err?.code === 'PT409' && err.message === 'SAFETY_HOLD_ALREADY_CLEARED') {
    return fail('This safety hold already has a recorded clearance.', 'SAFETY_HOLD_ALREADY_CLEARED');
  }
  return storageFail(err);
}

// No REST write fallback: an unavailable/missing RPC leaves authority unchanged.
async function clearanceRpc(name, args) {
  try {
    const { data, error } = await supabase.rpc(name, args);
    if (error) throw error;
    if (data !== true) throw new Error('Unconfirmed clearance transaction');
  } catch (err) {
    throw rpcError(err);
  }
}

// Credential-free development only. Validate the same snapshots and publish
// synchronously; the durable path above always uses a database transaction.
function publishMemory(event, writes) {
  const undo = [];
  let events;
  try {
    assertPersistenceConfigured();
    events = memoryEvents();
    const length = events.length;
    events.push({ ...event });
    undo.push(() => { events.length = length; });
    for (const [store, key, next] of writes) {
      const before = Object.getOwnPropertyDescriptor(store, key);
      store[key] = next;
      undo.push(() => { if (before) Object.defineProperty(store, key, before); else delete store[key]; });
    }
  } catch (err) {
    for (const revert of undo.reverse()) revert();
    throw storageFail(err);
  }
}

// S-01: one canonical VIN form (src/services/vin.canonical.js); exported name kept.
const normalizeVin = canonicalVin;

// ---------- clearance code (hashed at rest, never returned or logged) ----------

function codeText(value) {
  if (typeof value !== 'string') return '';
  const code = value.trim();
  return code.length >= CODE_MIN && code.length <= CODE_MAX ? code : '';
}

function hashCode(code, salt) {
  return crypto.scryptSync(code, Buffer.from(salt, 'hex'), 64).toString('hex');
}

function codesEqual(code, row) {
  const actual = Buffer.from(hashCode(code, row.salt), 'hex');
  const expected = Buffer.from(String(row.code_hash || ''), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}

function memoryCodes() {
  global.__shopClearanceCodes = global.__shopClearanceCodes || {};
  return global.__shopClearanceCodes;
}

async function readCodeRow(shop) {
  if (!supabase) {
    const row = memoryCodes()[shop];
    return row ? { ...row } : null;
  }
  try {
    const { data, error } = await supabase.from(CODE_TABLE)
      .select('shop_id,code_hash,salt,holder,failed_attempts,locked_until,updated_at')
      .eq('shop_id', shop).maybeSingle();
    if (error) throw error;
    return data || null;
  } catch (err) {
    throw storageFail(err);
  }
}

// A verified code version must be the version mutated, without re-reading
// and accidentally authorizing a concurrent reset/change.
async function commitCodeEvent(shop, next, previous, type, actorUserId) {
  const event = codeEvent(shop, type, actorUserId);
  if (!supabase) {
    const codes = memoryCodes();
    const current = codes[shop] || null;
    if ((current?.updated_at || null) !== (previous?.updated_at || null)) throw codeConflict();
    const row = { ...next, shop_id: shop, updated_at: new Date(Math.max(Date.now(), Date.parse(previous?.updated_at || 0) + 1)).toISOString() };
    publishMemory(event, [[codes, shop, row]]);
    return;
  }
  await clearanceRpc('commit_clearance_code_event_v1', {
    p_shop_id: shop, p_expected_updated_at: previous?.updated_at || null,
    p_next: next, p_event_id: event.event_id, p_event_type: type, p_actor_user_id: actorUserId
  });
}

function lockedUntil(row, now = Date.now()) {
  const until = Date.parse(row?.locked_until || '');
  return Number.isFinite(until) && until > now ? until : 0;
}

// Verify the exact snapshot. A wrong attempt and its audit commit together;
// valid-code counter reset (if needed) belongs to the subsequent transaction.
async function verifyClearanceCode(shopId, code, { actorUserId = null, snapshot } = {}) {
  const shop = shopOf(shopId);
  const row = snapshot || await readCodeRow(shop);
  if (!row) throw fail('This shop has not set a clearance code. DO NOT DRIVE stands.', 'CLEARANCE_CODE_NOT_SET', 409);
  if (lockedUntil(row)) throw fail('Too many wrong clearance codes. Clearance is locked for now. DO NOT DRIVE stands.', 'CLEARANCE_LOCKED', 423);
  const entered = codeText(code);
  if (!entered || !codesEqual(entered, row)) {
    const attempts = (Number(row.failed_attempts) || 0) + 1;
    const lock = attempts >= MAX_FAILED_ATTEMPTS;
    await commitCodeEvent(shop, {
      code_hash: row.code_hash, salt: row.salt, holder: row.holder,
      failed_attempts: lock ? 0 : attempts,
      locked_until: lock ? new Date(Date.now() + LOCKOUT_MS).toISOString() : null
    }, row, lock ? 'LOCKOUT' : 'FAILED_ATTEMPT', actorUserId);
    throw fail(lock ? 'Too many wrong clearance codes. Clearance is locked for now. DO NOT DRIVE stands.' : 'Clearance code was not accepted. DO NOT DRIVE stands.',
      lock ? 'CLEARANCE_LOCKED' : 'CLEARANCE_CODE_REJECTED', lock ? 423 : 403);
  }
  return { holder: row.holder || '', version: row.updated_at };
}

// First code, change and reset: the shop owner only (rulings 3 and 6).
// Changing needs the current code; reset does not, clears any lockout, and is
// audited like every other code event.
function newCodeFields(code, holder) {
  const next = codeText(code);
  if (!next) throw fail(`Clearance code must be ${CODE_MIN} to ${CODE_MAX} characters.`, 'CLEARANCE_CODE_INVALID', 400);
  const holderName = typeof holder === 'string' ? holder.trim() : '';
  if (!holderName || holderName.length > HOLDER_MAX) throw fail('Name who holds this clearance code (up to 80 characters).', 'CLEARANCE_HOLDER_REQUIRED', 400);
  const salt = crypto.randomBytes(16).toString('hex');
  return { row: { code_hash: hashCode(next, salt), salt, holder: holderName, failed_attempts: 0, locked_until: null }, holderName };
}

async function setClearanceCode(shopId, { code, currentCode, holder } = {}, principal = null) {
  const shop = shopOf(shopId);
  const actorUserId = requireShopOwner(principal, shop);
  const { row, holderName } = newCodeFields(code, holder);
  const existing = await readCodeRow(shop);
  if (existing) await verifyClearanceCode(shop, currentCode, { actorUserId, snapshot: existing });
  await commitCodeEvent(shop, row, existing, existing ? 'CHANGE' : 'SET', actorUserId);
  return { set: true, changed: !!existing, holder: holderName };
}

async function resetClearanceCode(shopId, { code, holder } = {}, principal = null) {
  const shop = shopOf(shopId);
  const actorUserId = requireShopOwner(principal, shop);
  const { row, holderName } = newCodeFields(code, holder);
  const existing = await readCodeRow(shop);
  if (!existing) throw fail('This shop has not set a clearance code yet. Set one instead of resetting.', 'CLEARANCE_CODE_NOT_SET', 409);
  await commitCodeEvent(shop, row, existing, 'RESET', actorUserId);
  return { reset: true, holder: holderName };
}

async function clearanceCodeStatus(shopId) {
  const row = await readCodeRow(shopOf(shopId));
  return { codeSet: !!row, holder: row?.holder || null, locked: !!(row && lockedUntil(row)) };
}

// ---------- hold state ----------

function holdIdentity(job) {
  const diagnosis = job?.diagnosis || {};
  return { diagnosisRevision: Number(diagnosis.revision) || 0, recordedAt: String(diagnosis.recordedAt || '') };
}

// A clearance applies only to the exact hold it names. A later hold (a new
// diagnosis revision) is uncleared until it is cleared on its own record.
function activeClearance(job) {
  if (!hasPersistedSafetyHold(job?.diagnosis?.result)) return null;
  const current = holdIdentity(job);
  const records = Array.isArray(job?.safetyClearances) ? job.safetyClearances : [];
  const last = records[records.length - 1];
  return last && last.hold?.diagnosisRevision === current.diagnosisRevision && last.hold?.recordedAt === current.recordedAt ? last : null;
}

function hasUnclearedHold(job) {
  return hasPersistedSafetyHold(job?.diagnosis?.result) && !activeClearance(job);
}

function memoryJobs() {
  return Object.values(global.__jobs || {});
}

// Uncleared holds recorded on any of this shop's jobs for the VIN. Shop-scoped:
// another shop's jobs are never read. Throws (fail closed) when storage fails.
async function findVinHolds(vin, shopId, { excludeJobId } = {}) {
  const shop = String(shopId || '').trim();
  const target = normalizeVin(vin);
  if (!target || !shop) return [];
  const found = new Map();
  const consider = job => {
    if (!job || String(job.shopId || '').trim() !== shop || job.jobId === excludeJobId) return;
    if (normalizeVin(job.vehicle?.vin) !== target) return;
    if (hasUnclearedHold(job)) found.set(job.jobId, job);
    else found.delete(job.jobId);
  };
  if (!supabase) {
    try {
      memoryJobs().forEach(consider);
    } catch (err) {
      throw storageFail(err);
    }
    return [...found.values()];
  }
  try {
    const pageSize = 100;
    let after = null;
    for (;;) {
      // S-01: generated column (migration 018) holds the canonical VIN for
      // every row, legacy rows included. A missing column errors here and
      // fails closed via storageFail (DO NOT DRIVE / 503), never open.
      let query = supabase.from('service_jobs').select('job_id,payload')
        .eq('vehicle_vin_canon', target)
        .eq('payload->>shopId', shop);
      if (after !== null) query = query.gt('job_id', after);
      const { data, error } = await query.order('job_id', { ascending: true }).limit(pageSize);
      if (error) throw error;
      if (!data?.length) break;
      for (const row of data) consider(row?.payload);
      const next = data[data.length - 1].job_id;
      if (!next || next === after) throw new Error('VIN hold pagination did not advance');
      after = next;
      if (data.length < pageSize) break;
    }
  } catch (err) {
    throw storageFail(err);
  }
  return [...found.values()];
}

// ---------- no-VIN hold binding (Brian's ruling, Dec 26 2026, Stride H1) ----------
// A held job is bound to its vehicle within the shop by, in order:
//   1. VIN (findVinHolds above), when the held job has one;
//   2. the shop vehicle identifier (plate or unit number), as a secondary
//      match whenever the two jobs do not carry two different VINs;
//   3. backstop: a held job with neither a VIN nor an identifier binds to
//      every job in the shop with the same year, make and model (and engine
//      when both name one). Over-blocking beats under-blocking; adding a VIN
//      or identifier to the held job narrows it.
// Shop-scoped, fail closed. Holds on unbindable jobs (no VIN, no identifier,
// no year/make/model) stay on that job only.

function identityText(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

function ymm(vehicle) {
  const year = identityText(vehicle?.year);
  const make = identityText(vehicle?.make);
  const model = identityText(vehicle?.model);
  return year && make && model ? { year, make, model, engine: identityText(vehicle?.engine) } : null;
}

function differentVins(a, b) {
  const va = normalizeVin(a?.vehicle?.vin);
  const vb = normalizeVin(b?.vehicle?.vin);
  return !!(va && vb && va !== vb);
}

// How a held job binds to `job`, or null when it does not.
function identityBinding(held, job) {
  if (!held || !job || held.jobId === job.jobId || differentVins(held, job)) return null;
  const heldId = normalizeVehicleIdentifier(held.vehicle?.identifier);
  const jobId = normalizeVehicleIdentifier(job.vehicle?.identifier);
  if (heldId && jobId && heldId === jobId) return 'SAME_VEHICLE_IDENTIFIER';
  if (normalizeVin(held.vehicle?.vin) || heldId) return null;
  const h = ymm(held.vehicle);
  const j = ymm(job.vehicle);
  if (!h || !j || h.year !== j.year || h.make !== j.make || h.model !== j.model) return null;
  if (h.engine && j.engine && h.engine !== j.engine) return null;
  return 'NO_VIN_HOLD_MATCH';
}

async function scanShopJobs(shop, narrow, consider) {
  if (!supabase) {
    try {
      memoryJobs().forEach(consider);
    } catch (err) {
      throw storageFail(err);
    }
    return;
  }
  try {
    const pageSize = 100;
    let after = null;
    for (;;) {
      let query = narrow(supabase.from('service_jobs').select('job_id,payload').eq('payload->>shopId', shop));
      if (after !== null) query = query.gt('job_id', after);
      const { data, error } = await query.order('job_id', { ascending: true }).limit(pageSize);
      if (error) throw error;
      if (!data?.length) break;
      for (const row of data) consider(row?.payload);
      const next = data[data.length - 1].job_id;
      if (!next || next === after) throw new Error('Vehicle hold pagination did not advance');
      after = next;
      if (data.length < pageSize) break;
    }
  } catch (err) {
    throw storageFail(err);
  }
}

// Uncleared holds on other jobs in this shop bound to this job's vehicle by
// identifier or by the no-VIN backstop. Throws (fail closed) on storage failure.
async function findIdentityHolds(job, shopId) {
  const shop = String(shopId || '').trim();
  if (!job || !shop) return [];
  const found = new Map();
  const consider = candidate => {
    if (!candidate || String(candidate.shopId || '').trim() !== shop) return;
    const binding = identityBinding(candidate, job);
    if (binding && hasUnclearedHold(candidate)) found.set(candidate.jobId, { job: candidate, binding });
    else found.delete(candidate?.jobId);
  };
  const identifier = normalizeVehicleIdentifier(job.vehicle?.identifier);
  if (identifier) {
    await scanShopJobs(shop, q => q.eq('payload->vehicle->>identifier', identifier), consider);
  }
  const target = ymm(job.vehicle);
  const year = Number(job.vehicle?.year);
  if (target) {
    await scanShopJobs(shop, q => (Number.isInteger(year) && year > 0 ? q.eq('vehicle_year', year) : q), consider);
  }
  return [...found.values()];
}

// DO NOT DRIVE for this job, from its own hold or another uncleared hold on
// the same VIN in this shop. A failed lookup reads as held.
async function safetyHoldStatus(job, shopId) {
  if (hasUnclearedHold(job)) return { safetyDisposition: 'DO_NOT_DRIVE', holdSource: 'THIS_JOB', heldJobIds: [job.jobId] };
  let others;
  try {
    others = await findVinHolds(job?.vehicle?.vin, shopId, { excludeJobId: job?.jobId });
  } catch {
    return { safetyDisposition: 'DO_NOT_DRIVE', holdSource: 'LOOKUP_FAILED', heldJobIds: [] };
  }
  if (others.length) return { safetyDisposition: 'DO_NOT_DRIVE', holdSource: 'SAME_VIN', heldJobIds: others.map(j => j.jobId) };
  let bound;
  try {
    bound = await findIdentityHolds(job, shopId);
  } catch {
    return { safetyDisposition: 'DO_NOT_DRIVE', holdSource: 'LOOKUP_FAILED', heldJobIds: [] };
  }
  if (bound.length) {
    const holdSource = bound.some(b => b.binding === 'SAME_VEHICLE_IDENTIFIER') ? 'SAME_VEHICLE_IDENTIFIER' : 'NO_VIN_HOLD_MATCH';
    return { safetyDisposition: 'DO_NOT_DRIVE', holdSource, heldJobIds: bound.map(b => b.job.jobId) };
  }
  // Stride H1: a clearance carries forward when later evidence raised no new hold.
  const records = Array.isArray(job?.safetyClearances) ? job.safetyClearances : [];
  const cleared = activeClearance(job) || (!hasPersistedSafetyHold(job?.diagnosis?.result) && records[records.length - 1]) || null;
  return cleared
    ? { safetyDisposition: 'CLEARED', holdSource: 'THIS_JOB', clearanceId: cleared.clearanceId, heldJobIds: [] }
    : { safetyDisposition: 'NO_RECORDED_HOLD', holdSource: null, heldJobIds: [] };
}

// Release steps (final invoice, repair completed, outcome confirmed).
async function assertReleaseAllowed(job, shopId) {
  // A release without a VIN could never be matched against a held vehicle,
  // so it is refused (owner ruling, Dec 23 2026). Repair work stays open.
  if (!normalizeVin(job?.vehicle?.vin)) {
    throw fail('A valid 17-character VIN is required on this job before the vehicle can be released (final invoice, repair completed or outcome).', 'VIN_REQUIRED_FOR_RELEASE');
  }
  if (hasUnclearedHold(job)) {
    throw Object.assign(fail('DO NOT DRIVE: this job has an uncleared safety hold. Record an audited clearance before releasing the vehicle.', 'SAFETY_HOLD_ACTIVE'), { safetyDisposition: 'DO_NOT_DRIVE' });
  }
  const others = await findVinHolds(job?.vehicle?.vin, shopId, { excludeJobId: job?.jobId });
  if (others.length) {
    throw Object.assign(fail('DO NOT DRIVE: another job on this VIN has an uncleared safety hold. Clear that hold with an audited clearance before releasing the vehicle.', 'SAFETY_HOLD_ACTIVE_VIN'), {
      safetyDisposition: 'DO_NOT_DRIVE', heldJobIds: others.map(j => j.jobId)
    });
  }
  const bound = await findIdentityHolds(job, shopId);
  if (bound.length) {
    throw Object.assign(fail('DO NOT DRIVE: another job on this vehicle (matched by plate/unit number, or by year, make and model where the held job has no VIN) has an uncleared safety hold. Clear that hold with an audited clearance, or add the VIN or plate/unit number to the held job, before releasing the vehicle.', 'SAFETY_HOLD_ACTIVE_VEHICLE'), {
      safetyDisposition: 'DO_NOT_DRIVE', heldJobIds: bound.map(b => b.job.jobId)
    });
  }
}

// ---------- audited clearance ----------

function evidenceText(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length >= EVIDENCE_MIN && text.length <= EVIDENCE_MAX ? text : '';
}

function validEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  const keys = Object.keys(evidence);
  if (keys.some(key => !['correctiveAction', 'verifiedResult'].includes(key))) return null;
  const correctiveAction = evidenceText(evidence.correctiveAction);
  const verifiedResult = evidenceText(evidence.verifiedResult);
  return correctiveAction && verifiedResult ? { correctiveAction, verifiedResult } : null;
}

async function clearSafetyHold(jobId, shopId, { code, evidence, attestation } = {}, principal = null) {
  const shop = shopOf(shopId);
  const actorUserId = requireShopUser(principal, shop);
  const attested = attestationText(attestation);
  if (!attested) {
    throw fail(`Type the attestation exactly: "${ATTESTATION}" DO NOT DRIVE stands.`, 'CLEARANCE_ATTESTATION_REQUIRED', 400);
  }
  const recordedEvidence = validEvidence(evidence);
  if (!recordedEvidence) {
    throw fail('Clearance needs the corrective work done and the measured or observed result. DO NOT DRIVE stands.', 'CLEARANCE_EVIDENCE_REQUIRED', 400);
  }
  let job;
  try {
    job = await getJob(jobId, shop, { fresh: true, strict: true });
  } catch (err) {
    throw storageFail(err);
  }
  if (!job) throw fail('Job not found', 'JOB_NOT_FOUND', 404);
  if (!hasPersistedSafetyHold(job.diagnosis?.result)) throw fail('This job has no recorded safety hold to clear.', 'NO_SAFETY_HOLD');
  if (activeClearance(job)) throw fail('This safety hold already has a recorded clearance.', 'SAFETY_HOLD_ALREADY_CLEARED');
  const vin = normalizeVin(job.vehicle?.vin);
  if (!vin) throw fail('A valid 17-character VIN is required on this job before its safety hold can be cleared. DO NOT DRIVE stands.', 'VIN_REQUIRED');

  const { holder, version } = await verifyClearanceCode(shop, code, { actorUserId });
  const result = job.diagnosis.result;
  const record = {
    clearanceId: crypto.randomUUID(),
    hold: {
      ...holdIdentity(job),
      driveDisposition: result.driveDisposition || null,
      safetyTriage: result.safetyTriage || null,
      safetyAuthority: result.safetyAuthority || null,
      safetyWarning: typeof result.safetyWarning === 'string' ? result.safetyWarning : ''
    },
    vin,
    evidence: recordedEvidence,
    clearedBy: {
      userId: actorUserId,
      codeHolder: holder,
      principalType: String(principal.type),
      principalId: principal?.id ? String(principal.id) : null
    },
    attestation: { statement: ATTESTATION, typed: attested },
    clearedAt: new Date().toISOString()
  };
  const event = codeEvent(shop, 'HOLD_CLEARED', actorUserId, jobId, record.clearanceId);
  try {
    const expectedRevision = Number(job.revision) || 0;
    if (!supabase) {
      const codes = memoryCodes();
      const currentCode = codes[shop];
      if (!currentCode || currentCode.updated_at !== version || lockedUntil(currentCode)) throw codeConflict();
      const jobs = global.__jobs || {};
      const key = shop + '::' + jobId;
      const current = jobs[key];
      if (!current || current.shopId !== shop) throw fail('Job not found', 'JOB_NOT_FOUND', 404);
      if ((Number(current.revision) || 0) !== expectedRevision || !hasUnclearedHold(current)
          || normalizeVin(current.vehicle?.vin) !== vin
          || holdIdentity(current).diagnosisRevision !== record.hold.diagnosisRevision
          || holdIdentity(current).recordedAt !== record.hold.recordedAt) {
        throw fail('Job was changed by another request; reload the job and try again.', 'JOB_REVISION_CONFLICT');
      }
      const next = { ...current, safetyClearances: [...(current.safetyClearances || []), record],
        revision: expectedRevision + 1, updatedAt: record.clearedAt };
      const writes = [[jobs, key, next]];
      if (Number(currentCode.failed_attempts) || currentCode.locked_until) {
        writes.push([codes, shop, { ...currentCode, failed_attempts: 0, locked_until: null,
          updated_at: new Date(Math.max(Date.now(), Date.parse(version) + 1)).toISOString() }]);
      }
      publishMemory(event, writes);
    } else {
      await clearanceRpc('commit_safety_hold_clearance_v1', {
        p_shop_id: shop, p_job_id: jobId, p_expected_revision: expectedRevision,
        p_expected_code_updated_at: version, p_record: record
      });
      invalidateJobCache(jobId, shop);
    }
  } catch (err) {
    // In memory, the job map is the source of truth, not a disposable cache.
    if (supabase) invalidateJobCache(jobId, shop);
    if (['JOB_REVISION_CONFLICT', 'CLEARANCE_CODE_CONFLICT', 'SAFETY_HOLD_ALREADY_CLEARED', 'SAFETY_HOLD_LOOKUP_FAILED'].includes(err?.code) || err?.statusCode === 404) throw err;
    throw storageFail(err);
  }
  return record;
}

module.exports = {
  findIdentityHolds,
  identityBinding,
  normalizeVin,
  setClearanceCode,
  resetClearanceCode,
  ATTESTATION,
  verifyClearanceCode,
  clearanceCodeStatus,
  activeClearance,
  hasUnclearedHold,
  findVinHolds,
  safetyHoldStatus,
  assertReleaseAllowed,
  clearSafetyHold,
  MAX_FAILED_ATTEMPTS
};
