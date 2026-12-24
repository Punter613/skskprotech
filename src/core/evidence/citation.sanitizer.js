'use strict';

/**
 * User-facing citation sanitizer.
 *
 * Regardless of SKSK_LEMON_SOURCE_ENABLED, API clients must never receive a
 * lemon-manuals.* URL or "LEMON Manuals" branding. Outbound citation URLs are
 * limited to an explicit NHTSA allowlist; a TSB with no allowed URL is shown as
 * its title plus bulletin number only.
 *
 * Two layers:
 *  - citation helpers (sanitizeCitation / formatKnownIssue) for the places that
 *    build citations (knownIssues, evidence.oem / evidence.tsbs, quick-ask
 *    evidence lists);
 *  - sanitizeUserFacingPayload, a deep pass applied to every JSON response of
 *    /api/diagnose, /api/test/diagnose, /api/estimate, /api/quick-ask, /api/jobs
 *    and /api/intelligence, which
 *    scrubs mirror URLs and branding from any string that slipped through
 *    (AI-echoed text, trace logs, warnings).
 *
 * Internal source identifiers (LEMON_MANUALS, LEMON_TSB_CORPUS, NHTSA_BULK, ...)
 * inside machine telemetry (sourceHealth, sources, evidenceSources,
 * scanTelemetry, sourceRules) are enum IDs, not citations: runtime gates, the
 * persisted job record and downstream code key on them, so they are kept as-is.
 * URL fields and free text inside those blocks are still scrubbed.
 */

const ALLOWED_CITATION_HOSTS = Object.freeze([
  'static.nhtsa.gov',
  'www.nhtsa.gov',
  'api.nhtsa.gov'
]);

const ALLOWED_HOST_SET = new Set(ALLOWED_CITATION_HOSTS);

// Hosts we know are unlicensed manual mirrors. Used for the deep scrub of free
// text; citation URL fields use the allowlist above instead of this list.
const BLOCKED_MIRROR_HOST_PATTERN = /(?:^|\.)lemon-manuals\.[a-z.]+$/i;

const NEUTRAL_SOURCE_IDS = Object.freeze({
  LEMON_MANUALS: 'EXTERNAL_MANUAL_REFERENCE',
  LEMON_TSB_CORPUS: 'EXTERNAL_TSB_REFERENCE'
});

const URL_FIELDS = new Set([
  'url', 'source_url', 'sourceUrl', 'resolved_url', 'resolvedUrl',
  'rootUrl', 'tsbRootUrl', 'resolvedVehicleUrl', 'link', 'href'
]);
const DROP_FIELDS = new Set(['alternateSourceUrls', 'navigationLinks', 'manualPathHint']);
const SOURCE_FIELDS = new Set(['source', 'sourceAuthority', 'repairDiagnosisSource']);
// Machine status/telemetry blocks whose source identifiers are internal enum IDs.
const ENUM_ID_CONTEXT_KEYS = new Set(['sourceHealth', 'sources', 'evidenceSources', 'scanTelemetry', 'sourceRules']);
// A bare identifier token (no spaces, dots, slashes or hyphens), e.g. LEMON_MANUALS.
const ENUM_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

