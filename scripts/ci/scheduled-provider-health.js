'use strict';

const fs = require('node:fs');
const { performance } = require('node:perf_hooks');

const CI_URL = 'http://127.0.0.1:3000';
const HEALTH_TIMEOUT_MS = 10000;
const PROBE_TIMEOUT_MS = 70000;
const MAX_ELAPSED_MS = 65000;
const INPUT = 'Customer reports a clunk when releasing the accelerator and another clunk at full steering lock.';

const fail = (code, status) => ({
  ok: false, code, ...(Number.isInteger(status) ? { httpStatus: status } : {})
});

async function probeProviderHealth({ env = process.env, fetchImpl = globalThis.fetch, now = () => performance.now() } = {}) {
  // The existing composite action supplies a fresh scoped API key and an
  // identity-verified local backend. Never accept a production or arbitrary URL.
  if (env.PREVIEW_URL !== CI_URL || env.GITHUB_REF !== 'refs/heads/main' ||
      !['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)) {
    return fail('CI_TARGET_REJECTED');
  }
  if (!env.SKSK_PREVIEW_API_KEY || !/^[a-f0-9]{40}$/.test(env.HEAD_SHA || '') ||
      env.HEAD_SHA !== env.GITHUB_SHA || !env.GITHUB_RUN_ID || !env.GITHUB_JOB) {
    return fail('CI_CONFIGURATION_MISSING');
  }

  const headers = { 'X-SKSK-API-Key': env.SKSK_PREVIEW_API_KEY };
  let health;
  try {
    const response = await fetchImpl(CI_URL + '/health/details', {
      headers, redirect: 'error', signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
    });
    if (response.status !== 200) return fail('CI_HEALTH_HTTP_ERROR', response.status);
    health = await response.json();
  } catch {
    return fail('CI_HEALTH_UNAVAILABLE');
  }
  if (health?.ok !== true || health?.db !== 'connected' ||
      health?.preview?.commit !== env.HEAD_SHA ||
      health?.preview?.service !== 'ci-' + env.GITHUB_RUN_ID + '-' + env.GITHUB_JOB) {
    return fail('CI_IDENTITY_OR_DATABASE_MISMATCH');
  }

  // Exactly one HTTP request. The application's existing provider router may
  // fail over; there is no retry or additional provider probe in this monitor.
  const started = now();
  let response;
  try {
    response = await fetchImpl(CI_URL + '/api/translate', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: INPUT }),
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
  } catch {
    return fail('TRANSLATE_UNAVAILABLE');
  }
  // Any non-success, including quota/capacity responses, means not verified.
  // HTTP status alone does not identify which upstream provider failed or why.
  if (response.status !== 200) return fail('TRANSLATE_HTTP_ERROR', response.status);

  let body;
  try {
    body = await response.json();
  } catch {
    return fail('TRANSLATE_INVALID_JSON');
  }
  const elapsedMs = now() - started;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > MAX_ELAPSED_MS) {
    return fail('TRANSLATE_LATENCY_EXCEEDED');
  }
  // The route's no-provider and malformed-model fallbacks return empty keywords.
  if (typeof body?.translated !== 'string' || !body.translated.trim() ||
      !Array.isArray(body.keywords) || !body.keywords.length ||
      !body.keywords.every(word => typeof word === 'string' && word.trim())) {
    return fail('TRANSLATE_INVALID_RESULT');
  }
  return { ok: true, code: 'PROVIDER_PATH_VERIFIED', elapsedMs: Math.round(elapsedMs), keywordCount: body.keywords.length };
}

async function main() {
  const result = await probeProviderHealth();
  // Only fixed reason codes and numeric metadata. No response body, credentials
  // or raw error message is written to the log or job summary.
  const detail = result.ok
    ? 'PROVIDER_PATH_VERIFIED (' + result.elapsedMs + 'ms, ' + result.keywordCount + ' keywords)'
    : result.code + (result.httpStatus === undefined ? '' : ' (HTTP ' + result.httpStatus + ')');
  const summary = '### Scheduled CI provider health: ' + (result.ok ? 'VERIFIED' : 'FAILED — NOT VERIFIED') + '\n' +
    detail + '\n' +
    'At most one synthetic Translate request; configured provider path only, not individual adapter or production attestation.\n';
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (result.ok) console.log(detail);
  else {
    console.error('::error::' + detail);
    process.exitCode = 1;
  }
}

if (require.main === module) main().catch(() => {
  console.error('::error::SCHEDULED_PROVIDER_HEALTH_INTERNAL_ERROR — NOT VERIFIED');
  process.exitCode = 1;
});
module.exports = { probeProviderHealth };
