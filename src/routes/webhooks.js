'use strict';
const express = require('express');
const router = express.Router();
const Stripe = require('stripe');
const paymentEvidence = require('../services/payment.evidence');

// Mounted at /api/payments/webhook in api/server.js, before JSON parsing, so
// Stripe's original request bytes reach signature verification. This is the
// single webhook path. Never accept a public or development signing fallback.
router.post('/', express.raw({ type: 'application/json' }), async (req, res) => {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripeKey || !webhookSecret) {
    console.error('[Stripe Webhook] Stripe configuration missing; rejecting event');
    return res.status(503).json({ error: 'Stripe webhook not configured' });
  }

  const sig = req.headers['stripe-signature'];
  let event;
  try {
    const stripe = new Stripe(stripeKey);
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error('[Stripe Webhook] Signature verification failed:', err.message);
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  // Record-only payment evidence, deduplicated on event.id. Payment confirms a
  // commercial transaction only, never vehicle condition: no fleet, job,
  // safety, estimate, or invoice change happens here. If the record cannot be
  // written the event is refused (503) so Stripe retries it.
  try {
    const recorded = await paymentEvidence.recordStripeEvent(event, req.body);
    return res.status(200).json({ received: true, duplicate: recorded.duplicate });
  } catch (err) {
    const status = err.statusCode === 400 ? 400 : 503;
    console.error('[Stripe Webhook] Event not recorded:', err.code || 'UNKNOWN');
    return res.status(status).json({ error: status === 400 ? 'Invalid webhook event' : 'Payment evidence unavailable' });
  }
});

module.exports = router;
