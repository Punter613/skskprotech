// Quick-ask knowledge de-identification.
//
// Owner decision (Brian, Nov 29, 2026): quick-ask SHARES repair knowledge across
// shops but STRIPS identity. Year, make, model and engine stay for matching; VIN
// and shopId (and any other shop/person identity) must go from whatever
// quick-ask serves.
//
// This module is an ALLOWLIST. Anything not named below is dropped, so a new
// column, a new metadata key, or a tenancy stamp added later (for example
// guard_catches.vehicle._skskShopId or feedback_examples.metadata.shopId from
// the shop-scope work) can never ride through to another shop by accident.
//
// Matching may still use full internal rows server-side. Only what leaves the
// retriever (API responses, evidence-packet advisory, anything an AI could
// echo) goes through deidentifyKnowledgeExample().

const VIN_PATTERN = /\b(?=[A-HJ-NPR-Z0-9]*\d)(?=[A-HJ-NPR-Z0-9]*[A-HJ-NPR-Z])[A-HJ-NPR-Z0-9]{17}\b/gi;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// North American numbers: optional +1, optional parens, separators . - or space.
const PHONE_PATTERN = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
// Plates have no universal shape, so only scrub a value that is explicitly
// labelled as a plate/tag and contains a digit ("plate: ABC1234",
// "license plate ABC1234", "tag# 7XYZ12"). "throttle plate" is left alone.
const PLATE_PATTERN = /\b(?:license\s*plate|lic(?:ense)?\s*(?:#|no\.?|number)|(?:plate|tag)\s*(?:#|no\.?|number|:))\s*[:#]?\s*(?=[A-Z0-9-]*\d)[A-Z0-9-]{2,8}\b/gi;

const REDACTED = '[redacted]';
const MAX_TEXT = 400;

// Top-level fields quick-ask may serve. Values are copied as-is when they are
// primitives of the expected kind; text fields are scrubbed.
const TEXT_FIELDS = Object.freeze(['cause', 'confirmedCause', 'fix', 'confirmedFix', 'outcome']);
const TEXT_LIST_FIELDS = Object.freeze(['symptoms', 'tests', 'matchedDtcTerms']);
const CODE_LIST_FIELDS = Object.freeze(['codes', 'dtcs', 'matchedDtcs']);
const NUMBER_FIELDS = Object.freeze(['confidence', 'confirmedCases', 'sampleSize', 'observedRepairShare']);
const BOOLEAN_FIELDS = Object.freeze(['historicalOnly', 'verifiesCurrentFault', 'authorizesRepair', 'fixWorked']);
const ENUM_FIELDS = Object.freeze({
  type: /^[A-Z_]{1,64}$/,
  evidenceStrength: /^(HIGH|MEDIUM|LOW|NONE)$/
});
const VEHICLE_FIELDS = Object.freeze(['year', 'make', 'model', 'engine', 'trim', 'drivetrain']);
const TIMESTAMP_FIELDS = Object.freeze(['observedAt', 'createdAt', 'stored_at', 'storedAt', 'confirmedAt']);

function scrubFreeText(value, max = MAX_TEXT) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  text = text
    .replace(EMAIL_PATTERN, REDACTED)
    .replace(VIN_PATTERN, REDACTED)
    .replace(PLATE_PATTERN, REDACTED)
    .replace(PHONE_PATTERN, REDACTED)
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > max) text = `${text.slice(0, max - 1).trimEnd()}…`;
  return text;
}

function cleanVehicleValue(key, value) {
  if (value === null || value === undefined || value === '') return undefined;
  if (key === 'year') {
    const year = Number(value);
    return Number.isInteger(year) && year > 1885 && year < 2100 ? year : undefined;
  }
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = scrubFreeText(value, 80);
  return text && text !== REDACTED ? text : undefined;
}

