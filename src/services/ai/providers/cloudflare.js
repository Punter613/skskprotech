'use strict';
const { createAdapter } = require('./openaiCompatible');
function accountId() {
  return String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
}
function isConfigured() {
  return /^[a-f0-9]{32}$/i.test(accountId()) &&
    Boolean(process.env.CLOUDFLARE_API_TOKEN?.trim() && process.env.CLOUDFLARE_MODEL?.trim());
}
async function chat(payload) {
  if (!isConfigured()) throw Object.assign(new Error('Provider not configured'), { code: 'PROVIDER_NOT_CONFIGURED', provider: 'cloudflare' });
  return createAdapter({
    name: 'cloudflare',
    endpoint: 'https://api.cloudflare.com/client/v4/accounts/' + accountId() + '/ai/v1/chat/completions',
    keyEnv: 'CLOUDFLARE_API_TOKEN',
    modelEnv: 'CLOUDFLARE_MODEL'
  }).chat(payload);
}
module.exports = { chat, isConfigured };
