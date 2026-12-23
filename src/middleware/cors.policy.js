'use strict';

const cors = require('cors');

// Allow known SKSK browser clients while keeping environment-driven expansion easy.
// CORS_ORIGINS accepts a comma-separated list. CORS_ORIGIN remains supported for
// backward compatibility with the existing Render configuration.
function buildAllowedOrigins(env = process.env) {
  const defaults = [
    'https://skskprotech.pages.dev',
    'https://p613-backend.onrender.com',
    'http://localhost:3000',
    env.RENDER_EXTERNAL_URL
  ].filter(Boolean);
  const configured = [
    ...(env.CORS_ORIGINS || '').split(','),
    ...(env.CORS_ORIGIN || '').split(',')
  ].map(origin => origin.trim()).filter(Boolean);
  return new Set([...defaults, ...configured]);
}

function createOriginCheck(allowedOrigins) {
  return function isAllowedOrigin(origin) {
    if (!origin) return true;
    if (allowedOrigins.has(origin)) return true;
    try {
      const url = new URL(origin);
      const isCloudflareClient = url.protocol === 'https:' &&
        (url.hostname === 'skskprotech.pages.dev' || url.hostname.endsWith('.skskprotech.pages.dev'));
      const isSkskRenderPreview = url.protocol === 'https:' &&
        /^p613-backend-pr-\d+\.onrender\.com$/i.test(url.hostname);
      return isCloudflareClient || isSkskRenderPreview;
    } catch {
      return false;
    }
  };
}

// B14: a blocked origin is a client error. Without a statusCode the terminal
// error handler treated it as an unexpected server failure and answered 500.
function corsOriginDenied() {
  const error = new Error('Origin not allowed by CORS');
  error.statusCode = 403;
  error.code = 'CORS_ORIGIN_DENIED';
  return error;
}

function createCorsMiddleware(env = process.env) {
  const isAllowedOrigin = createOriginCheck(buildAllowedOrigins(env));
  return cors({
    origin(origin, callback) {
      if (isAllowedOrigin(origin)) return callback(null, true);
      console.warn(`[CORS] Blocked origin: ${origin}`);
      return callback(corsOriginDenied());
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-SKSK-API-Key']
  });
}

module.exports = { buildAllowedOrigins, createOriginCheck, corsOriginDenied, createCorsMiddleware };
