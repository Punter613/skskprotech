-- P1-B / D27-02: clearance truth and audit commit together.
-- Requires 014, 016, 017, 018 and the service_jobs shop_id migration.
-- Repository only. Production application requires separate owner approval.
begin;

create or replace function public.commit_clearance_code_event_v1(
  p_shop_id text, p_expected_updated_at timestamptz, p_next jsonb,
  p_event_id uuid, p_event_type text, p_actor_user_id text
) returns boolean
language plpgsql security invoker set search_path = ''
as $$
declare
  v_code public.shop_clearance_codes;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_attempts integer;
  v_locked_until timestamptz;
begin
  if p_shop_id is null or p_shop_id <> pg_catalog.btrim(p_shop_id)
     or pg_catalog.length(p_shop_id) not between 3 and 128
     or p_actor_user_id is null or pg_catalog.length(pg_catalog.btrim(p_actor_user_id)) not between 1 and 128
     or p_event_id is null or p_event_type is null
     or p_event_type not in ('SET','CHANGE','RESET','FAILED_ATTEMPT','LOCKOUT')
     or pg_catalog.jsonb_typeof(p_next) is distinct from 'object' then
    raise exception using errcode='PT409', message='CLEARANCE_CODE_CONFLICT';
  end if;
  select * into v_code from public.shop_clearance_codes where shop_id=p_shop_id for update;
  v_now := pg_catalog.clock_timestamp();
  if p_event_type='SET' then
    if found or p_expected_updated_at is not null then
      raise exception using errcode='PT409', message='CLEARANCE_CODE_CONFLICT';
    end if;
    -- A simultaneous first SET is handled by the unique key.
    begin
      insert into public.shop_clearance_codes(shop_id,code_hash,salt,holder,failed_attempts,locked_until,updated_at)
        values(p_shop_id,p_next->>'code_hash',p_next->>'salt',p_next->>'holder',0,null,v_now);
    exception when unique_violation then
      raise exception using errcode='PT409', message='CLEARANCE_CODE_CONFLICT';
    end;
  else
    if not found or v_code.updated_at is distinct from p_expected_updated_at
       or (p_event_type <> 'RESET' and v_code.locked_until > v_now) then
      raise exception using errcode='PT409', message='CLEARANCE_CODE_CONFLICT';
    end if;
    if p_event_type in ('FAILED_ATTEMPT','LOCKOUT') then
      -- Never replace hashes or holder on a failed attempt. Counter and
      -- lock are derived under row lock, using the database clock.
      if (v_code.failed_attempts + 1 >= 5) is distinct from (p_event_type='LOCKOUT') then
        raise exception using errcode='PT409', message='CLEARANCE_CODE_CONFLICT';
      end if;
      v_attempts := case when p_event_type='LOCKOUT' then 0 else v_code.failed_attempts+1 end;
      v_locked_until := case when p_event_type='LOCKOUT' then v_now + interval '15 minutes' else null end;
      update public.shop_clearance_codes set failed_attempts=v_attempts,locked_until=v_locked_until,
        updated_at=greatest(v_now,v_code.updated_at+interval '1 millisecond') where shop_id=p_shop_id;
    else
      update public.shop_clearance_codes set code_hash=p_next->>'code_hash',salt=p_next->>'salt',
        holder=p_next->>'holder',failed_attempts=0,locked_until=null,
        updated_at=greatest(v_now,v_code.updated_at+interval '1 millisecond') where shop_id=p_shop_id;
    end if;
  end if;
  insert into public.shop_clearance_code_events(event_id,shop_id,event_type,actor_user_id,occurred_at)
    values(p_event_id,p_shop_id,p_event_type,p_actor_user_id,v_now);
  return true;
end;
$$;

