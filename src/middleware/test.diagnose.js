'use strict';
const { parseMileage } = require('../core/mileage');

// A test key is NOT a shop identity. This gate accepts only a small, synthetic
// diagnostic intake and never grants the key access to jobs or commercial APIs.
const crypto = require('node:crypto');
const { configuredKeys, extractCredential } = require('./api.access');
const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/i;
const DTC_PATTERN = /^[PCBU][0-3][0-9A-F]{3}$/i;
const INPUT_KEYS = new Set(['vin', 'vehicle', 'symptoms', 'customerStates', 'mechanicNotices', 'obdCodes', 'mileage', 'rawObservations']);
const VEHICLE_KEYS = new Set(['year', 'make', 'model', 'trim', 'engine', 'componentData']);
// S2: mechanic-entered TAG measurements a guest may send. Only the
// measurements the mechanic form collects (and their canonical names); any
// other component, field, or value type is rejected, not silently dropped.
const GUEST_MEASUREMENT_FIELDS = Object.freeze({
  brakes: new Set(['padThickness', 'padThicknessMm', 'rotorRunout', 'rotorRunoutMm', 'brakeFluid', 'brakeFluidAgeMonths']),
  tires: new Set(['treadDepth', 'treadDepth32nds']),
  steering: new Set(['play', 'playInches']),
  electrical: new Set(['batteryVoltage', 'batteryVoltageV', 'alternatorOutput', 'alternatorOutputV']),
  exhaust: new Set(['carbonMonoxide', 'carbonMonoxidePpm'])
});
// PR-A: mechanic-observed yes/no findings behind CRITICAL TAG rules. Only a
// real boolean is accepted; strings such as "true" are rejected.
const GUEST_OBSERVATION_FIELDS = Object.freeze({
  steering: new Set(['leak']),
  transmission: new Set(['slipDetected']),
  exhaust: new Set(['leakBeforeCatalytic'])
});
const MAX_MEASUREMENT = 1000;

function guestFieldValid(component, field, value) {
  if (Object.hasOwn(GUEST_MEASUREMENT_FIELDS, component) && GUEST_MEASUREMENT_FIELDS[component].has(field)) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_MEASUREMENT;
  }
  if (Object.hasOwn(GUEST_OBSERVATION_FIELDS, component) && GUEST_OBSERVATION_FIELDS[component].has(field)) {
    return typeof value === 'boolean';
  }
  return false;
}

// Returns a validated copy, null when nothing was entered, or undefined when invalid.
function guestComponentData(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  for (const [component, fields] of Object.entries(value)) {
    if (!Object.hasOwn(GUEST_MEASUREMENT_FIELDS, component) && !Object.hasOwn(GUEST_OBSERVATION_FIELDS, component)) return undefined;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return undefined;
    for (const [field, measurement] of Object.entries(fields)) {
      if (!guestFieldValid(component, field, measurement)) return undefined;
      (out[component] || (out[component] = {}))[field] = measurement;
    }
  }
  return Object.keys(out).length ? out : null;
}

function sameKey(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireGuestDiagnosisKey(req, res, next) {
  if (process.env.SKSK_GUEST_DIAGNOSE_ENABLED !== 'true') {
    return res.status(503).json({ success: false, error: 'Guest diagnoses are not enabled' });
  }
  const keys = String(process.env.SKSK_GUEST_DIAGNOSE_KEYS || '').split(',').map(key => key.trim()).filter(Boolean);
  if (!keys.length) return res.status(503).json({ success: false, error: 'Guest access is not configured' });
  if (keys.some(key => configuredKeys().some(shopKey => sameKey(key, shopKey)))) {
    return res.status(503).json({ success: false, error: 'Guest key conflicts with shop access' });
  }
  const credential = extractCredential(req);
  const index = credential ? keys.findIndex(key => sameKey(credential, key)) : -1;
  if (index < 0) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="SKSK ProTech guest diagnosis"');
    return res.status(401).json({ success: false, error: 'Guest testing key required' });
  }
  req.auth = { type: 'guest_diagnose', id: `guest_key_${index + 1}` };
  return next();
}

function reject(res, message) {
  return res.status(400).json({ success: false, error: message });
}

function stringList(value, maxItems, maxChars) {
  return Array.isArray(value) && value.length <= maxItems &&
    value.every(item => typeof item === 'string' && item.trim().length > 0 && item.length <= maxChars);
}

