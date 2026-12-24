'use strict';

const crypto = require('crypto');
const db = require('../db');

// Payment evidence is record-only (owner ruling B, Brian, Dec 24 2026).
// A verified Stripe event is appended once to public.stripe_events, keyed by
// Stripe's event.id. Nothing here changes a job, a safety hold, a vehicle row,
// an estimate, an invoice, or any other money record. A payment confirms a
// commercial transaction only, never vehicle condition.

const EVENT_TABLE = 'stripe_events';
const EVENT_ID = /^evt_[A-Za-z0-9_]{1,250}$/;

function fail(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function text(value, max = 255) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

// Stripe amounts are already integer minor units. Keep them exact or leave
// them out; never round, parse, or default a money value.
function minorUnits(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function buildEventRecord(event, rawBody) {
  const eventId = text(event?.id);
  if (!eventId || !EVENT_ID.test(eventId)) {
    throw fail('Verified Stripe event has no usable id.', 'STRIPE_EVENT_INVALID', 400);
  }
  const object = event?.data?.object && typeof event.data.object === 'object' ? event.data.object : {};
  const amount = minorUnits(object.amount_total) ?? minorUnits(object.amount_received) ?? minorUnits(object.amount);
  return {
    event_id: eventId,
    event_type: text(event.type, 120) || 'unknown',
    livemode: event.livemode === true,
    stripe_created: Number.isSafeInteger(event.created) ? new Date(event.created * 1000).toISOString() : null,
    object_type: text(object.object, 80),
    object_id: text(object.id),
    amount_minor: amount,
    currency: amount === null ? null : (text(object.currency, 3) || '').toLowerCase() || null,
    payload_sha256: crypto.createHash('sha256').update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''))).digest('hex')
  };
}

async function recordStripeEvent(event, rawBody, client = db.supabase) {
  const row = buildEventRecord(event, rawBody);
  if (!client) {
    throw fail('Payment evidence store not configured.', 'PAYMENT_EVIDENCE_UNAVAILABLE', 503);
  }
  let error;
  try {
    ({ error } = await client.from(EVENT_TABLE).insert(row));
  } catch (_) {
    throw fail('Payment evidence could not be recorded.', 'PAYMENT_EVIDENCE_UNAVAILABLE', 503);
  }
  if (!error) return { eventId: row.event_id, duplicate: false };
  if (error.code === '23505') return { eventId: row.event_id, duplicate: true };
  throw fail('Payment evidence could not be recorded.', 'PAYMENT_EVIDENCE_UNAVAILABLE', 503);
}

module.exports = { recordStripeEvent, buildEventRecord, EVENT_TABLE };
