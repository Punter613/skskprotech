-- Service-role grant alignment (activation finding, Brian, Dec 27 2026).
-- Supabase default privileges give service_role ALL on every new public
-- table, so a migration's "grant select, insert ... to service_role" adds
-- nothing and removes nothing. Row triggers block UPDATE/DELETE on the
-- append-only tables, but TRUNCATE skips row triggers. Revoke what the API
-- never uses so the grants match each table's intent:
--   stripe_events, shop_clearance_code_events: SELECT, INSERT only.
--   shop_clearance_codes: SELECT, INSERT, UPDATE only (no delete; reset updates).
-- Idempotent: production already received these revokes off-file during
-- activation (Dec 27 2026), so applying this there changes nothing.
-- Repository file only: applying it to any Supabase project needs the
-- owner's explicit go.
revoke update, delete, truncate, references, trigger on table public.stripe_events from service_role;
revoke update, delete, truncate, references, trigger on table public.shop_clearance_code_events from service_role;
revoke delete, truncate, references, trigger on table public.shop_clearance_codes from service_role;