function validateTestDiagnosis(req, res, next) {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(res, 'A JSON object is required');
  if (Object.keys(body).some(key => !INPUT_KEYS.has(key))) return reject(res, 'Unsupported tester intake field');

  const vin = String(body.vin || '').trim().toUpperCase();
  if (body.vin !== undefined && (!VIN_PATTERN.test(vin) || typeof body.vin !== 'string')) {
    return reject(res, 'VIN must be 17 valid characters');
  }

  let vehicle = {};
  if (body.vehicle !== undefined) {
    if (!body.vehicle || typeof body.vehicle !== 'object' || Array.isArray(body.vehicle) ||
        Object.keys(body.vehicle).some(key => !VEHICLE_KEYS.has(key))) {
      return reject(res, 'Invalid vehicle fields');
    }
    for (const field of ['make', 'model', 'trim', 'engine']) {
      if (body.vehicle[field] !== undefined) {
        if (typeof body.vehicle[field] !== 'string' || body.vehicle[field].length > 60) return reject(res, 'Invalid vehicle fields');
        vehicle[field] = body.vehicle[field].trim();
      }
    }
    if (body.vehicle.year !== undefined) {
      const year = Number(body.vehicle.year);
      if (!Number.isInteger(year) || year < 1886 || year > new Date().getUTCFullYear() + 2) return reject(res, 'Invalid vehicle year');
      vehicle.year = year;
    }
    if (body.vehicle.componentData !== undefined) {
      const componentData = guestComponentData(body.vehicle.componentData);
      if (componentData === undefined) return reject(res, 'Invalid component measurements');
      if (componentData) vehicle.componentData = componentData;
    }
  }
  if (!vin && !(vehicle.year && vehicle.make && vehicle.model)) {
    return reject(res, 'Provide a VIN or vehicle year, make, and model');
  }

  const observationFields = ['symptoms', 'customerStates', 'mechanicNotices'];
  let rawSafetyObservations = null;
  let observations = body;
  if (body.rawObservations !== undefined) {
    const raw = body.rawObservations;
    // One source of truth for a raw intake. Do not allow a second, conflicting
    // set of symptom arrays. Bounds match the two tester textareas; reject,
    // rather than silently truncate, the input to deterministic safety triage.
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).some(key => !['symptoms', 'mechanicNotices'].includes(key)) ||
        Object.values(raw).some(value => typeof value !== 'string' || value.length > 960) ||
        observationFields.some(field => Object.hasOwn(body, field))) {
      return reject(res, 'Invalid raw observations');
    }
    rawSafetyObservations = [raw.symptoms || '', raw.mechanicNotices || ''].filter(value => value.trim());
    // Only the model intake is bounded to four 240-character lines per field.
    // Commas remain part of the original sentence.
    const modelLines = value => String(value || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 4).map(line => line.slice(0, 240));
    observations = { symptoms: modelLines(raw.symptoms), mechanicNotices: modelLines(raw.mechanicNotices) };
  } else {
    for (const field of observationFields) {
      if (body[field] !== undefined && !stringList(body[field], 4, 240)) return reject(res, `Invalid ${field}`);
    }
  }
  if (body.obdCodes !== undefined &&
      (!stringList(body.obdCodes, 5, 5) || !body.obdCodes.every(code => DTC_PATTERN.test(code)))) {
    return reject(res, 'Invalid OBD codes');
  }
  if (![...(observations.symptoms || []), ...(observations.customerStates || []), ...(observations.mechanicNotices || []), ...(body.obdCodes || [])].length) {
    return reject(res, 'Enter a symptom or an OBD code');
  }
  // B22: blank or missing mileage is unknown and is omitted, never 0. Commas
  // and tenths are accepted (tenths rounded down, Brian's ruling Dec 23 2026);
  // booleans, exponents, hex and other strings are rejected rather than coerced.
  const parsedMileage = parseMileage(body.mileage);
  if (!parsedMileage.valid) return reject(res, 'Invalid mileage');
  const mileage = parsedMileage.miles;

  req.body = {
    vin,
    vehicle,
    ...(mileage === undefined ? {} : { mileage }),
    symptoms: (observations.symptoms || []).map(s => s.trim()),
    customerStates: (observations.customerStates || []).map(s => s.trim()),
    mechanicNotices: (observations.mechanicNotices || []).map(s => s.trim()),
    obdCodes: (body.obdCodes || []).map(s => s.trim().toUpperCase())
  };
  // Internal, validated safety context; never forwarded in the model request body.
  req.guestSafetyObservations = rawSafetyObservations;
  req.skskTesterMode = true;
  next();
}

