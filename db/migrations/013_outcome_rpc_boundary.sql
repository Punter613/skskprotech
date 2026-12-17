-- DB-013 / FROZEN-D-04: scoped outcome writes with optimistic concurrency.
-- Applies after 009, including databases where 012 was not deployed.
-- Deliberately version the RPC: old clients fail closed, not silently fall
-- back to an unscoped write. Coordinate deployment; see docs/OUTCOME_RPC_BOUNDARY.md.
begin;

create or replace function public.record_job_outcome_event_v2(
  p_job_id text,
  p_shop_id text,
  p_expected_revision bigint,
  p_event_type text,
  p_verified_case_fingerprint text,
  p_repair_resolution_fingerprint text,
  p_estimate_fingerprint text,
  p_invoiced_estimate_fingerprint text,
  p_performed_repair jsonb,
  p_completion_event_fingerprint text,
  p_outcome jsonb,
  p_supersedes_event_fingerprint text,
  p_recorded_by text,
  p_schema_version integer,
  p_fingerprint text
) returns public.job_outcome_events
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_event public.job_outcome_events;
  v_current_status text;
  v_next_status text;
  v_payload jsonb;
  v_column_shop_id text;
  v_revision numeric;
begin
  -- The backend supplies its authenticated tenant and the revision of the
  -- snapshot used to construct the event. NULL/empty scope is not a tenant.
  if p_shop_id is null or p_shop_id !~ '^[a-zA-Z0-9_-]{3,128}$' then
    raise exception using errcode = 'PT404', message = 'JOB_NOT_FOUND';
  end if;
  if p_expected_revision is null or p_expected_revision < 0
     or p_expected_revision >= 9007199254740991 then
    raise exception using errcode = 'PT409', message = 'JOB_REVISION_CONFLICT';
  end if;

  -- payload.shopId is the current application ownership contract. The
  -- optional shop_id column is not universally deployed or maintained yet
  -- (DB-006); if present and non-NULL it must agree. Do not assign legacy
  -- unscoped rows to the requesting shop.
  select j.status, j.payload, pg_catalog.to_jsonb(j)->>'shop_id'
    into v_current_status, v_payload, v_column_shop_id
    from public.service_jobs j
    where j.job_id = p_job_id
      and pg_catalog.jsonb_typeof(j.payload->'shopId') = 'string'
      and j.payload->>'shopId' = p_shop_id
    for update;

  if not found or (v_column_shop_id is not null and v_column_shop_id <> p_shop_id) then
    raise exception using errcode = 'PT404', message = 'JOB_NOT_FOUND';
  end if;

  -- Check the original revision only after acquiring the row lock.
  -- Missing/JSON null legacy revision is 0. Reject malformed numeric values.
  if v_payload->>'revision' is null then
    v_revision := 0;
  elsif pg_catalog.jsonb_typeof(v_payload->'revision') = 'number' then
    v_revision := (v_payload->>'revision')::numeric;
  else
    raise exception using errcode = 'PT409', message = 'JOB_REVISION_CONFLICT';
  end if;
  if v_revision < 0 or v_revision <> pg_catalog.trunc(v_revision)
     or v_revision >= 9007199254740991 or v_revision <> p_expected_revision then
    raise exception using errcode = 'PT409', message = 'JOB_REVISION_CONFLICT';
  end if;

  if v_payload->>'status' is distinct from v_current_status then
    raise exception using errcode = 'PT409', message = 'JOB_REVISION_CONFLICT';
  end if;

  if p_event_type = 'REPAIR_COMPLETED' then
    if v_current_status not in ('VERIFIED', 'ESTIMATED', 'INVOICED') then
      raise exception using errcode = 'PT409', message = 'ILLEGAL_OUTCOME_TRANSITION';
    end if;
    v_next_status := 'REPAIR_COMPLETED';
  elsif p_event_type = 'OUTCOME_RECORDED' then
    if v_current_status not in ('REPAIR_COMPLETED', 'OUTCOME_CONFIRMED') then
      raise exception using errcode = 'PT409', message = 'ILLEGAL_OUTCOME_TRANSITION';
    end if;
    -- References must belong to this job, never another tenant's event.
    if not exists (
      select 1 from public.job_outcome_events e
      where e.job_id = p_job_id and e.event_type = 'REPAIR_COMPLETED'
        and e.fingerprint = p_completion_event_fingerprint
    ) then
      raise exception using errcode = 'PT409', message = 'OUTCOME_LINEAGE_CONFLICT';
    end if;
    if p_supersedes_event_fingerprint is not null and not exists (
      select 1 from public.job_outcome_events e
      where e.job_id = p_job_id and e.event_type = 'OUTCOME_RECORDED'
        and e.fingerprint = p_supersedes_event_fingerprint
    ) then
      raise exception using errcode = 'PT409', message = 'OUTCOME_LINEAGE_CONFLICT';
    end if;
    v_next_status := 'OUTCOME_CONFIRMED';
  else
    raise exception using errcode = 'PT409', message = 'ILLEGAL_OUTCOME_TRANSITION';
  end if;

  if p_event_type = 'REPAIR_COMPLETED' and p_supersedes_event_fingerprint is not null then
    raise exception using errcode = 'PT409', message = 'OUTCOME_LINEAGE_CONFLICT';
  end if;

  insert into public.job_outcome_events (
    job_id, event_type, verified_case_fingerprint, repair_resolution_fingerprint,
    estimate_fingerprint, invoiced_estimate_fingerprint, performed_repair,
    completion_event_fingerprint, outcome, supersedes_event_fingerprint, recorded_by,
    schema_version, fingerprint
  ) values (
    p_job_id, p_event_type, p_verified_case_fingerprint, p_repair_resolution_fingerprint,
    p_estimate_fingerprint, p_invoiced_estimate_fingerprint, p_performed_repair,
    p_completion_event_fingerprint, p_outcome, p_supersedes_event_fingerprint, p_recorded_by,
    p_schema_version, p_fingerprint
  ) returning * into v_event;

  update public.service_jobs j
    set status = v_next_status,
        payload = pg_catalog.jsonb_set(
          pg_catalog.jsonb_set(v_payload, '{status}', pg_catalog.to_jsonb(v_next_status)),
          '{revision}', pg_catalog.to_jsonb((v_revision + 1)::bigint)
        ),
        updated_at = pg_catalog.now()
    where j.job_id = p_job_id
      and j.payload->>'shopId' = p_shop_id;
  if not found then
    raise exception using errcode = 'PT409', message = 'JOB_REVISION_CONFLICT';
  end if;

  return v_event;
