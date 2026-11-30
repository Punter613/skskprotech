'use strict';
const groq = require('./providers/groq');
const gemini = require('./providers/gemini');
const { createAdapter } = require('./providers/openaiCompatible');
function compatible(name, endpoint, keyEnv, modelEnv) {
  const adapter = createAdapter({ name, endpoint, keyEnv, modelEnv });
  return Object.freeze({ adapter, configured: adapter.isConfigured });
}
const cloudflare = require('./providers/cloudflare');
const registry = Object.freeze({
  cloudflare: Object.freeze({ adapter: cloudflare, configured: cloudflare.isConfigured }),
  groq: Object.freeze({ adapter: groq, configured: () => Boolean(process.env.GROQ_API_KEY) }),
  gemini: Object.freeze({ adapter: gemini, configured: () => gemini.isConfigured() }),
  cerebras: compatible('cerebras', 'https://api.cerebras.ai/v1/chat/completions', 'CEREBRAS_API_KEY', 'CEREBRAS_MODEL'),
  mistral: compatible('mistral', 'https://api.mistral.ai/v1/chat/completions', 'MISTRAL_API_KEY', 'MISTRAL_MODEL'),
  openai: compatible('openai', 'https://api.openai.com/v1/chat/completions', 'OPENAI_API_KEY', 'OPENAI_MODEL')
});
function getProvider(name) {
  return Object.hasOwn(registry, name) ? registry[name] : null;
}
function providerNames() {
  return Object.keys(registry);
}
module.exports = { getProvider, providerNames };
