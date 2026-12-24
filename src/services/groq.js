// services/groqPrompt.js
// Locked down Groq system prompt — strict output, respects mechanic notes

const Groq = require('groq-sdk');
const geminiProvider = require('./ai/providers/gemini');

const apiKey = process.env.GROQ_API_KEY;
const groqClient = apiKey ? new Groq({ apiKey }) : null;

function isJsonValidationFailure(error) {
  return Number(error?.status || error?.statusCode) === 400 &&
    [error?.code, error?.error?.code, error?.error?.error?.code].includes('json_validate_failed');
}

async function requestGroqCompletion(create, body, now = Date.now) {
  const started = now();
  try {
    return await create(body);
  } catch (error) {
    const elapsed = now() - started;
    if (body.response_format?.type !== 'json_object' ||
        !isJsonValidationFailure(error) || elapsed >= 10000 || elapsed < 0) throw error;
    const remaining = 15000 - elapsed;
    return await create(body, { timeout: remaining, maxRetries: 0 });
  }
}

function sanitizeGroqError(error) {
  if (Number(error?.status || error?.statusCode) === 429) {
    const safe = new Error('AI provider capacity unavailable');
    safe.status = 429;
    safe.code = 'rate_limit_exceeded';
    return safe;
  }
  if (!isJsonValidationFailure(error)) return error;
  const safe = new Error('Groq JSON validation failed');
  safe.status = 400;
  safe.code = 'json_validate_failed';
  return safe;
}

function isRetryableGroqError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const code = String(error?.code || '').toLowerCase();
  const message = String(error?.message || '').toLowerCase();

  if ([408, 409, 413, 429].includes(status) || status >= 500) return true;
  if (['rate_limit_exceeded', 'request_timeout', 'server_error'].includes(code)) return true;
  return /rate limit|too many requests|timeout|timed out|temporarily unavailable|overloaded|capacity/.test(message);
}

function groqFallbackReason(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const code = String(error?.code || '').trim();
  if (code) return `${code}${status ? `_${status}` : ''}`.toUpperCase();
  if (status) return `HTTP_${status}`;
  return 'GROQ_RETRYABLE_ERROR';
}

async function fallbackToGemini(messages, options, reason) {
  if (!geminiProvider.isConfigured()) return null;
  console.warn(`[groqChat] ${reason}; routing same prompt to Gemini.`);
  return geminiProvider.chat({
    messages,
    temperature: options.temperature,
    max_tokens: options.max_tokens,
    response_format: options.response_format,
    model: options.gemini_model || process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.6-flash',
    fallbackReason: reason
  });
}

/**
 * The actual Groq API call. This was referenced by diagnose.js,
 * ai.specialist.router.js (the pipeline behind /api/full-estimate and
 * /api/intelligence/*), and the provider layer - but never existed in
 * this file. Every one of those callers has been silently failing
 * (caught internally, falling back to quarantine/human-review) since
 * there was nothing to call. Modeled on the same working groq-sdk usage
 * already proven out in src/services/estimator.js.
 */
async function groqChat(messages, options = {}) {
  if (!apiKey || !groqClient) {
    const fallback = options.disable_fallback === true
      ? null
      : await fallbackToGemini(messages, options, 'GROQ_NOT_CONFIGURED');
    if (fallback) return fallback;
    throw new Error('GROQ_API_KEY is not configured. Cannot reach Groq.');
  }

  const resolvedModel = options.model || 'openai/gpt-oss-120b';
  const requestBody = {
    messages,
    model: resolvedModel,
    temperature: options.temperature ?? 0.2,
    max_tokens: options.max_tokens,
    ...(options.response_format ? { response_format: options.response_format } : {}),
    // gpt-oss models are reasoning models — they spend tokens on internal
    // chain-of-thought before writing the actual answer. 'low' keeps that
    // overhead small so max_tokens isn't eaten by reasoning instead of the
    // JSON output. Only meaningful for gpt-oss models; gated defensively
    // so it's a no-op if a non-gpt-oss model is ever passed in.
    ...(options.reasoning_effort && /gpt-oss/.test(resolvedModel) ? { reasoning_effort: options.reasoning_effort } : {})
  };

  // Phase 2 instrumentation — visibility into the request/response shape
  // without ever logging the API key or full message/response content.
  console.log('[groqChat] request:', {
    model: requestBody.model,
    temperature: requestBody.temperature,
    max_tokens: requestBody.max_tokens,
    reasoning_effort: requestBody.reasoning_effort || null,
    response_format: requestBody.response_format || null,
    messageCount: messages.length,
    messageRoles: messages.map(m => m.role),
    lastUserMessageLength: messages[messages.length - 1]?.content?.length ?? 0
  });

  const startedAt = Date.now();
  let response;
  try {
    response = await requestGroqCompletion((body, config) => groqClient.chat.completions.create(body, config), requestBody);
  } catch (err) {
    console.error('[groqChat] request FAILED', { latencyMs: Date.now() - startedAt, status: Number(err?.status || err?.statusCode || 0), code: isJsonValidationFailure(err) ? 'json_validate_failed' : 'provider_error' });
    if (options.disable_fallback !== true && isRetryableGroqError(err)) {
      const fallback = await fallbackToGemini(messages, options, groqFallbackReason(err));
      if (fallback) return fallback;
    }
    throw sanitizeGroqError(err);
  }
  const latencyMs = Date.now() - startedAt;

  const choice = response?.choices?.[0];
  const content = choice?.message?.content;

  console.log('[groqChat] response:', {
    latencyMs,
    choicesCount: response?.choices?.length ?? 0,
    finish_reason: choice?.finish_reason ?? null,
    contentLength: typeof content === 'string' ? content.length : 0,
    contentIsEmpty: !content || content.trim().length === 0,
    usage: response?.usage ?? null
  });

  if (!content || content.trim().length === 0) {
    console.warn(
      '[groqChat] WARNING: Groq returned an empty content string. ' +
      'finish_reason=' + (choice?.finish_reason ?? 'unknown') +
      ' — check for finish_reason "length" (truncated by max_tokens) ' +
      'or "content_filter" (blocked).'
    );
  }

  // Attach latency/provider metadata for callers without changing the
  // existing ChatCompletion-compatible response contract.
  response._latency = latencyMs;
  response._provider = 'groq';
  response._fallbackReason = null;
  return response;
}


module.exports = { groqChat, isRetryableGroqError, groqFallbackReason, requestGroqCompletion, sanitizeGroqError };
