'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');

const { recordStripeEvent, buildEventRecord } = require('../src/services/payment.evidence');
const webhookRouter = require('../src/routes/webhooks');
const { calculateJobLabor, laborCostFromCents } = require('../src/knowledge/labor.matrix');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261224120000_stripe_events.sql'), 'utf8');
const mirror = fs.readFileSync(path.join(__dirname, '../db/migrations/015_stripe_events.sql'), 'utf8');

// A store that behaves like the stripe_events primary key: a second insert of
// the same event_id is a unique violation (23505).
function fakeStore() {
  const rows = new Map();
  const touched = [];
  return {
    rows, touched,
    from(table) {
      touched.push(table);
      return {
        async insert(row) {
          if (rows.has(row.event_id)) return { error: { code: '23505', message: 'duplicate key' } };
          rows.set(row.event_id, row);
          return { error: null };
        }
      };
    }
  };
}

function signature(body, secret) {
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = crypto.createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex');
  return 't=' + timestamp + ',v1=' + digest;
}

async function withWebhook(store, run) {
  const db = require('../src/db');
  const priorDb = db.supabase;
  const priorKey = process.env.STRIPE_SECRET_KEY;
  const priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  db.supabase = store;
  process.env.STRIPE_SECRET_KEY = 'sk_test_123';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
  const app = express();
  app.use('/api/payments/webhook', express.raw({ type: 'application/json' }), webhookRouter);
  app.use(express.json());
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    await run(async (route, body) => fetch(base + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature(body, 'whsec_test') },
      body
    }));
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.supabase = priorDb;
    if (priorKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = priorKey;
    if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
  }
}

const event = {
  id: 'evt_1Abc', object: 'event', type: 'checkout.session.completed', livemode: false, created: 1766563200,
  data: { object: { id: 'cs_test_1', object: 'checkout.session', amount_total: 12999, currency: 'USD',
    metadata: { tenant_id: 'shop_a', job_id: 'job_1' } } }
};

test('a repeated delivery of the same event.id records once and acknowledges both', async () => {
  const store = fakeStore();
  const body = JSON.stringify(event);
  await withWebhook(store, async post => {
    const first = await post('/api/payments/webhook', body);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { received: true, duplicate: false });
    const second = await post('/api/payments/webhook', body);
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { received: true, duplicate: true });
  });
  assert.equal(store.rows.size, 1);
  assert.deepEqual([...new Set(store.touched)], ['stripe_events']);
});

test('the doubled /webhook/webhook path is retired', async () => {
  const store = fakeStore();
  await withWebhook(store, async post => {
    const response = await post('/api/payments/webhook/webhook', JSON.stringify(event));
    assert.equal(response.status, 404);
  });
  assert.equal(store.rows.size, 0);
});

test('a store failure or missing store refuses the event (503) so Stripe retries', async () => {
  for (const store of [
    null,
    { from() { return { async insert() { return { error: { code: '42P01', message: 'relation does not exist' } }; } }; } },
    { from() { return { async insert() { throw new Error('network'); } }; } }
  ]) {
    await withWebhook(store, async post => {
      const response = await post('/api/payments/webhook', JSON.stringify(event));
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: 'Payment evidence unavailable' });
    });
  }
});

test('a verified event without a usable id is refused (400) and nothing is written', async () => {
  const store = fakeStore();
  await withWebhook(store, async post => {
    const response = await post('/api/payments/webhook', JSON.stringify({ ...event, id: 'not-an-event' }));
    assert.equal(response.status, 400);
  });
  assert.equal(store.rows.size, 0);
  assert.equal(store.touched.length, 0);
});

test('the record keeps Stripe minor units exact and stores a body hash, not the payload', () => {
  const raw = Buffer.from(JSON.stringify(event));
  const row = buildEventRecord(event, raw);
  assert.equal(row.amount_minor, 12999);
  assert.equal(row.currency, 'usd');
  assert.equal(row.livemode, false);
  assert.equal(row.object_id, 'cs_test_1');
  assert.equal(row.payload_sha256, crypto.createHash('sha256').update(raw).digest('hex'));
  assert.equal(JSON.stringify(row).includes('shop_a'), false);
  assert.equal(JSON.stringify(row).includes('job_1'), false);
  for (const amount of [129.99, -1, '12999', Number.MAX_SAFE_INTEGER + 1]) {
    const odd = buildEventRecord({ ...event, data: { object: { ...event.data.object, amount_total: amount } } }, raw);
    assert.equal(odd.amount_minor, null, String(amount));
    assert.equal(odd.currency, null);
  }
});

test('recordStripeEvent reports duplicates without throwing', async () => {
  const store = fakeStore();
  assert.deepEqual(await recordStripeEvent(event, '{}', store), { eventId: 'evt_1Abc', duplicate: false });
  assert.deepEqual(await recordStripeEvent(event, '{}', store), { eventId: 'evt_1Abc', duplicate: true });
});

test('stripe_events migration is append-only, service-role only, minor units, and mirrored', () => {
  assert.equal(mirror, migration);
  assert.match(migration, /event_id text primary key/);
  assert.match(migration, /amount_minor bigint/);
  assert.doesNotMatch(migration, /\b(numeric|decimal|real|double precision|float[48]?)\b/i);
  assert.match(migration, /enable row level security/);
  assert.match(migration, /revoke all on table public\.stripe_events from public, anon, authenticated;/);
  assert.match(migration, /grant select, insert on table public\.stripe_events to service_role;/);
  assert.doesNotMatch(migration, /grant[^;]*\b(update|delete)\b[^;]*stripe_events/i);
  assert.match(migration, /before update or delete on public\.stripe_events/);
  assert.match(migration, /set search_path = ''/);
});

test('labor cost is computed in integer cents', () => {
  assert.equal(laborCostFromCents(13, 129.99), 168.99); // float math gives 168.98700000000002
  assert.equal(laborCostFromCents(15, 65), 97.5);
  assert.equal(laborCostFromCents(-1, 65), 0);
  assert.equal(calculateJobLabor('no-such-key', 65).cost, 97.5);
});
