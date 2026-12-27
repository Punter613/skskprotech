-- D27-03: align the authoritative append-only outcome ledger with its actual
-- server access. The v2 SECURITY INVOKER RPC reads and inserts ledger rows;
-- it updates service_jobs, not job_outcome_events. Migration 009's row
-- triggers do not protect against TRUNCATE. Do not modify either trigger,
-- the RPC, existing history, or global default privileges.
-- Repository migration only; production application needs separate approval.
begin;

revoke update, delete, truncate, references, trigger on table public.job_outcome_events from service_role;
revoke grant option for select, insert on table public.job_outcome_events from service_role;

do $$
declare
  v_table regclass := 'public.job_outcome_events'::regclass;
  v_rpc regprocedure := 'public.record_job_outcome_event_v2(text,text,bigint,text,text,text,text,text,jsonb,text,jsonb,text,text,integer,text)'::regprocedure;
  v_priv text;
begin
  -- PostgreSQL 17 added the MAINTAIN table privilege. The dynamic statement
  -- keeps the migration compatible with earlier supported server versions.
  if pg_catalog.current_setting('server_version_num')::integer >= 170000 then
    execute 'revoke maintain on table public.job_outcome_events from service_role';
    if pg_catalog.has_table_privilege('service_role', v_table, 'MAINTAIN') then
      raise exception 'Outcome ledger grant alignment failed: effective MAINTAIN remains';
    end if;
  end if;

  -- Verify effective, not just direct, privileges. If inherited grants or
  -- unexpected column ACLs survive, roll back rather than silently changing
  -- role memberships, other tables, or grants belonging to other roles.
  foreach v_priv in array array['UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] loop
    if pg_catalog.has_table_privilege('service_role', v_table, v_priv) then
      raise exception 'Outcome ledger grant alignment failed: effective % remains', v_priv;
    end if;
  end loop;
  if pg_catalog.has_any_column_privilege('service_role', v_table, 'UPDATE')
     or pg_catalog.has_any_column_privilege('service_role', v_table, 'REFERENCES')
     or pg_catalog.has_any_column_privilege('service_role', v_table, 'SELECT WITH GRANT OPTION')
     or pg_catalog.has_any_column_privilege('service_role', v_table, 'INSERT WITH GRANT OPTION')
     or not pg_catalog.has_table_privilege('service_role', v_table, 'SELECT')
     or not pg_catalog.has_table_privilege('service_role', v_table, 'INSERT')
     or not pg_catalog.has_function_privilege('service_role', v_rpc, 'EXECUTE') then
    raise exception 'Outcome ledger grant alignment failed: column or required access mismatch';
  end if;
end;
$$;

commit;
