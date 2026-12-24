-- Audited DO NOT DRIVE hold clearance (owner ruling, Brian, Dec 23 2026).
-- One clearance code per shop, stored only as a salted scrypt hash. The API
-- reaches it through the service role; anon and authenticated get nothing.
-- Repository file only: applying it to any Supabase project needs the
-- owner's explicit go.
create table if not exists public.shop_clearance_codes (
  shop_id text primary key check (length(trim(shop_id)) between 3 and 128),
  code_hash text not null check (code_hash ~ '^[0-9a-f]{128}$'),
  salt text not null check (salt ~ '^[0-9a-f]{32}$'),
  holder text not null check (length(trim(holder)) between 1 and 80),
  failed_attempts integer not null default 0 check (failed_attempts >= 0),
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.shop_clearance_codes enable row level security;
revoke all on table public.shop_clearance_codes from public, anon, authenticated;
grant select, insert, update on table public.shop_clearance_codes to service_role;

comment on table public.shop_clearance_codes is
  'Hashed per-shop clearance code for audited DO NOT DRIVE hold clearance. Never plaintext; no delete grant; no reset path.';

-- VIN-bound hold lookup: the API reads one shop''s jobs for one VIN.
create index if not exists service_jobs_shop_payload_vin_idx
  on public.service_jobs ((payload->>'shopId'), vehicle_vin);
