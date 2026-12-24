-- Record-only Stripe payment evidence (owner ruling B, Brian, Dec 24 2026).
-- One row per verified Stripe event, keyed by Stripe's event.id so a repeat
-- delivery is a no-op. Append-only: no update or delete for any role, enforced
-- by grants and a trigger. Payment never changes job, safety, vehicle,
-- estimate or invoice state. Amounts are Stripe minor units (bigint), never
-- floats. Repository file only: applying it to any Supabase project needs the
-- owner's explicit go.
create table if not exists public.stripe_events (
  event_id text primary key check (event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'),
  event_type text not null check (length(event_type) between 1 and 120),
  livemode boolean not null,
  stripe_created timestamptz,
  object_type text,
  object_id text,
  amount_minor bigint check (amount_minor is null or amount_minor >= 0),
  currency text check (currency is null or currency ~ '^[a-z]{3}$'),
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  received_at timestamptz not null default now()
);

alter table public.stripe_events enable row level security;
revoke all on table public.stripe_events from public, anon, authenticated;
grant select, insert on table public.stripe_events to service_role;

create or replace function public.stripe_events_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'stripe_events is append-only' using errcode = '42501';
end;
$$;

revoke all on function public.stripe_events_append_only() from public, anon, authenticated;

drop trigger if exists stripe_events_append_only on public.stripe_events;
create trigger stripe_events_append_only
  before update or delete on public.stripe_events
  for each row execute function public.stripe_events_append_only();

comment on table public.stripe_events is
  'Record-only Stripe payment evidence, one row per event.id. Append-only. Never drives job, safety, vehicle, estimate or invoice changes.';
