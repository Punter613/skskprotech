#!/usr/bin/env bash
# Real PostgreSQL regression. ALWAYS creates a fresh, private socket-only lab.
# Requires local PostgreSQL 17 binaries; never uses a Supabase URL/credential.
set -euo pipefail
umask 077
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
bin="${PG_BIN:-$(pg_config --bindir 2>/dev/null || true)}"
share="${PG_SHARE:-$(pg_config --sharedir 2>/dev/null || true)}"
lib="${PG_LAB_LIBRARY_PATH:-}"
test -x "$bin/initdb" && test -x "$bin/pg_ctl" && test -x "$bin/psql" && test -f "$share/postgres.bki"
tmp="$(mktemp -d /tmp/sksk-outcome-pg.XXXXXXXX)"
socket="$tmp/socket"
mkdir -m 700 "$socket"
port=55432
# Explicit binary argv; no caller-controlled PGHOST/PGSERVICE/etc.
run_pg() {
  local command="$1"; shift
  env -i HOME="$tmp" PATH=/usr/bin:/bin LANG=C.UTF-8 LD_LIBRARY_PATH="$lib" "$bin/$command" "$@"
}
cleanup() {
  if test -n "${rest_pid:-}"; then
    kill "$rest_pid" 2>/dev/null || true
    wait "$rest_pid" 2>/dev/null || true
  fi
  if test -f "$tmp/data/postmaster.pid"; then
    run_pg pg_ctl -D "$tmp/data" -m immediate -w stop >/dev/null 2>&1 || true
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
run_pg initdb -D "$tmp/data" -L "$share" -U postgres -A trust --no-locale -E UTF8 > "$tmp/init.log"
run_pg pg_ctl -D "$tmp/data" -l "$tmp/server.log" -o "-c listen_addresses='' -c unix_socket_directories='$socket' -p $port -c shared_buffers=32MB -c max_connections=12" -w start >/dev/null
sql() {
  local database="$1"; shift
  run_pg psql -X -v ON_ERROR_STOP=1 -h "$socket" -p "$port" -U postgres -d "$database" "$@"
}
sql postgres <<'SQL'
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role fixture_inherited_grants nologin;
create database legacy_shape;
create database current_shape;
SQL
for db in legacy_shape current_shape; do
  printf '\nTesting %s (socket-only synthetic database)\n' "$db"
  sql "$db" <<'SQL'
create schema auth;
create function auth.role() returns text language sql stable as $$ select current_user::text $$;
grant usage on schema auth to anon, authenticated, service_role;
SQL
  sql "$db" -f "$root/db/migrations/007_service_job_lifecycle.sql"
  sql "$db" -f "$root/db/migrations/009_repair_outcome_lifecycle.sql"
  if test "$db" = current_shape; then
    sql "$db" -f "$root/db/migrations/012_outcome_revision_integrity.sql"
    sql "$db" -f "$root/supabase/migrations/20260930040500_tenant_scope_service_jobs.sql"
  fi
  sql "$db" <<'SQL'
grant usage on schema public to service_role, anon, authenticated;
grant select, insert, update on public.service_jobs to service_role;
-- Reproduce the effective Supabase default ALL table grant (including
-- MAINTAIN on PostgreSQL 17+), as observed by the read-only audit.
grant all on table public.job_outcome_events to service_role;
-- Reproduce the legacy effective grants, including a direct service grant.
grant execute on function public.record_job_outcome_event(text,text,text,text,text,text,jsonb,text,jsonb,text,text,integer,text)
  to PUBLIC, anon, authenticated, service_role;
-- Reproduce Supabase-style default grants on newly created functions.
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
SQL
  sql "$db" -f "$root/db/migrations/013_outcome_rpc_boundary.sql"
  sql "$db" -f "$root/db/migrations/013_outcome_rpc_boundary.sql"
  # D27-03: execute the pre-020 defect first. No remote DB: private socket,
  # fresh synthetic database, and rollback of the entire witness.
  sql "$db" <<'SQL'
begin;
insert into public.service_jobs(job_id,status,payload) values
 ('d27-baseline','VERIFIED','{"shopId":"shop-a","status":"VERIFIED","revision":1}');
set local role service_role;
do $$
begin
  if not has_table_privilege('service_role','public.job_outcome_events','TRUNCATE') then
    raise exception 'baseline did not reproduce the audited grant';
  end if;
  perform public.record_job_outcome_event_v2('d27-baseline','shop-a',1,'REPAIR_COMPLETED',
    'verified-fixture',null,null,null,'{"completedBy":"fixture"}'::jsonb,
    null,null,null,'fixture',1,'baseline-complete');
  if not exists(select 1 from public.job_outcome_events where fingerprint='baseline-complete') then
    raise exception 'baseline witness row not present';
  end if;
  truncate table public.job_outcome_events;
  if exists(select 1 from public.job_outcome_events) then
    raise exception 'baseline truncate witness did not remove history';
  end if;
end;
$$;
rollback;
select 'PASS: D27-03 BASE reproduced (synthetic service_role TRUNCATE removed event; transaction rolled back)' as result;
SQL
  migration="$root/db/migrations/020_outcome_ledger_grant_alignment.sql"
  if test "$db" = legacy_shape; then
    # Upgrade a populated, older schema. Re-use the original native fixture
    # to establish real histories before changing ACLs.
    sql "$db" -f "$root/tests/sql/outcome_rpc_boundary.sql"
    digest_before="$(sql "$db" -Atc "select md5(coalesce(jsonb_agg(to_jsonb(e) order by fingerprint)::text,'')) from public.job_outcome_events e")"
    jobs_before="$(sql "$db" -Atc "select md5(coalesce(jsonb_agg(to_jsonb(j) order by job_id)::text,'')) from public.service_jobs j")"
    # Unexpected inherited access must fail closed and roll back direct
    # revokes, not accidentally deal with memberships or other tables.
    sql "$db" -c 'grant truncate on table public.job_outcome_events to fixture_inherited_grants; grant fixture_inherited_grants to service_role;'
    if sql "$db" -f "$migration" > "$tmp/inherited.log" 2>&1; then
      echo 'D27-03 inherited privilege unexpectedly allowed migration'; exit 1
    fi
    grep -q 'Outcome ledger grant alignment failed: effective TRUNCATE remains' "$tmp/inherited.log"
    sql "$db" <<'SQL'
do $$ begin
  if not has_table_privilege('service_role','public.job_outcome_events','UPDATE') then
    raise exception 'failed migration did not roll back direct ACL changes';
  end if;
end $$;
revoke fixture_inherited_grants from service_role;
revoke truncate on table public.job_outcome_events from fixture_inherited_grants;
SQL
    sql "$db" -f "$migration"
    sql "$db" -f "$migration"
    test "$digest_before" = "$(sql "$db" -Atc "select md5(coalesce(jsonb_agg(to_jsonb(e) order by fingerprint)::text,'')) from public.job_outcome_events e")"
    test "$jobs_before" = "$(sql "$db" -Atc "select md5(coalesce(jsonb_agg(to_jsonb(j) order by job_id)::text,'')) from public.service_jobs j")"
    printf 'PASS: D27-03 populated upgrade, inherited grant rollback, identical ledger/job snapshot, idempotent replay\n'
  else
    # Clean current-shape install: apply twice before any persistent fixture
    # rows, then exercise the full original native RPC boundary suite.
    sql "$db" -f "$migration"
    sql "$db" -f "$migration"
    sql "$db" -f "$root/tests/sql/outcome_rpc_boundary.sql"
    printf 'PASS: D27-03 clean install and idempotent replay\n'
  fi
  sql "$db" -f "$root/tests/sql/outcome_ledger_grants.sql"
  # Two independent sessions share one expected revision; the first holds its
  # transaction open so the second must wait for the row lock then re-check.
  sql "$db" -c "begin; set role service_role; select (fixture.outcome('fixture-a','shop-a',10,'race-one','a-complete','a-correction')).fingerprint; select pg_sleep(1); commit;" > "$tmp/$db-first.log" 2>&1 &
  first=$!
  sleep 0.15
  set +e
  sql "$db" -c "set role service_role; select (fixture.outcome('fixture-a','shop-a',10,'race-two','a-complete','a-correction')).fingerprint;" > "$tmp/$db-second.log" 2>&1
  second_status=$?
  wait "$first"; first_status=$?
  set -e
  if test "$first_status" -eq 0 && test "$second_status" -ne 0; then
    grep -q JOB_REVISION_CONFLICT "$tmp/$db-second.log"
  elif test "$second_status" -eq 0 && test "$first_status" -ne 0; then
    grep -q JOB_REVISION_CONFLICT "$tmp/$db-first.log"
  else
    cat "$tmp/$db-first.log" "$tmp/$db-second.log"; exit 1
  fi
  sql "$db" <<'SQL'
do $$
begin
  if (select count(*) from public.job_outcome_events where fingerprint in ('race-one','race-two')) <> 1 then raise exception 'race did not produce exactly one append'; end if;
  if not exists (select 1 from public.service_jobs where job_id='fixture-a' and payload->>'revision'='11') then raise exception 'race revision mismatch'; end if;
end;
$$;
select 'PASS: concurrent same-revision writers — one commit, one conflict' as result;
SQL
done
printf '\nPASS: both PostgreSQL schema shapes, no remote database used.\n'

# Optional real HTTP lab; PostgREST and PostgreSQL share private Unix sockets.
if test -n "${POSTGREST_BIN:-}"; then
  test -x "$POSTGREST_BIN"
  sql current_shape -f "$root/db/migrations/004_feedback_learning_loop.sql"
  sql current_shape <<'SQL'
create role authenticator login noinherit;
grant anon, authenticated, service_role to authenticator;
grant select,insert,update on public.feedback_examples, public.quick_feedback to service_role;
SQL
  secret="$(openssl rand -hex 32)"
  env -i HOME="$tmp" PATH=/usr/bin:/bin LANG=C.UTF-8 \
    PGRST_DB_URI="postgresql:///current_shape?host=$socket&port=$port&user=authenticator" \
    PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon PGRST_DB_POOL=4 \
    PGRST_JWT_SECRET="$secret" PGRST_SERVER_UNIX_SOCKET="$tmp/rest.sock" \
    "$POSTGREST_BIN" > "$tmp/postgrest.log" 2>&1 &
  rest_pid=$!
  ready=0
  for attempt in $(seq 1 60); do
    kill -0 "$rest_pid" 2>/dev/null || { cat "$tmp/postgrest.log"; exit 1; }
    if test -S "$tmp/rest.sock" && curl -fsS --max-time 1 --unix-socket "$tmp/rest.sock" http://localhost/ >/dev/null 2>&1; then ready=1; break; fi
    sleep 0.2
  done
  test "$ready" -eq 1 || { cat "$tmp/postgrest.log"; exit 1; }
  env -i HOME="$tmp" PATH="$PATH" LANG=C.UTF-8 NODE_ENV=development \
    SKSK_LAB_REST_SOCKET="$tmp/rest.sock" SKSK_LAB_JWT_SECRET="$secret" \
    node "$root/tests/outcome.rpc.postgrest.lab.js"
fi
