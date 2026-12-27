-- Clearance code audit log (owner rulings 3 and 6, Brian, Dec 26 2026; Stride I1).
-- One row per clearance-code event: set, change, reset, failed attempt,
-- lockout, and hold clearance. Records who (the signed-in user) and when.
-- Never the code, its hash or its salt. Append-only: no update or delete for
-- any role, enforced by grants and a trigger. The API reaches it through the
-- service role; anon and authenticated get nothing.
-- Repository file only: applying it to any Supabase project needs the
-- owner's explicit go, and it must be applied before the I1 code deploys.
create table if not exists public.shop_clearance_code_events (
  event_id uuid primary key,
  shop_id text not null check (length(trim(shop_id)) between 3 and 128),
  event_type text not null check (event_type in ('SET', 'CHANGE', 'RESET', 'FAILED_ATTEMPT', 'LOCKOUT', 'HOLD_CLEARED')),
  actor_user_id text check (actor_user_id is null or length(actor_user_id) between 1 and 128),
  job_id text check (job_id is null or length(job_id) between 1 and 128),
  occurred_at timestamptz not null default now()
);

alter table public.shop_clearance_code_events enable row level security;
revoke all on table public.shop_clearance_code_events from public, anon, authenticated;
grant select, insert on table public.shop_clearance_code_events to service_role;

create or replace function public.shop_clearance_code_events_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'shop_clearance_code_events is append-only' using errcode = '42501';
end;
$$;

revoke all on function public.shop_clearance_code_events_append_only() from public, anon, authenticated;

drop trigger if exists shop_clearance_code_events_append_only on public.shop_clearance_code_events;
create trigger shop_clearance_code_events_append_only
  before update or delete on public.shop_clearance_code_events
  for each row execute function public.shop_clearance_code_events_append_only();

create index if not exists shop_clearance_code_events_shop_time_idx
  on public.shop_clearance_code_events (shop_id, occurred_at);

comment on table public.shop_clearance_code_events is
  'Append-only audit of clearance-code set/change/reset, failed attempts, lockouts and hold clearances. Actor user and time only; never the code, hash or salt.';
