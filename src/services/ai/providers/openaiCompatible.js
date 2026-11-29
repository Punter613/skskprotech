'use strict';

// Fixed vendor endpoints; caller payload cannot override transport or credentials.
function createAdapter({ name, endpoint, keyEnv, modelEnv }) {
  function isConfigured() {
    return Boolean(process.env[keyEnv]?.trim() && process.env[modelEnv]?.trim());
  }
  async function chat(payload = {}) {
    if (!isConfigured()) throw Object.assign(new Error('Provider not configured'), { code: 'PROVIDER_NOT_CONFIGURED', provider: name });
    if (!Array.isArray(payload.messages) || !payload.messages.length) throw new Error('Messages required');
    const model = process.env[modelEnv].trim();
    const body = { model, messages: payload.messages };
    for (const field of ['temperature', 'max_tokens', 'response_format']) {
      if (payload[field] !== undefined) body[field] = payload[field];
    }
    const started = Date.now();
    const signal = payload.signal || AbortSignal.timeout(30000);
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env[keyEnv].trim() },
        body: JSON.stringify(body), signal
      });
    } catch (error) {
      throw Object.assign(new Error('Provider transport unavailable'), { status: error.name === 'TimeoutError' || error.name === 'AbortError' ? 408 : 503, provider: name });
    }
    if (!response.ok) throw Object.assign(new Error('Provider request failed'), { status: response.status, provider: name });
    const result = await response.json().catch(() => null);
    if (typeof result?.choices?.[0]?.message?.content !== 'string' || !result.choices[0].message.content.trim()) {
      throw Object.assign(new Error('Provider returned invalid output'), { status: 502, provider: name });
    }
    return { ...result, model: result.model || model, _provider: name, _latency: Date.now() - started };
  }
  return Object.freeze({ chat, isConfigured });
}
module.exports = { createAdapter };
