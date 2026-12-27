'use strict';

// CI-only readback for issue #204. No generic HTTP retry and no write path.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');

const LIMITS = Object.freeze({ readMs: 30000, healthMs: 8000, overallMs: 90000, backoffMs: 1000, graceMs: 500 });
class ReadbackFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}
function fail(code) { throw new ReadbackFailure(code); }

function targetOrigin(value) {
  let url;
  try { url = new URL(value); } catch { fail('INVALID_PREVIEW_TARGET'); }
  const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port;
  const render = url.protocol === 'https:' && !url.port && /^p613-(?:backend|isolated)-pr-[1-9][0-9]*\.onrender\.com$/.test(url.hostname);
  if ((!loopback && !render) || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (value !== url.origin && value !== url.origin + '/')) fail('INVALID_PREVIEW_TARGET');
  return url.origin;
}

function jobPath(encodedJob) {
  let decoded;
  try { decoded = decodeURIComponent(encodedJob); } catch { fail('INVALID_JOB_ID'); }
  if (typeof encodedJob !== 'string' || !decoded || encodedJob.length > 512 || decoded === '.' || decoded === '..' ||
      /[\/\\\u0000-\u001f\u007f]/.test(decoded) || encodeURIComponent(decoded) !== encodedJob) fail('INVALID_JOB_ID');
  return '/api/jobs/estimate-center/' + encodedJob;
}

function curlGet({ url, apiKey, correlationId, bodyFile, timeoutMs, watchdogMs }) {
  // Credentials go on stdin, not argv. No config-file retry, redirects, proxy,
  // or raw curl stderr is used. Every request is GET to the validated origin.
  const args = [
    '--disable', '--silent', '--show-error', '--request', 'GET', '--retry', '0',
    '--noproxy', '*', '--proto', '=http,https',
    '--connect-timeout', String(Math.min(5000, timeoutMs) / 1000),
    '--max-time', String(timeoutMs / 1000), '--header', '@-',
    '--output', bodyFile, '--write-out', '%{http_code} %{time_total} %{size_download}',
    '--url', url
  ];
  return new Promise(resolve => {
    const child = execFile('curl', args, {
      encoding: 'utf8', timeout: watchdogMs, killSignal: 'SIGKILL', maxBuffer: 65536
    }, (err, stdout) => {
      const match = /^(\d{3}) (\d+(?:\.\d+)?) (\d+)$/.exec(stdout.trim());
      const exit = err ? (Number.isInteger(err.code) && !err.killed && !err.signal ? err.code : null) : 0;
      resolve({
        exitCode: exit, http: match ? match[1] : null,
        curlMs: match ? Math.round(Number(match[2]) * 1000) : null,
        bytes: match ? Number(match[3]) : null
      });
    });
    child.stdin.on('error', () => {}); // A failed/terminated curl still reports its status through the callback.
    child.stdin.end('X-SKSK-API-Key: ' + apiKey + '\nX-Request-ID: ' + correlationId + '\n');
  });
}

function isSuccess(result) { return result.exitCode === 0 && result.http === '200'; }
function emptyResponse(file) { return !fs.existsSync(file) || fs.statSync(file).size === 0; }

