'use strict';

// Classifies AI-provider failures that mean "temporarily unavailable" rather than a defect.
// Returns 'quota' | 'timeout' | 'upstream' | 'not_configured', or null for anything else
// (real failures stay 500). Shared by every route that calls aiChat (S4).
function classifyProviderFailure(err) {
  if (!err || typeof err !== 'object') return null;
  const status = Number(err.status || err.statusCode || 0);
  const code = String(err.code || '').toLowerCase();
  const name = String(err.name || '');
  // S4: no configured provider is a bounded 503 (limited assistance), not a 500.
  if (code === 'provider_not_configured') return 'not_configured';
  if (status === 429 || ['rate_limit_exceeded', 'resource_exhausted'].includes(code)) return 'quota';
  if (status === 408 || code === 'request_timeout' || name === 'APIConnectionTimeoutError') return 'timeout';
  if ([502, 503, 504].includes(status) || ['unavailable', 'server_error'].includes(code)) return 'upstream';
  if (err.provider && status >= 500) return 'upstream';
  return null;
}

module.exports = { classifyProviderFailure };
