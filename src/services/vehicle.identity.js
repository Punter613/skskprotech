'use strict';

// Reconciles the vehicle a user typed with the vehicle its VIN decodes to.
// - VIN format and check digit are validated locally first; a bad check digit is a
//   flag, never a rejection.
// - The decode reuses the existing NHTSA vPIC decoder (src/services/vin.js, which
//   has its own in-memory cache and in-flight de-duplication). Only the VIN is sent.
// - The decode is bounded by a short timeout and fails open: any decode failure means
//   no mismatch flag and the diagnosis continues on the entered vehicle.
// - The VIN itself is never logged or stored here.

const VIN_FORMAT = /^[A-HJ-NPR-Z0-9]{17}$/;
const TRANSLITERATION = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9
};
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const DEFAULT_DECODE_TIMEOUT_MS = 4000;
const DISPLACEMENT_TOLERANCE_L = 0.1;

// Common American cubic-inch names whose marketed litre size differs from a straight
// conversion (302 cu in is 4.95 L but is sold and searched as a 5.0).
const CUBIC_INCH_LITRES = {
  140: 2.3, 151: 2.5, 173: 2.8, 181: 3.0, 200: 3.3, 225: 3.7, 231: 3.8, 232: 3.8,
  250: 4.1, 258: 4.2, 262: 4.3, 283: 4.6, 292: 4.8, 300: 4.9, 302: 5.0, 305: 5.0,
  318: 5.2, 327: 5.4, 340: 5.6, 350: 5.7, 351: 5.8, 360: 5.9, 383: 6.3, 400: 6.6,
  427: 7.0, 429: 7.0, 440: 7.2, 454: 7.4, 460: 7.5, 502: 8.2
};

const MAKE_ALIASES = {
  chevy: 'chevrolet', vw: 'volkswagen', mercedes: 'mercedes benz', benz: 'mercedes benz',
  mb: 'mercedes benz', landrover: 'land rover', alfa: 'alfa romeo'
};

function clean(value, max = 120) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalizeVinInput(vin) {
  return clean(vin, 32).toUpperCase();
}

function validVinFormat(vin) {
  return VIN_FORMAT.test(normalizeVinInput(vin));
}

function vinCheckDigit(vin) {
  const value = normalizeVinInput(vin);
  if (!VIN_FORMAT.test(value)) return null;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const char = value[i];
    const number = /\d/.test(char) ? Number(char) : TRANSLITERATION[char];
    sum += number * WEIGHTS[i];
  }
  const remainder = sum % 11;
  return remainder === 10 ? 'X' : String(remainder);
}

function validVinCheckDigit(vin) {
  const value = normalizeVinInput(vin);
  const expected = vinCheckDigit(value);
  return expected !== null && value[8] === expected;
}

function roundLitres(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 20) return null;
  return Math.round(number * 10) / 10;
}

