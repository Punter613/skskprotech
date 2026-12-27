/**
 * SKSK learning/audit intelligence routes.
 *
 * Diagnostic and estimate orchestration does NOT live here. The only production
 * authority path is the persisted lifecycle:
 * Intake -> Diagnose -> Test -> Verify -> Estimate -> Authorize -> Work Order
 * -> Completed Work -> Final Invoice -> Outcome.
 *
 * These endpoints record/review learning signals only. They must never create
 * diagnostic verification or commercial truth.
 */
const express = require('express');
const router = express.Router();
const { citationSanitizerMiddleware } = require('../core/evidence/citation.sanitizer');

// B17: same citation sanitizer as diagnose, estimate, quick-ask and jobs.
router.use(citationSanitizerMiddleware);

// B8: internal/DB error text stays server-side; clients get a generic 500.
function serverError(res, error) {
  console.error('[Intelligence] request failed:', error?.code || error?.name || 'Error');
  if (error?.code === 'FEEDBACK_STORE_UNAVAILABLE') return feedbackUnavailable(res);
  return res.status(500).json({ error: 'Intelligence request failed' });
}

// SEC-03 / Stride G1: the feedback lane fails closed where persistence is
// required; never report success on feedback that was not stored.
function feedbackUnavailable(res) {
  return res.status(503).json({ error: 'Feedback store unavailable', code: 'FEEDBACK_STORE_UNAVAILABLE', persisted: false });
}

// Tenant scope (SEC-02 / D-13). Every route reads and writes only the
// authenticated caller's shop, taken from the principal requireApiAccess
// bound server-side - never from the body, query, or a header. No shop on
// the principal -> 403, fail closed. Applied per route (not router.use) so
// unknown paths under /api/intelligence still answer 404.
function callerShopId(req) {
  return typeof req.auth?.shopId === 'string' ? req.auth.shopId.trim() : '';
}

function requireShop(req, res, next) {
  const shopId = callerShopId(req);
  if (!shopId) return res.status(403).json({ error: 'Authenticated shop context is required.' });
  req.intelligenceShopId = shopId;
  return next();
}

router.post('/feedback', requireShop, async (req, res) => {
  try {
    const { repairKey } = req.body || {};
    const feedback = req.body?.feedback && typeof req.body.feedback === 'object' ? req.body.feedback : {};

    // Legacy in-memory tag (kept for backwards compat, non-fatal either way)
    try {
      const evidenceVerifier = require('../core/evidence/evidence.verifier');
      if (evidenceVerifier && typeof evidenceVerifier.recordFeedback === 'function') {
        evidenceVerifier.recordFeedback(repairKey, feedback);
      }
    } catch (e) {
      console.log(`[Feedback Proxy Tracked Log] Key: ${repairKey}, Data:`, feedback);
    }

    // Real persistent learning loop (Supabase-backed when configured)
    let stored = null;
    try {
      const { feedbackLoop, usingSupabase } = require('../core/learning');
      // shopId comes last so a client-supplied feedback.shopId can't override it.
      stored = await feedbackLoop.recordRepairOutcome({ requestId: repairKey, ...feedback, shopId: req.intelligenceShopId });
      return res.json({
        status: 'SUCCESS',
        message: 'Feedback recorded for continuous learning',
        repairKey,
        persisted: usingSupabase,
        exampleId: stored?.id || null
      });
    } catch (learningErr) {
      if (learningErr?.code === 'FEEDBACK_STORE_UNAVAILABLE') {
        console.error('[Feedback] feedback store unavailable; returning 503');
        return feedbackUnavailable(res);
      }
      console.warn('[Feedback] learning loop failed, feedback only logged legacy-side:', learningErr.message);
      return res.json({ status: 'SUCCESS', message: 'Feedback recorded (legacy log only)', repairKey, persisted: false });
    }
  } catch (error) {
    return serverError(res, error);
  }
});

// Lightweight thumbs up/down on a single AI response - high volume, low detail
router.post('/feedback/quick', requireShop, async (req, res) => {
  try {
    const { requestId, provider, model, verdict } = req.body || {};
    const clientMetadata = req.body?.metadata && typeof req.body.metadata === 'object' && !Array.isArray(req.body.metadata) ? req.body.metadata : {};
    const metadata = { ...clientMetadata, shopId: req.intelligenceShopId };
    if (!['up', 'down', 'neutral'].includes(verdict)) {
      return res.status(400).json({ error: "verdict must be 'up', 'down', or 'neutral'" });
    }
    const { feedbackLoop, usingSupabase } = require('../core/learning');
    const stored = await feedbackLoop.recordQuickFeedback({ requestId, provider, model, verdict, metadata });
    return res.json({ status: 'SUCCESS', persisted: usingSupabase, feedback: stored });
  } catch (error) {
    return serverError(res, error);
  }
});

// Where the AI keeps getting it wrong or missing things - repeat offenders by vehicle/component
router.get('/feedback/blindspots', requireShop, async (req, res) => {
  try {
    const { feedbackLoop } = require('../core/learning');
    const blindspots = await feedbackLoop.getAIBlindspots(req.intelligenceShopId);
    return res.json({ status: 'SUCCESS', count: blindspots.length, blindspots });
  } catch (error) {
    return serverError(res, error);
  }
});

// A given mechanic's accuracy track record against AI recommendations
router.get('/feedback/mechanic/:mechanicId', requireShop, async (req, res) => {
  try {
    const { feedbackLoop } = require('../core/learning');
    const insights = await feedbackLoop.getMechanicInsights(req.params.mechanicId, req.intelligenceShopId);
    return res.json({ status: 'SUCCESS', insights });
  } catch (error) {
    return serverError(res, error);
  }
});

// Pending queue: AI outputs the deterministic completed-work-guard caught
// and filtered, waiting on a mechanic to confirm the catch was real
// before it counts as a training signal.
router.get('/guard-catches', requireShop, async (req, res) => {
  try {
    const { listPendingGuardCatches } = require('../core/learning/guard.catch.recorder');
    const catches = await listPendingGuardCatches(req.intelligenceShopId, Number(req.query.limit) || 50);
    return res.json({ status: 'SUCCESS', count: catches.length, catches });
  } catch (error) {
    return serverError(res, error);
  }
});

// body: { correct: boolean, mechanicId?: string, note?: string }
// correct=true feeds the catch into the real learning loop as an
// AI_HALLUCINATED-weighted example. correct=false marks it a false
// positive - logged for guard tuning, never trains anything.
router.post('/guard-catches/:id/verify', requireShop, async (req, res) => {
  try {
    const { correct, mechanicId, note } = req.body || {};
    if (typeof correct !== 'boolean') {
      return res.status(400).json({ error: '"correct" must be true or false' });
    }
    const { recordVerification } = require('../core/learning/guard.catch.recorder');
    const { feedbackLoop } = require('../core/learning');
    const result = await recordVerification(req.params.id, correct, { mechanicId, note, feedbackLoop, shopId: req.intelligenceShopId });
    return res.json({ status: 'SUCCESS', ...result });
  } catch (error) {
    // Another shop's catch is indistinguishable from a missing one (404, not 403).
    if (error?.code === 'GUARD_CATCH_NOT_FOUND') return res.status(404).json({ error: 'Guard catch not found' });
    return serverError(res, error);
  }
});


module.exports = router;
