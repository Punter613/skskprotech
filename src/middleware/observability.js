'use strict';

const crypto = require('crypto');

const { scrubFreeText } = require('../core/knowledge/deidentify');

const SENSITIVE_KEY = /^(?:(?:proxy)?authorization|(?:x|groq|gemini|openai|anthropic|stripe|supabase)?apikey|(?:access|refresh|id|auth|session|bearer|csrf)?token|(?:client|webhook|signing|api)?secret|(?:db|database|user)?password|passwd|(?:set)?cookie|(?:vehicle|customer)?vin(?:entered)?|(?:vehicle)?identifier|(?:license)?plate|(?:licenseplate|plate|unit)number|(?:customer|user|contact|owner)?(?:phone|phonenumber|email|emailaddress)|(?:service|private|anon|servicerole)key)$/i;

function sensitiveKey(key) {
  return SENSITIVE_KEY.test(key.replace(/[-_\s]/g, ''));
}

function scrubLogText(value) {
  // Scrub credentials before the shared identifier scrubber truncates text.
  const text = value
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'<>]+/gi, '[redacted]')
    .replace(/\b(?:authorization|api[-_ ]?key|(?:access|refresh|id|auth|session)[-_ ]?token|token|(?:client|webhook|signing)[-_ ]?secret|secret|password|passwd|cookie)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&,;<>]+)/gi, '[redacted]')
    .replace(/\b(?:sk-(?:proj-)?|gsk_|AIza|gh[pousr]_|github_pat_|sk_live_|sk_test_|whsec_)[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    // SEC-03: Supabase new-format API keys (secret and publishable).
    .replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[redacted]@');
  return scrubFreeText(text, 500);
}

function requestId(value) {
  const candidate = String(value || '').trim();
  if (/^[A-Za-z0-9._:-]{8,128}$/.test(candidate)) return candidate;
  return 'req_' + crypto.randomUUID();
}

function sanitize(value, depth = 0) {
  if (depth > 4) return '[depth-limited]';
  if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitize(item, depth + 1));
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string') return scrubLogText(value);
    return value;
  }
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = sensitiveKey(key) ? '[redacted]' : sanitize(item, depth + 1);
  }
  return output;
}

function write(level, event, fields = {}) {
  const record = sanitize({
    ts: new Date().toISOString(),
    level,
    event,
    service: process.env.RENDER_SERVICE_NAME || 'sksk-api',
    commit: process.env.RENDER_GIT_COMMIT || null,
    ...fields
  });
  const line = JSON.stringify(record);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function requestTelemetry(req, res, next) {
  const id = requestId(req.get('X-Request-ID'));
  const startedAt = Date.now();
  req.requestId = id;
  res.setHeader('X-Request-ID', id);

  res.on('finish', () => {
    const durationMs = Date.now() - startedAt;
    write(res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info', 'http_request', {
      requestId: id,
      method: req.method,
      path: req.originalUrl?.split('?')[0] || req.path,
      statusCode: res.statusCode,
      durationMs
    });
  });
  next();
}

function errorTelemetry(err, req, res, next) {
  write('error', 'unhandled_request_error', {
    requestId: req.requestId || null,
    method: req.method,
    path: req.originalUrl?.split('?')[0] || req.path,
    error: {
      name: err?.name || 'Error',
      code: err?.code || null,
      message: err?.message || 'Unknown error'
    }
  });
  if (res.headersSent) return next(err);
  return res.status(500).json({
    success: false,
    error: 'Internal server error',
    requestId: req.requestId || null
  });
}

module.exports = { requestTelemetry, errorTelemetry, write, sanitize, requestId, scrubLogText };