// Parses an engine description into { litres, cylinders }. Either may be null.
// "5.0l", "5.0 L", "5.0", "302", "V8 5.0", "5.0L V8", "3.8L V6", "2.0T", "I4 2.4L"
function parseEngine(value) {
  const text = clean(value, 160).toLowerCase();
  if (!text) return { litres: null, cylinders: null, layout: null };

  let litres = null;
  const litreMatch = text.match(/(?:^|[^\d.])(\d{1,2}(?:\.\d{1,3})?)\s*-?\s*(?:l\b|ltr\b|liter|litre)/)
    || text.match(/(?:^|[^\d.])(\d{1,2}\.\d{1,3})(?![\d.])/);
  if (litreMatch) litres = roundLitres(litreMatch[1]);

  if (litres === null) {
    const cubic = text.match(/(?:^|[^\d.])(\d{3})(?:\s*(?:ci\b|cid\b|cu\.?\s*in))?(?![\d.])/);
    if (cubic) {
      const ci = Number(cubic[1]);
      if (ci >= 60 && ci <= 600) litres = CUBIC_INCH_LITRES[ci] ?? roundLitres(ci * 0.016387064);
    }
  }

  let cylinders = null;
  let layout = null;
  const patterns = [
    [/(?:^|[^a-z0-9])([vwh])-?(\d{1,2})\b/, m => m[1].toUpperCase()],
    [/(?:^|[\s,/(])([il])-?([3-8])\b/, () => 'I'],
    [/\b(inline|straight|flat)\s*-?\s*(\d{1,2})\b/, m => (m[1] === 'flat' ? 'H' : 'I')],
    [/\b()(\d{1,2})\s*-?\s*cyl/, () => null]
  ];
  for (const [pattern, layoutOf] of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const count = Number(match[2]);
    if (count >= 2 && count <= 16) { cylinders = count; layout = layoutOf(match); }
    break;
  }
  return { litres, cylinders, layout };
}

function formatEngine({ litres, cylinders, layout } = {}) {
  const parts = [];
  if (litres !== null && litres !== undefined) parts.push(`${Number(litres).toFixed(1)}L`);
  if (cylinders) parts.push(layout ? `${layout}${cylinders}` : `${cylinders}-cyl`);
  return parts.join(' ');
}

const VPIC_LAYOUT = [[/^v/i, 'V'], [/^in-?line|^straight/i, 'I'], [/^horizontal|boxer|flat/i, 'H'], [/^w/i, 'W']];

function layoutFromConfiguration(value) {
  const text = clean(value);
  const hit = VPIC_LAYOUT.find(([pattern]) => pattern.test(text));
  return hit ? hit[1] : null;
}

function normalizeEngineLabel(value) {
  return formatEngine(parseEngine(value));
}

function decodedEngine(decoded = {}) {
  const parsed = parseEngine(decoded.engine);
  const cylinders = Number(decoded.engineCylinders);
  return {
    litres: parsed.litres,
    cylinders: Number.isInteger(cylinders) && cylinders > 0 ? cylinders : parsed.cylinders,
    layout: layoutFromConfiguration(decoded.engineConfiguration) || parsed.layout
  };
}

function token(value) {
  return clean(value, 120).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function compact(value) {
  return token(value).replace(/\s+/g, '');
}

function makeKey(value) {
  const key = token(value);
  return MAKE_ALIASES[key.replace(/\s+/g, '')] || MAKE_ALIASES[key] || key;
}

function makesConflict(supplied, decoded) {
  const a = makeKey(supplied);
  const b = makeKey(decoded);
  if (!a || !b) return false;
  return a.replace(/\s+/g, '') !== b.replace(/\s+/g, '');
}

function modelsConflict(supplied, decoded) {
  const a = compact(supplied);
  const b = compact(decoded);
  if (!a || !b) return false;
  return !a.includes(b) && !b.includes(a);
}

function yearsConflict(supplied, decoded) {
  const a = Number(supplied);
  const b = Number(decoded);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0) return false;
  return a !== b;
}

function suppliedEngineSource(supplied = {}) {
  if (clean(supplied.engine)) return clean(supplied.engine);
  const trim = clean(supplied.trim);
  const parsed = parseEngine(trim);
  return parsed.litres !== null ? trim : '';
}

// Compares the entered vehicle with the VIN decode. Returns the mismatches and which
// supplied fields were confirmed equal (so the configuration boundary does not see a
// false contradiction between, e.g., "302" and "5.0L").
function reconcileVehicle(supplied = {}, decoded = {}) {
  const mismatches = [];
  const matched = [];

  if (yearsConflict(supplied.year, decoded.year)) mismatches.push({ field: 'year', supplied: clean(supplied.year), decoded: clean(decoded.year) });
  else if (clean(supplied.year) && clean(decoded.year)) matched.push('year');

  if (makesConflict(supplied.make, decoded.make)) mismatches.push({ field: 'make', supplied: clean(supplied.make), decoded: clean(decoded.make) });
  else if (clean(supplied.make) && clean(decoded.make)) matched.push('make');

  if (modelsConflict(supplied.model, decoded.model)) mismatches.push({ field: 'model', supplied: clean(supplied.model), decoded: clean(decoded.model) });
  else if (clean(supplied.model) && clean(decoded.model)) matched.push('model');

  const engineText = suppliedEngineSource(supplied);
  const entered = parseEngine(engineText);
  const vinEngine = decodedEngine(decoded);
  const displacementConflict = entered.litres !== null && vinEngine.litres !== null
    && Math.abs(entered.litres - vinEngine.litres) > DISPLACEMENT_TOLERANCE_L + 1e-9;
  const cylinderConflict = entered.cylinders !== null && vinEngine.cylinders !== null
    && entered.cylinders !== vinEngine.cylinders;
  const comparable = (entered.litres !== null && vinEngine.litres !== null)
    || (entered.cylinders !== null && vinEngine.cylinders !== null);
  if (displacementConflict || cylinderConflict) {
    mismatches.push({
      field: 'engine',
      supplied: formatEngine(entered) || engineText,
      decoded: formatEngine(vinEngine) || clean(decoded.engine)
    });
  } else if (comparable) {
    matched.push('engine');
  }

  return { mismatches, matched };
}

function identityWarning(vehicleIdentity = {}) {
  const sentences = [];
  if (vehicleIdentity.checkDigitValid === false) {
    sentences.push('VIN check digit is invalid, so the VIN may be mistyped; confirm the VIN.');
  }
  const mismatches = Array.isArray(vehicleIdentity.mismatches) ? vehicleIdentity.mismatches : [];
  if (mismatches.length) {
    for (const item of mismatches) {
      sentences.push(`Entered ${item.field} ${item.supplied} does not match VIN (${item.decoded}).`);
    }
    sentences.push('Diagnosis uses the VIN-decoded configuration; confirm the vehicle.');
  }
  return sentences.join(' ');
}

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`VIN decode timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function defaultDecoder() {
  // Resolved at call time so tests can stub src/services/vin.
  return require('./vin').decodeVinNhtsa;
}

// Builds the vehicle that diagnosis reasons on when the VIN decoded: the VIN controls
// year, make, model, engine and drivetrain; the entered trim survives unless it
// carries an engine size the VIN contradicts.
function vinConfiguredVehicle(decoded = {}, supplied = {}, vin = '', mismatches = []) {
  const vinEngine = decodedEngine(decoded);
  const driveType = decoded.driveType || supplied.driveType || supplied.drivetrain || supplied.drive || '';
  const engineMismatch = mismatches.some(item => item.field === 'engine');
  const trimCarriesEngine = parseEngine(supplied.trim).litres !== null;
  return {
    ...supplied,
    vin: normalizeVinInput(vin),
    year: decoded.year || supplied.year || '',
    make: decoded.make || supplied.make || '',
    model: decoded.model || supplied.model || '',
    trim: engineMismatch && trimCarriesEngine ? clean(decoded.trim) : (supplied.trim || decoded.trim || ''),
    engine: vinEngine.litres !== null ? formatEngine({ litres: vinEngine.litres }) : (decoded.engine || supplied.engine || ''),
    engineCylinders: vinEngine.cylinders !== null ? String(vinEngine.cylinders) : (supplied.engineCylinders || ''),
    driveType,
    drivetrain: driveType,
    bodyClass: decoded.bodyClass || supplied.bodyClass || '',
    transmissionStyle: decoded.transmissionStyle || supplied.transmissionStyle || ''
  };
}

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`VIN decode timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function defaultDecoder() {
  // Resolved at call time so tests can stub src/services/vin.
  return require('./vin').decodeVinNhtsa;
}

// Never throws. When the VIN decodes, returns the VIN-configured vehicle in
// resolvedVehicle; otherwise resolvedVehicle is null and the caller keeps its
// existing manual-intake path.
async function resolveVehicleIdentity(vin = '', supplied = {}, options = {}) {
  const suppliedVehicle = supplied && typeof supplied === 'object' && !Array.isArray(supplied) ? supplied : {};
  const normalizedVin = normalizeVinInput(vin || suppliedVehicle.vin);
  const vehicleIdentity = { vinDecoded: false, mismatches: [], basis: 'MANUAL' };
  const result = { vehicleIdentity, vinDecoded: false, vinFormatValid: false, resolvedVehicle: null, suppliedForBoundary: suppliedVehicle, decodeError: null };

  if (!normalizedVin) return result;
  if (!VIN_FORMAT.test(normalizedVin)) {
    vehicleIdentity.vinFormatValid = false;
    return result;
  }

  result.vinFormatValid = true;
  vehicleIdentity.vinFormatValid = true;
  vehicleIdentity.checkDigitValid = validVinCheckDigit(normalizedVin);

  const configured = Number(options.timeoutMs ?? process.env.VIN_RECONCILE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_DECODE_TIMEOUT_MS;

  let decoded = null;
  try {
    const decode = typeof options.decode === 'function' ? options.decode : defaultDecoder();
    decoded = await withTimeout(Promise.resolve().then(() => decode(normalizedVin, { timeoutMs })), timeoutMs);
    if (!decoded || !decoded.make) {
      decoded = null;
      result.decodeError = 'VIN decoded without a usable vehicle profile';
    }
  } catch (err) {
    result.decodeError = clean(err?.message || 'VIN decode failed', 200);
  }

  if (!decoded) {
    // Fail open: no mismatch flag; the diagnosis continues on the entered vehicle.
    vehicleIdentity.decodeStatus = 'UNAVAILABLE';
    return result;
  }

  const { mismatches, matched } = reconcileVehicle(suppliedVehicle, decoded);
  vehicleIdentity.vinDecoded = true;
  vehicleIdentity.mismatches = mismatches;
  vehicleIdentity.basis = 'VIN';
  vehicleIdentity.decodeStatus = 'DECODED';

  const resolvedVehicle = vinConfiguredVehicle(decoded, suppliedVehicle, normalizedVin, mismatches);

  // Fields that reconciled equal reach the configuration boundary in decoded form so
  // equivalent spellings ("302" vs "5.0L") are not reported as contradictions.
  const suppliedForBoundary = { ...suppliedVehicle };
  for (const field of matched) suppliedForBoundary[field] = resolvedVehicle[field];

  return { ...result, vinDecoded: true, resolvedVehicle, suppliedForBoundary };
}

module.exports = {
  DEFAULT_DECODE_TIMEOUT_MS,
  validVinFormat,
  vinCheckDigit,
  validVinCheckDigit,
  parseEngine,
  normalizeEngineLabel,
  formatEngine,
  reconcileVehicle,
  vinConfiguredVehicle,
  identityWarning,
  resolveVehicleIdentity
};
