// src/core/learning/guard.catch.recorder.js
// Bridges the deterministic completed-work-guard to the mechanic feedback
// loop. A guard catch is a claim, not verified fact - this records it as
// pending, and only recordVerification(id, true, ...) turns it into a
// real AI_HALLUCINATED-weighted training example via
// mechanic.feedback.loop.js. A false-positive verification stays logged
// for guard-tuning visibility but never reaches the training data.

//
// Tenant scope (SEC-02 / D-13): guard_catches has no shop column and this
// change adds no migration, so the owning shop is stamped inside the
// `vehicle` jsonb under GUARD_CATCH_SHOP_KEY (server-side, never from the
// client) and every read/verify filters on it. Rows written before this
// stamp existed carry no shop and are unreachable through the API.

const db = require('../../db');

const GUARD_CATCH_SHOP_KEY = '_skskShopId';
const MAX_LIST_LIMIT = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeShopId(shopId) {
  return typeof shopId === 'string' ? shopId.trim() : '';
}

function notFound() {
  const error = new Error('Guard catch not found');
  error.code = 'GUARD_CATCH_NOT_FOUND';
  return error;
}

// Drop the internal tenant stamp (and any client-supplied lookalike) from a
// vehicle object before it is stored, returned, or fed to training.
function stripShopStamp(vehicle) {
  if (!vehicle || typeof vehicle !== 'object' || Array.isArray(vehicle)) return vehicle || {};
  const { [GUARD_CATCH_SHOP_KEY]: _ignored, ...rest } = vehicle;
  return rest;
}

function publicGuardCatch(row) {
  if (!row) return row;
  return { ...row, vehicle: stripShopStamp(row.vehicle) };
}

async function recordGuardCatch({ requestId, route, vehicle, completedWork, removedItems, primaryCauseFlagged, model, shopId }) {
  const supabase = db.supabase;
  if (!supabase) {
    console.log('[GuardCatchRecorder] Supabase not configured - guard catch logged to console only, not queued for verification.');
    return null;
  }
  const ownerShopId = normalizeShopId(shopId);
  if (!ownerShopId) {
    console.warn('[GuardCatchRecorder] no authenticated shop - guard catch not queued (fail closed).');
    return null;
  }

  try {
    const { data, error } = await supabase
      .from('guard_catches')
      .insert({
        request_id: requestId || null,
        route,
        vehicle: { ...stripShopStamp(vehicle), [GUARD_CATCH_SHOP_KEY]: ownerShopId },
        completed_work: completedWork || [],
        removed_items: removedItems || [],
        primary_cause_flagged: !!primaryCauseFlagged,
        model: model || null
      })
      .select()
      .single();

    if (error) {
      console.warn('[GuardCatchRecorder] insert failed (non-fatal):', error.message);
      return null;
    }
    return publicGuardCatch(data);
  } catch (err) {
    console.warn('[GuardCatchRecorder] insert threw (non-fatal):', err.message);
    return null;
  }
}

async function listPendingGuardCatches(shopId, limit = 50) {
  const supabase = db.supabase;
  const ownerShopId = normalizeShopId(shopId);
  if (!supabase || !ownerShopId) return [];
  const boundedLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), MAX_LIST_LIMIT);
  const { data, error } = await supabase
    .from('guard_catches')
    .select('*')
    .eq(`vehicle->>${GUARD_CATCH_SHOP_KEY}`, ownerShopId)
    .is('verified', null)
    .order('created_at', { ascending: false })
    .limit(boundedLimit);

  if (error) {
    console.warn('[GuardCatchRecorder] list failed:', error.message);
    return [];
  }
  return (data || []).map(publicGuardCatch);
}

// correct=true: mechanic confirms the AI really was about to re-recommend
// completed work - this is a real hallucination catch, feed it into the
// learning loop as a weighted training example.
// correct=false: false positive (e.g. mechanic wants the prior repair
// re-inspected because it actually failed) - stays logged, never trains.
//
// A catch owned by another shop (or with no shop stamp, or a malformed id)
// is reported exactly like a missing one (GUARD_CATCH_NOT_FOUND -> 404) so
// the endpoint is not an existence oracle across tenants.
async function recordVerification(id, correct, { mechanicId, note, feedbackLoop, shopId } = {}) {
  const ownerShopId = normalizeShopId(shopId);
  if (!ownerShopId) throw notFound();
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw notFound();
  const supabase = db.supabase;
  if (!supabase) throw new Error('Supabase is not configured - cannot verify a guard catch without persistence.');

  const { data: caught, error: fetchErr } = await supabase
    .from('guard_catches')
    .select('*')
    .eq('id', id)
    .eq(`vehicle->>${GUARD_CATCH_SHOP_KEY}`, ownerShopId)
    .maybeSingle();

  if (fetchErr) throw new Error(`Lookup failed: ${fetchErr.message}`);
  if (!caught || normalizeShopId(caught.vehicle?.[GUARD_CATCH_SHOP_KEY]) !== ownerShopId) throw notFound();

  const { data: updated, error: updateErr } = await supabase
    .from('guard_catches')
    .update({
      verified: !!correct,
      verified_by: mechanicId || null,
      verified_note: note || null,
      verified_at: new Date().toISOString()
    })
    .eq('id', id)
    .eq(`vehicle->>${GUARD_CATCH_SHOP_KEY}`, ownerShopId)
    .select()
    .single();

  if (updateErr) throw new Error(`Update failed: ${updateErr.message}`);
  if (!updated) throw notFound();

  let trainingExample = null;
  if (correct && feedbackLoop) {
    trainingExample = await feedbackLoop.recordRepairOutcome({
      requestId: caught.request_id,
      vehicle: stripShopStamp(caught.vehicle),
      aiRecommendation: { removedItems: caught.removed_items, primaryCauseFlagged: caught.primary_cause_flagged },
      mechanicAssessment: { aiWrong: caught.removed_items },
      mechanicId,
      shopId: ownerShopId,
      metadata: { source: 'completed_work_guard_verified' }
    });
  }

  return { guardCatch: publicGuardCatch(updated), trainingExample };
}

module.exports = { recordGuardCatch, listPendingGuardCatches, recordVerification, GUARD_CATCH_SHOP_KEY };