// Any URL-ish token pointing at a lemon-manuals host, with or without scheme.
const MIRROR_URL_PATTERN = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)*lemon-manuals\.[a-z.]{2,}(?:[/?#][^\s"'<>)\]]*)?/gi;
// Human-readable branding, e.g. "~ LEMON Manuals", "LEMON Manuals: Even more car manuals".
const BRANDING_PATTERN = /\s*(?:[~|:\-\u2013\u2014]\s*)?\blemon[\s-]*manuals?\b(?:\s*:\s*even more car manuals)?/gi;

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function isAllowedCitationUrl(value) {
  const raw = clean(value);
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    // B17: outbound citations are https only, on the default port, with no
    // embedded credentials; plain http or user@host forms are not citations.
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    return ALLOWED_HOST_SET.has(parsed.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

function allowedCitationUrl(value) {
  return isAllowedCitationUrl(value) ? clean(value) : '';
}

function isBlockedMirrorUrl(value) {
  try {
    return BLOCKED_MIRROR_HOST_PATTERN.test(new URL(clean(value)).hostname);
  } catch (_) {
    return /lemon-manuals\./i.test(String(value || ''));
  }
}

/** Removes mirror URLs and LEMON branding from free text. */
function stripMirrorBranding(value) {
  if (typeof value !== 'string' || !value) return value;
  if (!/lemon/i.test(value)) return value;
  let out = value
    .replace(MIRROR_URL_PATTERN, '')
    .replace(BRANDING_PATTERN, '')
    .replace(/\bLEMON_MANUALS\b/g, NEUTRAL_SOURCE_IDS.LEMON_MANUALS)
    .replace(/\bLEMON_TSB_CORPUS\b/g, NEUTRAL_SOURCE_IDS.LEMON_TSB_CORPUS)
    .replace(/\bLEMON\b/g, 'external manual');
  // Tidy separators left dangling by a removed URL/brand ("Title — " / "Title ~").
  out = out
    .replace(/\s*[~|\-\u2013\u2014]\s*(?=$|[)\]])/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return out;
}

function neutralSourceId(value) {
  if (typeof value !== 'string') return value;
  if (NEUTRAL_SOURCE_IDS[value]) return NEUTRAL_SOURCE_IDS[value];
  if (/lemon/i.test(value)) return NEUTRAL_SOURCE_IDS.LEMON_MANUALS;
  return value;
}

function bulletinNumberOf(ref = {}) {
  return clean(ref.bulletinNumber || ref.bulletin_number || '');
}

/**
 * Human-readable knownIssues line for a TSB candidate. Includes an outbound URL
 * only when it is on the NHTSA allowlist; otherwise title + bulletin number.
 */
function formatKnownIssue(ref = {}) {
  const title = stripMirrorBranding(clean(ref.title || ref.subject || '')) || 'Factory service bulletin reference';
  const number = bulletinNumberOf(ref);
  const numberSuffix = number && !title.toUpperCase().includes(number.toUpperCase())
    ? ` (Bulletin ${number})`
    : '';
  const url = allowedCitationUrl(ref.url || ref.source_url || ref.sourceUrl);
  return `TSB candidate: ${title}${numberSuffix}${url ? ` — ${url}` : ''}`;
}

function formatKnownIssues(refs = [], limit = 3) {
  return (Array.isArray(refs) ? refs : []).slice(0, limit).map(formatKnownIssue);
}

function isEnumId(value) {
  return typeof value === 'string' && ENUM_ID_PATTERN.test(value);
}

// B17: past this nesting depth the deep scrub fails closed: a nested object or
// array (including a cycle) becomes null instead of passing through unsanitized.
const MAX_SANITIZE_DEPTH = 40;

function sanitizeValue(value, key, depth, inEnumContext = false) {
  if (depth > MAX_SANITIZE_DEPTH && value && typeof value === 'object') return null;
  const enumContext = inEnumContext || (key != null && ENUM_ID_CONTEXT_KEYS.has(key));
  if (typeof value === 'string') {
    if (key && URL_FIELDS.has(key)) return allowedCitationUrl(value);
    // Internal enum IDs in telemetry blocks pass through untouched.
    if (enumContext && isEnumId(value)) return value;
    if (key && SOURCE_FIELDS.has(key)) return neutralSourceId(stripMirrorBranding(value));
    return stripMirrorBranding(value);
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      // Drop bare URL strings for blocked mirrors entirely rather than leaving ''.
      if (typeof item === 'string' && isBlockedMirrorUrl(item) && /^\s*(?:https?:\/\/)?[^\s]+\s*$/.test(item)) continue;
      out.push(sanitizeValue(item, null, depth + 1, enumContext));
    }
    return out;
  }
  if (value && typeof value === 'object') {
    if (value instanceof Date || Buffer.isBuffer(value)) return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (DROP_FIELDS.has(k)) continue;
      out[k] = sanitizeValue(v, k, depth + 1, enumContext);
    }
    return out;
  }
  return value;
}

/** Sanitizes one citation/evidence reference object. */
function sanitizeCitation(ref) {
  return sanitizeValue(ref, null, 0);
}

/** Deep, non-mutating scrub of an API response body. */
function sanitizeUserFacingPayload(payload) {
  return sanitizeValue(payload, null, 0);
}

/**
 * Express middleware: every res.json() from the router it is mounted on is
 * passed through sanitizeUserFacingPayload first.
 */
function citationSanitizerMiddleware(req, res, next) {
  if (!res.__skskCitationSanitized) {
    const originalJson = res.json.bind(res);
    res.json = body => originalJson(sanitizeUserFacingPayload(body));
    res.__skskCitationSanitized = true;
  }
  next();
}

module.exports = {
  ALLOWED_CITATION_HOSTS,
  MAX_SANITIZE_DEPTH,
  NEUTRAL_SOURCE_IDS,
  ENUM_ID_CONTEXT_KEYS,
  isAllowedCitationUrl,
  allowedCitationUrl,
  isBlockedMirrorUrl,
  stripMirrorBranding,
  formatKnownIssue,
  formatKnownIssues,
  sanitizeCitation,
  sanitizeUserFacingPayload,
  citationSanitizerMiddleware
};