// Deliberately process-local, conservative quotas. A public/large-scale beta
// needs a durable distributed quota and abuse protection before opening access.
// B11: an invalid quota setting (non-numeric, Infinity, zero or negative) must
// never disable the limit. Number('abc') is NaN, Math.max(1, NaN) is NaN and
// `count >= NaN` is always false, so the old parse silently removed the cap.
const warnedQuotaSettings = new Set();
function quotaNumber(raw, fallback, name) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 1) return Math.floor(value);
  if (!warnedQuotaSettings.has(name)) {
    warnedQuotaSettings.add(name);
    console.warn(`[tester-quota] Ignoring invalid ${name}; using safe default ${fallback}.`);
  }
  return fallback;
}

function createTestDiagnosisQuota(options = {}) {
  const dailyMax = quotaNumber(options.dailyMax ?? process.env.SKSK_TEST_DIAGNOSE_DAILY_MAX, 50, 'SKSK_TEST_DIAGNOSE_DAILY_MAX');
  const perIpMax = quotaNumber(options.perIpMax ?? process.env.SKSK_TEST_DIAGNOSE_PER_IP_MAX, 8, 'SKSK_TEST_DIAGNOSE_PER_IP_MAX');
  const maxInFlight = quotaNumber(options.maxInFlight ?? process.env.SKSK_TEST_DIAGNOSE_MAX_IN_FLIGHT, 3, 'SKSK_TEST_DIAGNOSE_MAX_IN_FLIGHT');
  // One running diagnosis per client address: a retry after a client timeout
  // or a double submit waits for the first provider call instead of starting
  // a second one. Configurable for testers behind one shared address.
  const maxInFlightPerIp = quotaNumber(options.maxInFlightPerIp ?? process.env.SKSK_TEST_DIAGNOSE_MAX_IN_FLIGHT_PER_IP, 1, 'SKSK_TEST_DIAGNOSE_MAX_IN_FLIGHT_PER_IP');
  const perIpInFlight = new Map();
  // Upper bound for a slot whose handler never ends, so a stuck request cannot
  // pin the guest lane forever. Normal release happens when the handler ends.
  // A NaN hold would fire setTimeout immediately and free every slot at once.
  const maxHoldMs = Math.max(1000, quotaNumber(options.maxHoldMs ?? process.env.SKSK_TEST_DIAGNOSE_MAX_HOLD_MS, 15 * 60 * 1000, 'SKSK_TEST_DIAGNOSE_MAX_HOLD_MS'));
  let day = '';
  let total = 0;
  let inFlight = 0;
  const perIp = new Map();

  return function testDiagnosisQuota(req, res, next) {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    if (today !== day) { day = today; total = 0; perIp.clear(); }
    const ip = String(req.ip || 'unknown');
    const ipCount = perIp.get(ip) || 0;
    if (total >= dailyMax || ipCount >= perIpMax) {
      const seconds = Math.max(1, Math.ceil((Date.parse(`${today}T00:00:00Z`) + 86_400_000 - Date.now()) / 1000));
      res.setHeader('Retry-After', String(seconds));
      return res.status(429).json({ success: false, error: 'Tester daily quota reached; try again tomorrow' });
    }
    if (inFlight >= maxInFlight) {
      res.setHeader('Retry-After', '10');
      return res.status(429).json({ success: false, error: 'Tester slots are busy; try again shortly' });
    }
    if ((perIpInFlight.get(ip) || 0) >= maxInFlightPerIp) {
      res.setHeader('Retry-After', '30');
      return res.status(429).json({ success: false, code: 'TESTER_DIAGNOSIS_IN_PROGRESS',
        error: 'Your previous diagnosis is still running; wait for it to finish before retrying' });
    }

    total += 1;
    perIp.set(ip, ipCount + 1);
    inFlight += 1;
    perIpInFlight.set(ip, (perIpInFlight.get(ip) || 0) + 1);
    let released = false;
    let holdTimer = null;
    function release() {
      if (released) return;
      released = true;
      inFlight -= 1;
      const remaining = (perIpInFlight.get(ip) || 1) - 1;
      if (remaining > 0) perIpInFlight.set(ip, remaining); else perIpInFlight.delete(ip);
      if (holdTimer) clearTimeout(holdTimer);
    }
    // B1: a client disconnect does not stop the provider call already under
    // way, so it must not free the slot. Freeing it on 'close' let an abandoned
    // request plus a retry run two provider calls past the in-flight cap. The
    // slot is released when the diagnosis handler actually ends its response
    // (res.end is still called after a disconnect), or by the hold bound.
    const end = res.end;
    res.end = function endAndRelease(...args) { release(); return end.apply(this, args); };
    res.once('finish', release);
    holdTimer = setTimeout(release, maxHoldMs);
    holdTimer.unref?.();
    return next();
  };
}

module.exports = { requireGuestDiagnosisKey, validateTestDiagnosis, createTestDiagnosisQuota };
