const groq = require('./providers/groq');
const gemini = require('./providers/gemini');
const { prepareGeminiDiagnosePayload } = require('./diagnose.schema');

const registry = require('./providerRegistry');
const { matchesSchema } = require('./responseSchema');
const providers = Object.assign(Object.create(null), Object.fromEntries(registry.providerNames().map(name => [name, registry.getProvider(name).adapter])));

function configuredProvider() {
  const requested = String(process.env.AI_PRIMARY_PROVIDER || 'groq').trim().toLowerCase();
  return providers[requested] ? requested : 'groq';
}

let activeProvider = configuredProvider();

function getProvider() {
  const provider = providers[activeProvider];
  if (!provider) throw new Error('No active provider set: ' + activeProvider);
  return provider;
}

function setProvider(name) {
  const normalized = String(name || '').trim().toLowerCase();
  if (!providers[normalized]) throw new Error('Unknown provider: ' + name);
  activeProvider = normalized;
}

function isRetryableProviderError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const code = String(error?.code || '').toLowerCase();
  const message = String(error?.message || '').toLowerCase();
  if ([400, 401, 403, 404, 422].includes(status)) return false;
  if ([408, 409, 413, 429].includes(status) || status >= 500) return true;
  if (['rate_limit_exceeded', 'request_timeout', 'server_error', 'unavailable'].includes(code)) return true;
  return /rate limit|too many requests|timeout|timed out|temporarily unavailable|unavailable|overloaded|capacity|high demand/.test(message);
}

function fallbackReason(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const code = String(error?.code || '').trim();
  if (['rate_limit_exceeded', 'request_timeout', 'server_error', 'unavailable'].includes(code.toLowerCase())) return `${code}${status ? `_${status}` : ''}`.toUpperCase();
  if (status) return `HTTP_${status}`;
  return 'PROVIDER_RETRYABLE_ERROR';
}

function geminiPayload(payload, extra = {}) {
  return prepareGeminiDiagnosePayload({
    ...payload,
    ...extra,
    model: payload.gemini_model || process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.6-flash'
  });
}

function priority() {
  const configured = process.env.AI_PROVIDER_PRIORITY;
  const names = configured ? configured.split(',').map(x => x.trim().toLowerCase()) :
    [activeProvider, ...(activeProvider === 'groq' ? ['gemini'] : activeProvider === 'gemini' ? ['groq'] : [])];
  if (names.some(name => !registry.getProvider(name))) throw new Error('Invalid AI provider priority');
  return [...new Set(names)];
}

function supports(name, payload) {
  const type = payload.response_format?.type;
  if (!Array.isArray(payload.messages) || !payload.messages.length || payload.messages.some(m => !m || !['system', 'user', 'assistant'].includes(m.role) || typeof m.content !== 'string')) return false;
  if (payload.tools || payload.tool_choice || payload.stream) return false;
  if (!type || type === 'text') return true;
  if (name === 'groq' || name === 'gemini') return ['json_object', 'json_schema'].includes(type);
  // New model capabilities must be explicitly attested before structured routing.
  const capabilities = String(process.env[name.toUpperCase() + '_CAPABILITIES'] || '').split(',').map(x => x.trim());
  return ['json_object', 'json_schema'].includes(type) && capabilities.includes(type);
}

async function routeProvider(payload) {
  const timeout = Number(process.env.AI_REQUEST_DEADLINE_MS || 60000);
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 300000) throw new Error('Invalid AI request deadline');
  const controller = new AbortController();
  const signal = payload.signal ? AbortSignal.any([controller.signal, payload.signal]) : controller.signal;
  const deadlineError = () => Object.assign(new Error('AI request deadline exceeded'), { status: 408, code: 'request_timeout' });
  const timer = setTimeout(() => controller.abort(), timeout);
  let reason = null;
  let lastError;
  try {
    for (const name of priority()) {
      if (signal.aborted) throw deadlineError();
      const entry = registry.getProvider(name);
      if (!entry.configured() || !supports(name, payload)) {
        reason ||= name.toUpperCase() + (!entry.configured() ? '_NOT_CONFIGURED' : '_UNSUPPORTED_REQUEST');
        continue;
      }
      const request = name === 'gemini' ? geminiPayload(payload, reason ? { fallbackReason: reason } : {}) : { ...payload };
      Object.defineProperty(request, 'signal', { value: signal, enumerable: false });
      let abort;
      try {
        const response = await Promise.race([
          new Promise((_, reject) => {
            abort = () => reject(deadlineError());
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
          }),
          Promise.resolve().then(() => entry.adapter.chat(request))
        ]);
        if (signal.aborted) throw deadlineError();
        const choice = response?.choices?.[0];
        const content = choice?.message?.content;
        let valid = typeof content === 'string' && Boolean(content.trim()) &&
          (!choice.finish_reason || choice.finish_reason === 'stop');
        if (valid && ['json_object', 'json_schema'].includes(request.response_format?.type)) {
          try { const parsed = JSON.parse(content); valid = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
            if (valid && request.response_format.type === 'json_schema') valid = matchesSchema(parsed, request.response_format.json_schema?.schema); }
          catch { valid = false; }
        }
        if (!valid) { console.warn('[AI_ROUTER_EVENT]', JSON.stringify({provider:name,category:'invalid_output',format:request.response_format?.type || 'text'})); }
        if (!valid) throw Object.assign(new Error('Invalid provider output'), { status: 502 });
        return { ...response, _provider: name, _fallbackReason: reason };
      } catch (error) {
        if (signal.aborted) throw deadlineError();
        console.warn('[AI_ROUTER_EVENT]', JSON.stringify({provider:name,category:'provider_error',status:Number(error?.status || error?.statusCode || 0) || null,retryable:isRetryableProviderError(error)}));
        if (!isRetryableProviderError(error)) throw error;
        lastError = error;
        reason = fallbackReason(error);
      } finally {
        if (abort) signal.removeEventListener('abort', abort);
      }
    }
    throw lastError || Object.assign(new Error('No configured compatible AI provider'), { code: 'PROVIDER_NOT_CONFIGURED' });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  routeProvider,
  setProvider,
  isRetryableProviderError,
  fallbackReason
};
