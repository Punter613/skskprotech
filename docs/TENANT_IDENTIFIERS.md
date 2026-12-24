# Tenant and shop identifiers (PR-B, Dec 23 2026)

Canonical type: **TEXT**, preserved verbatim. Shop identifiers are opaque server-resolved strings
(`preview_shop_221`, `shop_key_1`), not UUIDs. Converging other columns to this type is a later PR.

## Inventory

| Where | Type | Source of the value | Used by code |
| --- | --- | --- | --- |
| `service_jobs.payload->>'shopId'` | text in JSONB | `req.shopId` from a shop-key binding or Supabase `app_metadata.shop_id` / `tenant_id` | Yes: every job read/write ownership check, outcome RPC |
| `service_jobs.shop_id` | text (repo migration `20260930040500`; **absent on the live database** per Brian's read-only check, Dec 23 2026) | Same server-resolved owner; written on every save from PR-B | Written from PR-B; reads still check the payload |
| `shop_clearance_codes.shop_id` | text PK (migration `20261224000000`, not applied) | `req.shopId` | Hold clearance (#398) |
| `job_outcome_events` RPC `p_shop_id` | text, `^[a-zA-Z0-9_-]{3,128}$` | `req.shopId` | Outcome events |
| `fleet_vehicles.tenant_id` | text NOT NULL (`002_fleet_vehicles.sql`) | `x-tenant-id` header via fleet routes | Fleet |
| `jobs.tenant_id` | uuid (live database only; no repo migration) | Unknown, legacy table | **Not referenced by application code** |
| `tenants.id` / `tenants.subdomain` | uuid / text (live database only) | Unknown, legacy table | **Not referenced**; no stored shop id matches either (Brian's check) |

Drift to resolve later: `jobs.tenant_id` (uuid) and `tenants.id` (uuid) cannot join to any text shop id in use.
Ownership never comes from request input: from PR-B, `buildNewJob` ignores a caller-supplied `shopId`.

## Deploy order (owner decision)
1. Apply `supabase/migrations/20260930040500_tenant_scope_service_jobs.sql` (adds `shop_id`, backfills only nonblank
   `payload.shopId` verbatim, leaves the rest NULL, adds the index). No default shop, no FK, no NOT NULL.
2. Then deploy code from PR-B. Code that writes `shop_id` against a database without the column fails closed
   (`PERSISTENCE_WRITE_FAILED`).

## Provenance of unowned rows (read-only, for the owner's database lane)
Brian's read-only count (Dec 23 2026): 1,080 jobs; 142 owned (`preview_shop_221` 114, `shop_key_1` 28);
361 blank; 577 missing.

What the code says about how each kind is written:
- **Blank (`""`)**: `buildNewJob` stored `shopId: ''` whenever the caller had no shop, which only happens with
  authentication off (`NODE_ENV=test` + `SKSK_SKIP_AUTH=true`) or older builds before tenant binding. Authenticated
  requests always carry a shop (shop-key binding or `app_metadata`), and Supabase sessions without a shop are refused (403).
- **Missing**: the `shopId` field was not written at all, which points to rows created before tenant binding existed.
- The guest lane (`/api/test/diagnose`) does not create jobs.

Read-only SQL to confirm per row (run only where the owner authorizes; nothing writes):

```sql
select
  case
    when payload ? 'shopId' = false then 'missing'
    when nullif(trim(payload->>'shopId'), '') is null then 'blank'
    else 'owned'
  end as ownership,
  date_trunc('week', (payload->>'createdAt')::timestamptz) as week,
  payload->'intake'->>'estimateOnly' as estimate_only,
  payload->'relationship'->>'type' as relationship,
  count(*)
from public.service_jobs
group by 1, 2, 3, 4
order by 2, 1;
```

A blank or missing row created after the date authentication became mandatory on that deployment would indicate a
shop-lane writer bug; none is known in code.