function deidentifyVehicle(vehicle) {
  if (!vehicle || typeof vehicle !== 'object' || Array.isArray(vehicle)) return undefined;
  const out = {};
  for (const key of VEHICLE_FIELDS) {
    const value = cleanVehicleValue(key, vehicle[key]);
    if (value !== undefined) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function coarsenToMonth(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const text = String(value);
  const iso = text.match(/\b(\d{4})-(\d{2})(?:-\d{2})?/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, '0')}`;
}

function textList(value, max = 12) {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter(v => typeof v === 'string' || typeof v === 'number')
    .map(v => scrubFreeText(v, 200))
    .filter(Boolean)
    .slice(0, max);
  return out.length ? out : undefined;
}

function codeList(value, max = 12) {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .map(v => String(v ?? '').trim().toUpperCase())
    .filter(v => /^[PBCU][0-9A-F]{4}$/.test(v))
    .slice(0, max);
  return out.length ? out : undefined;
}

/**
 * Return a de-identified copy of one quick-ask knowledge example.
 *
 * Output contains only allowlisted fields. Identity (VIN, shopId,
 * _skskShopId, mechanicId, names, phone, email, plate, job/request/trace ids,
 * row ids) and free-text notes are never copied. Free-text knowledge fields
 * (cause, fix, outcome, symptoms, tests) are scrubbed for VIN, email, phone
 * and labelled-plate patterns. Timestamps are coarsened to YYYY-MM.
 */
function deidentifyKnowledgeExample(example) {
  if (!example || typeof example !== 'object' || Array.isArray(example)) return null;
  const out = {};

  for (const [key, pattern] of Object.entries(ENUM_FIELDS)) {
    if (typeof example[key] === 'string' && pattern.test(example[key])) out[key] = example[key];
  }
  for (const key of TEXT_FIELDS) {
    if (typeof example[key] === 'string' || typeof example[key] === 'number') {
      const text = scrubFreeText(example[key]);
      if (text) out[key] = text;
    }
  }
  for (const key of TEXT_LIST_FIELDS) {
    const list = textList(example[key]);
    if (list) out[key] = list;
  }
  for (const key of CODE_LIST_FIELDS) {
    const list = codeList(example[key]);
    if (list) out[key] = list;
  }
  for (const key of NUMBER_FIELDS) {
    if (example[key] === null) out[key] = null;
    else if (typeof example[key] === 'number' && Number.isFinite(example[key])) out[key] = example[key];
  }
  for (const key of BOOLEAN_FIELDS) {
    if (typeof example[key] === 'boolean') out[key] = example[key];
  }

  const vehicle = deidentifyVehicle(example.vehicle);
  if (vehicle) out.vehicle = vehicle;

  for (const key of TIMESTAMP_FIELDS) {
    const month = coarsenToMonth(example[key]);
    if (month) { out.observedMonth = month; break; }
  }
  if (!out.observedMonth && typeof example.observedMonth === 'string') {
    const month = coarsenToMonth(example.observedMonth);
    if (month) out.observedMonth = month;
  }

  return out;
}

function deidentifyKnowledgeExamples(list) {
  if (!Array.isArray(list)) return [];
  return list.map(deidentifyKnowledgeExample).filter(Boolean);
}

/**
 * De-identify the cross-shop parts of a quick-ask result in place and return
 * it. Only commonConfirmedRepairs and priorConfirmedCases carry shop-sourced
 * knowledge; TSB and manual references are published sources and are left as
 * they are. The response `vehicle` is the caller's own request vehicle and is
 * already limited to year/make/model/engine; it is re-allowlisted here too.
 */
function deidentifyQuickAskResult(result) {
  if (!result || typeof result !== 'object') return result;
  if (Array.isArray(result.commonConfirmedRepairs)) {
    result.commonConfirmedRepairs = deidentifyKnowledgeExamples(result.commonConfirmedRepairs);
  }
  if (Array.isArray(result.priorConfirmedCases)) {
    result.priorConfirmedCases = deidentifyKnowledgeExamples(result.priorConfirmedCases);
  }
  if (result.vehicle && typeof result.vehicle === 'object') {
    const v = result.vehicle;
    result.vehicle = {
      year: v.year ?? null,
      make: typeof v.make === 'string' ? v.make : '',
      model: typeof v.model === 'string' ? v.model : '',
      engine: typeof v.engine === 'string' && v.engine ? v.engine : null
    };
  }
  return result;
}

module.exports = {
  deidentifyKnowledgeExample,
  deidentifyKnowledgeExamples,
  deidentifyQuickAskResult,
  scrubFreeText,
  coarsenToMonth,
  VEHICLE_FIELDS,
  REDACTED
};
