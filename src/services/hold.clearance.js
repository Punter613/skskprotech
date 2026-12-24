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
const { supabase } = require('../db');
const { getJob, patchJob, invalidateJobCache } = require('./job.lifecycle');
const { hasPersistedSafetyHold } = require('./diagnostic.reassessment');

const CODE_TABLE = 'shop_clearance_codes';
const CODE_MIN = 6;
const CODE_MAX = 64;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const EVIDENCE_MIN = 3;
const EVIDENCE_MAX = 2000;
const HOLDER_MAX = 80;
const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/;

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

function normalizeVin(value) {
  const vin = String(value || '').toUpperCase().replace(/[\s-]+/g, '');
  return VIN_PATTERN.test(vin) ? vin : '';
}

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

// Compare-and-set on updated_at so two writers cannot silently overwrite.
async function writeCodeRow(shop, next, previous) {
  const row = { ...next, shop_id: shop, updated_at: new Date(Math.max(Date.now(), Date.parse(previous?.updated_at || 0) + 1)).toISOString() };
  if (!supabase) {
    const current = memoryCodes()[shop] || null;
    if ((current?.updated_at || null) !== (previous?.updated_at || null)) throw fail('Clearance code changed during this request. Try again.', 'CLEARANCE_CODE_CONFLICT');
    memoryCodes()[shop] = { ...row };
    return row;
  }
  try {
    if (!previous) {
      const { error } = await supabase.from(CODE_TABLE).insert(row);
      if (error) {
        if (error.code === '23505') throw fail('Clearance code changed during this request. Try again.', 'CLEARANCE_CODE_CONFLICT');
        throw error;
      }
      return row;
    }
    const { data, error } = await supabase.from(CODE_TABLE).update(row)
      .eq('shop_id', shop).eq('updated_at', previous.updated_at).select('shop_id');
    if (error) throw error;
    if (!Array.isArray(data) || data.length !== 1) throw fail('Clearance code changed during this request. Try again.', 'CLEARANCE_CODE_CONFLICT');
    return row;
  } catch (err) {
    if (err?.code === 'CLEARANCE_CODE_CONFLICT') throw err;
    throw storageFail(err);
  }
}

function lockedUntil(row, now = Date.now()) {
  const until = Date.parse(row?.locked_until || '');
  return Number.isFinite(until) && until > now ? until : 0;
}

// Verifies the shop's code, counting failures. Returns the holder on success.
async function verifyClearanceCode(shopId, code) {
  const shop = shopOf(shopId);
  const row = await readCodeRow(shop);
  if (!row) throw fail('This shop has not set a clearance code. DO NOT DRIVE stands.', 'CLEARANCE_CODE_NOT_SET', 409);
  if (lockedUntil(row)) throw fail('Too many wrong clearance codes. Clearance is locked for now. DO NOT DRIVE stands.', 'CLEARANCE_LOCKED', 423);
  const entered = codeText(code);
  if (!entered || !codesEqual(entered, row)) {
    const attempts = (Number(row.failed_attempts) || 0) + 1;
    const lock = attempts >= MAX_FAILED_ATTEMPTS;
    await writeCodeRow(shop, {
      code_hash: row.code_hash, salt: row.salt, holder: row.holder,
      failed_attempts: lock ? 0 : attempts,
      locked_until: lock ? new Date(Date.now() + LOCKOUT_MS).toISOString() : null
    }, row);
    throw fail(lock ? 'Too many wrong clearance codes. Clearance is locked for now. DO NOT DRIVE stands.' : 'Clearance code was not accepted. DO NOT DRIVE stands.',
      lock ? 'CLEARANCE_LOCKED' : 'CLEARANCE_CODE_REJECTED', lock ? 423 : 403);
  }
  if (Number(row.failed_attempts) || row.locked_until) {
    await writeCodeRow(shop, { code_hash: row.code_hash, salt: row.salt, holder: row.holder, failed_attempts: 0, locked_until: null }, row);
  }
  return { holder: row.holder || '' };
}

// First code: any signed-in user of the shop. Changing it: the current code.
// There is deliberately no reset path here (owner ruling, Dec 23 2026).
async function setClearanceCode(shopId, { code, currentCode, holder } = {}) {
  const shop = shopOf(shopId);
  const next = codeText(code);
  if (!next) throw fail(`Clearance code must be ${CODE_MIN} to ${CODE_MAX} characters.`, 'CLEARANCE_CODE_INVALID', 400);
  const holderName = typeof holder === 'string' ? holder.trim() : '';
  if (!holderName || holderName.length > HOLDER_MAX) throw fail('Name who holds this clearance code (up to 80 characters).', 'CLEARANCE_HOLDER_REQUIRED', 400);
  const existing = await readCodeRow(shop);
  if (existing) await verifyClearanceCode(shop, currentCode);
  const latest = existing ? await readCodeRow(shop) : null;
  const salt = crypto.randomBytes(16).toString('hex');
  await writeCodeRow(shop, { code_hash: hashCode(next, salt), salt, holder: holderName, failed_attempts: 0, locked_until: null }, latest);
  return { set: true, changed: !!existing, holder: holderName };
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
      let query = supabase.from('service_jobs').select('job_id,payload')
        .ilike('vehicle_vin', target)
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
  const cleared = activeClearance(job);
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

async function clearSafetyHold(jobId, shopId, { code, evidence } = {}, principal = null) {
  const shop = shopOf(shopId);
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

  const { holder } = await verifyClearanceCode(shop, code);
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
      codeHolder: holder,
      principalType: principal?.type ? String(principal.type) : null,
      principalId: principal?.id ? String(principal.id) : null
    },
    clearedAt: new Date().toISOString()
  };
  try {
    // Append-only: the diagnosis, its hold and earlier records are untouched.
    const saved = await patchJob(jobId, { safetyClearances: [...(job.safetyClearances || []), record] }, shop,
      { expectedRevision: Number(job.revision) || 0, requireDurable: true });
    if (!saved) throw fail('Job not found', 'JOB_NOT_FOUND', 404);
  } catch (err) {
    invalidateJobCache(jobId, shop);
    if (err?.code === 'JOB_REVISION_CONFLICT' || err?.statusCode === 404) throw err;
    throw storageFail(err);
  }
  return record;
}

module.exports = {
  normalizeVin,
  setClearanceCode,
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