create or replace function public.commit_safety_hold_clearance_v1(
  p_shop_id text, p_job_id text, p_expected_revision bigint,
  p_expected_code_updated_at timestamptz, p_record jsonb
) returns boolean
language plpgsql security invoker set search_path = ''
as $$
declare
  v_code public.shop_clearance_codes;
  v_job public.service_jobs;
  v_revision numeric;
  v_diagnosis_revision numeric;
  v_recorded_at text;
  v_records jsonb;
  v_last jsonb;
  v_id uuid;
  v_actor text;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_shop_id is null or p_shop_id <> pg_catalog.btrim(p_shop_id)
     or pg_catalog.length(p_shop_id) not between 3 and 128 or p_job_id is null
     or p_expected_revision is null or p_expected_revision < 0 or p_expected_revision >= 9007199254740991
     or pg_catalog.jsonb_typeof(p_record) is distinct from 'object' then
    raise exception using errcode='PT409', message='JOB_REVISION_CONFLICT';
  end if;
  -- Lock order: shop code then job. A change/reset cannot interleave with
  -- a clearance based on the old credential version.
  select * into v_code from public.shop_clearance_codes where shop_id=p_shop_id for update;
  if not found or v_code.updated_at is distinct from p_expected_code_updated_at
     or v_code.locked_until > pg_catalog.clock_timestamp() then
    raise exception using errcode='PT409', message='CLEARANCE_CODE_CONFLICT';
  end if;
  select * into v_job from public.service_jobs
    where job_id=p_job_id and shop_id=p_shop_id and payload->>'shopId'=p_shop_id
    for update;
  if not found then
    raise exception using errcode='PT404', message='JOB_NOT_FOUND';
  end if;
  if v_job.payload->>'revision' is null then v_revision := 0;
  elsif pg_catalog.jsonb_typeof(v_job.payload->'revision')='number' then
    v_revision := (v_job.payload->>'revision')::numeric;
  else raise exception using errcode='PT409', message='JOB_REVISION_CONFLICT';
  end if;
  if v_revision <> p_expected_revision or v_job.payload->>'status' is distinct from v_job.status
     or not coalesce(v_job.payload#>>'{diagnosis,result,driveDisposition}'='DO_NOT_DRIVE'
       or v_job.payload#>>'{diagnosis,result,safetyTriage}'='DETERMINISTIC',false)
     or v_job.vehicle_vin_canon is null or p_record->>'vin' is distinct from v_job.vehicle_vin_canon
     or p_record->>'vin' is distinct from pg_catalog.translate(
       pg_catalog.regexp_replace(pg_catalog.upper(coalesce(v_job.payload#>>'{vehicle,vin}','')), '[^A-Z0-9]', '', 'g'),'IOQ','100') then
    raise exception using errcode='PT409', message='JOB_REVISION_CONFLICT';
  end if;
  if v_job.payload#>>'{diagnosis,revision}' is null then v_diagnosis_revision := 0;
  elsif pg_catalog.jsonb_typeof(v_job.payload#>'{diagnosis,revision}')='number' then
    v_diagnosis_revision := (v_job.payload#>>'{diagnosis,revision}')::numeric;
  else raise exception using errcode='PT409', message='JOB_REVISION_CONFLICT';
  end if;
  v_recorded_at := coalesce(v_job.payload#>>'{diagnosis,recordedAt}','');
  if p_record#>'{hold,diagnosisRevision}' is distinct from pg_catalog.to_jsonb(v_diagnosis_revision)
     or p_record#>>'{hold,recordedAt}' is distinct from v_recorded_at
     or p_record#>>'{clearedBy,codeHolder}' is distinct from v_code.holder
     or p_record#>>'{clearedBy,principalType}' is distinct from 'supabase_user'
     or p_record->>'clearedAt' is null
     or (p_record->>'clearedAt')::timestamptz is null
     or p_record#>>'{attestation,statement}' is distinct from 'I personally performed or verified the corrective work recorded here, and the hazard is corrected.'
     or pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(p_record#>>'{attestation,typed}',''),'[[:space:]]+',' ','g'))) is distinct from
        'i personally performed or verified the corrective work recorded here, and the hazard is corrected.'
     or pg_catalog.length(coalesce(p_record#>>'{evidence,correctiveAction}','')) not between 3 and 2000
     or pg_catalog.length(coalesce(p_record#>>'{evidence,verifiedResult}','')) not between 3 and 2000 then
    raise exception using errcode='PT409', message='JOB_REVISION_CONFLICT';
  end if;
  v_actor := p_record#>>'{clearedBy,userId}';
  v_id := (p_record->>'clearanceId')::uuid;
  if v_id is null or v_actor is null or pg_catalog.length(pg_catalog.btrim(v_actor)) not between 1 and 128 then
    raise exception using errcode='PT409', message='JOB_REVISION_CONFLICT';
  end if;
  v_records := coalesce(v_job.payload->'safetyClearances','[]'::jsonb);
  if pg_catalog.jsonb_typeof(v_records) <> 'array' then
    raise exception using errcode='PT409', message='JOB_REVISION_CONFLICT';
  end if;
  v_last := v_records -> -1;
  if v_last#>'{hold,diagnosisRevision}' = pg_catalog.to_jsonb(v_diagnosis_revision)
     and v_last#>>'{hold,recordedAt}' = v_recorded_at then
    raise exception using errcode='PT409', message='SAFETY_HOLD_ALREADY_CLEARED';
  end if;
  -- Append only the clearance, advance the job revision; do not rewrite
  -- diagnosis, verification, invoice, ownership, or any old clearance.
  update public.service_jobs set payload = v_job.payload || pg_catalog.jsonb_build_object(
      'safetyClearances',v_records || pg_catalog.jsonb_build_array(p_record),
      'revision',(v_revision+1)::bigint,'updatedAt',p_record->>'clearedAt'),
    updated_at=v_now where job_id=p_job_id and shop_id=p_shop_id;
  if not found then raise exception using errcode='PT409', message='JOB_REVISION_CONFLICT'; end if;
  if v_code.failed_attempts <> 0 or v_code.locked_until is not null then
    update public.shop_clearance_codes set failed_attempts=0,locked_until=null,
      updated_at=greatest(v_now,v_code.updated_at+interval '1 millisecond') where shop_id=p_shop_id;
  end if;
  insert into public.shop_clearance_code_events(event_id,shop_id,event_type,actor_user_id,job_id,occurred_at)
    values(v_id,p_shop_id,'HOLD_CLEARED',v_actor,p_job_id,v_now);
  return true;
end;
$$;

revoke all on function public.commit_clearance_code_event_v1(text,timestamptz,jsonb,uuid,text,text) from public, anon, authenticated;
revoke all on function public.commit_safety_hold_clearance_v1(text,text,bigint,timestamptz,jsonb) from public, anon, authenticated;
grant execute on function public.commit_clearance_code_event_v1(text,timestamptz,jsonb,uuid,text,text) to service_role;
grant execute on function public.commit_safety_hold_clearance_v1(text,text,bigint,timestamptz,jsonb) to service_role;
commit;