end;
$$;

-- Remove the legacy bypass even for the ordinary backend service role.
-- Keep owner/admin access for managed database maintenance only.
revoke execute on function public.record_job_outcome_event(text,text,text,text,text,text,jsonb,text,jsonb,text,text,integer,text)
  from PUBLIC, anon, authenticated, service_role;
revoke execute on function public.record_job_outcome_event_v2(text,text,bigint,text,text,text,text,text,jsonb,text,jsonb,text,text,integer,text)
  from PUBLIC, anon, authenticated;
grant execute on function public.record_job_outcome_event_v2(text,text,bigint,text,text,text,text,text,jsonb,text,jsonb,text,text,integer,text)
  to service_role;

-- Fail the migration atomically if inherited/direct ACLs still allow bypass.
do $$
declare
  v_old regprocedure := 'public.record_job_outcome_event(text,text,text,text,text,text,jsonb,text,jsonb,text,text,integer,text)'::regprocedure;
  v_new regprocedure := 'public.record_job_outcome_event_v2(text,text,bigint,text,text,text,text,text,jsonb,text,jsonb,text,text,integer,text)'::regprocedure;
begin
  if pg_catalog.has_function_privilege('anon', v_old, 'EXECUTE')
     or pg_catalog.has_function_privilege('authenticated', v_old, 'EXECUTE')
     or pg_catalog.has_function_privilege('service_role', v_old, 'EXECUTE')
     or pg_catalog.has_function_privilege('anon', v_new, 'EXECUTE')
     or pg_catalog.has_function_privilege('authenticated', v_new, 'EXECUTE')
     or not pg_catalog.has_function_privilege('service_role', v_new, 'EXECUTE')
     or exists (
       select 1 from pg_catalog.pg_proc p,
         lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f',p.proowner))) a
       where p.oid in (v_old,v_new) and a.grantee = 0 and a.privilege_type = 'EXECUTE'
     ) then
    raise exception 'Outcome RPC privilege verification failed';
  end if;
end;
$$;
commit;
