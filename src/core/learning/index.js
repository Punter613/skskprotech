// src/core/learning/index.js
// Single place that wires MechanicFeedbackLoop to a storage adapter.
//
// SEC-03 / Stride G1: where persistence is required (production, Render,
// pull-request previews, SKSK_REQUIRE_PERSISTENCE=true), the feedback lane
// never falls back to the in-memory adapter. If the Supabase store is
// unavailable there, every feedback call fails with FEEDBACK_STORE_UNAVAILABLE
// (routes answer 503) instead of reporting success on data that vanishes at
// restart. This only affects the feedback lane: the server still starts, and
// diagnosis, safety and job routes do not load or depend on it.
// Local dev without Supabase keeps the in-memory adapter.

const MechanicFeedbackLoop = require('./mechanic.feedback.loop');

const ADAPTER_METHODS = Object.freeze([
  'save', 'saveQuick', 'getExamples', 'getMechanicStats', 'getBlindspots', 'markRetrained'
]);

function feedbackStoreUnavailableError() {
  const error = new Error('Feedback store unavailable');
  error.code = 'FEEDBACK_STORE_UNAVAILABLE';
  error.statusCode = 503;
  return error;
}

function createUnavailableAdapter() {
  const adapter = {};
  for (const method of ADAPTER_METHODS) {
    adapter[method] = async () => { throw feedbackStoreUnavailableError(); };
  }
  return Object.freeze(adapter);
}

function persistenceRequired(env, db) {
  if (db && typeof db.supabaseConfigRequired === 'function') return db.supabaseConfigRequired(env);
  return env.NODE_ENV === 'production'
    || env.SKSK_REQUIRE_PERSISTENCE === 'true'
    || env.RENDER === 'true'
    || env.IS_PULL_REQUEST === 'true';
}

// Pure selection, exported for tests. Returns { adapter, mode }.
// mode: 'supabase' | 'unavailable' | 'memory'
function selectFeedbackAdapter({
  env = process.env,
  loadSupabaseAdapter = () => new (require('./feedback.supabase.adapter'))(),
  loadMemoryAdapter = () => new (require('./feedback.memory.adapter'))(),
  db = (() => { try { return require('../../db'); } catch (_) { return null; } })()
} = {}) {
  try {
    return { adapter: loadSupabaseAdapter(), mode: 'supabase' };
  } catch (_) {
    if (persistenceRequired(env, db)) {
      return { adapter: createUnavailableAdapter(), mode: 'unavailable' };
    }
    return { adapter: loadMemoryAdapter(), mode: 'memory' };
  }
}

const selected = selectFeedbackAdapter();
const usingSupabase = selected.mode === 'supabase';

if (selected.mode === 'supabase') {
  console.log('[Learning] Feedback loop backed by Supabase (persistent)');
} else if (selected.mode === 'unavailable') {
  console.error('[Learning] Feedback store unavailable where persistence is required; feedback lane fails closed (FEEDBACK_STORE_UNAVAILABLE). Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
} else {
  console.warn('[Learning] Supabase not configured (dev); feedback loop uses the IN-MEMORY adapter and will NOT survive a restart. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to persist.');
}

const feedbackLoop = new MechanicFeedbackLoop(selected.adapter);

module.exports = {
  feedbackLoop,
  usingSupabase,
  feedbackStoreMode: selected.mode,
  selectFeedbackAdapter,
  createUnavailableAdapter,
  FEEDBACK_STORE_UNAVAILABLE: 'FEEDBACK_STORE_UNAVAILABLE'
};