async function runReadback({ previewUrl, headSha, encodedJob, apiKey, outputPath,
  transport = curlGet, clock = () => performance.now(), sleep = delay, log = console.log, limits = LIMITS }) {
  const origin = targetOrigin(previewUrl);
  const readPath = jobPath(encodedJob);
  if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) fail('INVALID_TARGET_COMMIT');
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]+$/.test(apiKey)) fail('INVALID_PREVIEW_CREDENTIAL');
  // The CLI always uses fixed LIMITS. Injected limits may only tighten them.
  for (const [key, cap] of Object.entries(LIMITS)) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0 || limits[key] > cap) fail('INVALID_READBACK_LIMIT');
  }

  // Never expose an old success body to the unchanged workflow assertions.
  fs.rmSync(outputPath, { force: true });
  const dir = fs.mkdtempSync(path.join(path.dirname(outputPath), '.fi-center-'));
  const start = clock();
  let seq = 0;

  function remaining() {
    const elapsed = clock() - start;
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= limits.overallMs) fail('READBACK_DEADLINE_EXCEEDED');
    return Math.floor(limits.overallMs - elapsed);
  }

  async function request({ requestPath, pathLabel, phase, attempt, capMs }) {
    const budget = remaining();
    const timeoutMs = Math.min(capMs, budget - limits.graceMs);
    if (timeoutMs <= 0) fail('READBACK_DEADLINE_EXCEEDED');
    const correlationId = 'fi-readback-' + randomUUID();
    const bodyFile = path.join(dir, 'response-' + (++seq) + '.json');
    const began = clock();
    let raw;
    try {
      raw = await transport({
        url: origin + requestPath, apiKey, correlationId, bodyFile, timeoutMs,
        watchdogMs: Math.min(budget, timeoutMs + limits.graceMs)
      });
    } catch {
      raw = {};
    }
    // Only fixed labels, client-generated IDs and validated numeric metadata.
    // Never log URL credentials, raw curl output, headers, or a response body.
    const result = {
      exitCode: Number.isInteger(raw?.exitCode) && raw.exitCode >= 0 && raw.exitCode <= 255 ? raw.exitCode : null,
      http: typeof raw?.http === 'string' && /^\d{3}$/.test(raw.http) ? raw.http : null,
      curlMs: Number.isSafeInteger(raw?.curlMs) && raw.curlMs >= 0 ? raw.curlMs : null,
      bytes: Number.isSafeInteger(raw?.bytes) && raw.bytes >= 0 ? raw.bytes : null
    };
    log(JSON.stringify({
      event: 'final_invoice_center_readback', phase, attempt, path: pathLabel, targetCommit: headSha,
      correlationId, elapsedMs: Math.max(0, Math.round(clock() - began)), ...result
    }));
    remaining();
    return { ...result, bodyFile };
  }

  async function exactHealth(phase, attempt, expectedService = null) {
    const result = await request({ requestPath: '/health/details', pathLabel: '/health/details', phase, attempt, capMs: limits.healthMs });
    if (!isSuccess(result)) fail('READBACK_IDENTITY_HTTP_FAILED');
    let health;
    try { health = JSON.parse(fs.readFileSync(result.bodyFile, 'utf8')); } catch { fail('READBACK_IDENTITY_INVALID'); }
    const service = health?.preview?.service;
    if (health?.ok !== true || health?.preview?.commit !== headSha || typeof service !== 'string' || !service.trim() ||
        (expectedService !== null && expectedService !== service)) fail('READBACK_EXACT_HEAD_MISMATCH');
    return service;
  }

  let service = null;
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      service = await exactHealth('before', attempt, service);
      const result = await request({ requestPath: readPath, pathLabel: '/api/jobs/estimate-center/:job', phase: 'read', attempt, capMs: limits.readMs });
      if (isSuccess(result)) {
        // Transport success is not semantic success. Publish once and leave
        // every existing JSON/assertion in the workflow outside the retry loop.
        if (emptyResponse(result.bodyFile)) fail('READBACK_EMPTY_RESPONSE');
        await exactHealth('after', attempt, service);
        remaining();
        fs.renameSync(result.bodyFile, outputPath);
        return { attempts: attempt };
      }
      const retryable = result.exitCode === 28 && result.http === '000' && result.bytes === 0 && emptyResponse(result.bodyFile);
      if (!retryable) fail('READBACK_NON_RETRYABLE');
      if (attempt === 2) fail('READBACK_TRANSPORT_TIMEOUT_EXHAUSTED');
      // No retry unless the full backoff and another bounded request fit.
      if (remaining() <= limits.backoffMs + limits.graceMs) fail('READBACK_DEADLINE_EXCEEDED');
      await sleep(limits.backoffMs);
    }
    fail('READBACK_TRANSPORT_TIMEOUT_EXHAUSTED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  runReadback({
    previewUrl: process.env.PREVIEW_URL, headSha: process.env.HEAD_SHA,
    apiKey: process.env.SKSK_PREVIEW_API_KEY, encodedJob: process.argv[2],
    outputPath: '/tmp/fi-center.json'
  }).catch(error => {
    console.error('Final invoice Estimate Center readback failed: ' +
      (error instanceof ReadbackFailure ? error.code : 'READBACK_INTERNAL_FAILURE'));
    process.exitCode = 1;
  });
}

module.exports = { runReadback, curlGet, LIMITS };
