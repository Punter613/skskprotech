# Payment evidence and money boundaries

Owner ruling B (Brian, 2026-12-24): Stripe webhook events are **append-only, record-only payment evidence**. No payment changes a job, a safety hold or release, a vehicle or fleet row, an estimate, an invoice, or any other money record.

## Webhook

- Single path: `POST /api/payments/webhook`. The doubled `/api/payments/webhook/webhook` path is retired and returns 404.
- The router is required directly in `api/server.js`, before JSON parsing. A load failure stops boot instead of silently dropping the route.
- Signature verified on the raw bytes with `STRIPE_WEBHOOK_SECRET`. Missing Stripe config: 503. Bad signature: 400.
- A verified event is inserted once into `public.stripe_events`, keyed by `event.id`:
  - first delivery: 200 `{ received: true, duplicate: false }`
  - repeat delivery (unique violation 23505): 200 `{ received: true, duplicate: true }`, nothing written
  - store missing or write failed: 503, so Stripe retries; never acknowledged unrecorded
  - verified event without a usable `evt_` id: 400, nothing written
- Stored: event id, type, livemode, Stripe created time, object type and id, amount in Stripe minor units (exact integer or null), currency, SHA-256 of the raw body, received time. Not stored: the payload, metadata, customer details.

## Stripe configuration (2026-12-24)

- Test-mode account: 0 webhook endpoints registered (Brian's read-only check). Register `https://<backend host>/api/payments/webhook` only after the migration below is applied; until then every verified event is refused 503.
- Live-mode configuration: unverified (connection is test-mode only).

## Deploy order

1. Apply `supabase/migrations/20261224120000_stripe_events.sql` (mirror `db/migrations/015_stripe_events.sql`). Repo file only; owner's explicit go required.
2. Verify with the read-only SQL below.
3. Deploy code. 4. Register the endpoint in Stripe.

## Read-only verification SQL

Uniqueness that money and outcome integrity rely on, as the repo declares it (`007`, `009`) and the new table:

```sql
-- Unique and primary-key constraints actually present on live
select conrelid::regclass as table_name, conname, contype, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid in ('public.service_jobs'::regclass, 'public.job_outcome_events'::regclass)
  and contype in ('p', 'u')
order by 1, 2;

-- Duplicates that would make those constraints impossible (expect 0 rows each)
select job_id, count(*) from public.service_jobs group by job_id having count(*) > 1;
select fingerprint, count(*) from public.job_outcome_events group by fingerprint having count(*) > 1;

-- After applying stripe_events: key, grants, RLS, append-only trigger
select pg_get_constraintdef(oid) from pg_constraint
where conrelid = 'public.stripe_events'::regclass and contype = 'p';
select grantee, privilege_type from information_schema.role_table_grants
where table_schema = 'public' and table_name = 'stripe_events' order by 1, 2;
select relrowsecurity from pg_class where oid = 'public.stripe_events'::regclass;
select tgname, pg_get_triggerdef(oid) from pg_trigger
where tgrelid = 'public.stripe_events'::regclass and not tgisinternal;
```

Expected: `service_jobs` has unique `job_id`; `job_outcome_events` has unique `fingerprint`; `stripe_events` has primary key `event_id`, grants only SELECT and INSERT to `service_role`, RLS on, and the `stripe_events_append_only` trigger on UPDATE or DELETE.

## Money types

- Authorized estimate, work order and final invoice amounts are exact cents (BigInt codec, `src/services/authorized.money.js`); never rounded or defaulted.
- Labor cost in `src/knowledge/labor.matrix.js` is computed in integer cents (hours in tenths times rate in cents, rounded half up once).
- Removed: unused `toFloat2` helper.
- Not changed: `src/core/economic/economic.engine.js` repair-vs-wait projections use float math. They are estimates, never billed, and never feed an authorized price.
- Work order `summaryMoney` keeps its legacy read-only rounding only for malformed historical fields; valid cents are never re-rounded.
