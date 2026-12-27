#!/usr/bin/env bash
# Fresh synthetic socket-only cluster; no external DB or credentials.
set -euo pipefail
umask 077
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
bin="${PG_BIN:-$(pg_config --bindir)}"
share="${PG_SHARE:-$(pg_config --sharedir)}"
test -x "$bin/initdb" && test -x "$bin/pg_ctl" && test -x "$bin/psql" && test -f "$share/postgres.bki"
tmp="$(mktemp -d /tmp/sksk-clearance-pg.XXXXXXXX)"
socket="$tmp/socket"
mkdir -m 700 "$socket"
run_pg() { local command="$1"; shift; env -i HOME="$tmp" PATH=/usr/bin:/bin LANG=C.UTF-8 "$bin/$command" "$@"; }
cleanup() { if test -f "$tmp/data/postmaster.pid"; then run_pg pg_ctl -D "$tmp/data" -m immediate -w stop >/dev/null 2>&1 || true; fi; rm -rf -- "$tmp"; }
trap cleanup EXIT
run_pg initdb -D "$tmp/data" -L "$share" -U postgres -A trust --no-locale -E UTF8 > "$tmp/init.log"
run_pg pg_ctl -D "$tmp/data" -l "$tmp/server.log" -o "-c listen_addresses='' -c unix_socket_directories='$socket' -p 55433 -c shared_buffers=32MB -c max_connections=12" -w start >/dev/null
sql() { run_pg psql -X -v ON_ERROR_STOP=1 -h "$socket" -p 55433 -U postgres -d postgres "$@"; }
sql <<'SQL'
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create function auth.role() returns text language sql stable as $$ select current_user::text $$;
grant usage on schema auth to service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
SQL
sql -f "$root/db/migrations/007_service_job_lifecycle.sql"
sql -f "$root/supabase/migrations/20260930040500_tenant_scope_service_jobs.sql"
sql -f "$root/db/migrations/014_shop_clearance_codes.sql"
sql -f "$root/db/migrations/016_shop_clearance_code_events.sql"
sql -f "$root/db/migrations/018_service_jobs_vin_canon.sql"
sql -c 'grant select,insert,update on public.service_jobs to service_role;'
sql -f "$root/db/migrations/019_atomic_clearance.sql"
sql -f "$root/db/migrations/019_atomic_clearance.sql"
sql -f "$root/tests/sql/atomic_clearance.sql"
# Two independent transactions race on one exact revision and code version.
sql -c "begin; set role service_role; select public.commit_safety_hold_clearance_v1('shop-a','race-a',2,(select updated_at from public.shop_clearance_codes where shop_id='shop-a'),fixture.record('00000000-0000-4000-8000-000000000011')); select pg_sleep(1); commit;" > "$tmp/first.log" 2>&1 &
first=$!
sleep .15
set +e
sql -c "set role service_role; select public.commit_safety_hold_clearance_v1('shop-a','race-a',2,(select updated_at from public.shop_clearance_codes where shop_id='shop-a'),fixture.record('00000000-0000-4000-8000-000000000012'));" > "$tmp/second.log" 2>&1
second_status=$?
wait "$first"; first_status=$?
set -e
if test "$first_status" -eq 0 && test "$second_status" -ne 0; then grep -q JOB_REVISION_CONFLICT "$tmp/second.log"
elif test "$second_status" -eq 0 && test "$first_status" -ne 0; then grep -q JOB_REVISION_CONFLICT "$tmp/first.log"
else cat "$tmp/first.log" "$tmp/second.log"; exit 1; fi
sql <<'SQL'
do $$ begin
 if (select count(*) from public.shop_clearance_code_events where job_id='race-a' and event_type='HOLD_CLEARED')<>1
 or not exists(select 1 from public.service_jobs where job_id='race-a' and payload->>'revision'='3' and jsonb_array_length(payload->'safetyClearances')=1)
 then raise exception 'race did not commit exactly one clearance'; end if;
end $$;
select 'PASS: concurrent clearance — one commit, one conflict';
SQL
# Reset first: the clear caller has verified the old version and waits on
# the shop row while a different session commits the reset. It must reject.
old_version="$(sql -Atc "select updated_at from public.shop_clearance_codes where shop_id='shop-a'")"
sql -c "begin; set role service_role; select public.commit_clearance_code_event_v1('shop-a','$old_version',fixture.code_fields(),'00000000-0000-4000-8000-000000000021','RESET','owner-1'); select pg_sleep(1); commit;" > "$tmp/reset.log" 2>&1 &
reset_pid=$!
sleep .15
set +e
sql -c "set role service_role; select public.commit_safety_hold_clearance_v1('shop-a','reset-race',2,'$old_version',fixture.record('00000000-0000-4000-8000-000000000022'));" > "$tmp/reset-clear.log" 2>&1
clear_status=$?
wait "$reset_pid"; reset_status=$?
set -e
test "$reset_status" -eq 0 && test "$clear_status" -ne 0
grep -q CLEARANCE_CODE_CONFLICT "$tmp/reset-clear.log"
sql <<'SQL'
do $$ begin
 if not exists(select 1 from public.service_jobs where job_id='reset-race' and payload->>'revision'='2' and jsonb_array_length(payload->'safetyClearances')=0)
 or exists(select 1 from public.shop_clearance_code_events where job_id='reset-race') then
 raise exception 'stale credential clearance was stored'; end if;
end $$;
select 'PASS: concurrent reset invalidates previously verified credential';
SQL
