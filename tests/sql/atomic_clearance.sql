-- Synthetic SQL-only fixture in a fresh local cluster.
create schema fixture;
create function fixture.code_fields() returns jsonb language sql immutable as $$
select jsonb_build_object('code_hash',repeat('a',128),'salt',repeat('b',32),'holder','Owner');
$$;
create function fixture.record(id uuid) returns jsonb language sql immutable as $$
select jsonb_build_object('clearanceId',id,'vin','1FTFW1EF5FFA00071',
 'hold',jsonb_build_object('diagnosisRevision',1,'recordedAt','fixture-hold'),
 'clearedBy',jsonb_build_object('userId','tech-1','principalType','supabase_user','codeHolder','Owner'),
 'attestation',jsonb_build_object('statement','I personally performed or verified the corrective work recorded here, and the hazard is corrected.',
 'typed','I personally performed or verified the corrective work recorded here, and the hazard is corrected.'),
 'evidence',jsonb_build_object('correctiveAction','Synthetic correction','verifiedResult','Synthetic result'),
 'clearedAt','2026-12-27T00:00:00.000Z');
$$;
grant usage on schema fixture to service_role;
grant execute on all functions in schema fixture to service_role;
insert into public.service_jobs(job_id,shop_id,status,vehicle_vin,payload)
select id,shop,'DIAGNOSING','1FTFW1EF5FFA00071',
 jsonb_build_object('shopId',shop,'status','DIAGNOSING','revision',2,'vehicle',jsonb_build_object('vin','1FTFW1EF5FFA00071'),
 'diagnosis',jsonb_build_object('revision',1,'recordedAt','fixture-hold','result',jsonb_build_object('driveDisposition','DO_NOT_DRIVE')),
 'safetyClearances','[]'::jsonb,'unrelated','untouched')
from (values ('held-a','shop-a'),('held-b','shop-b'),('race-a','shop-a'),('reset-race','shop-a')) as jobs(id,shop);

set role service_role;
select public.commit_clearance_code_event_v1('shop-a',null,fixture.code_fields(),'00000000-0000-4000-8000-000000000001','SET','owner-1');
reset role;
-- Deterministic rejection on append; any preceding write must roll back.
create function fixture.reject_audit() returns trigger language plpgsql as $$
begin
  if new.event_id='00000000-0000-4000-8000-000000000099' then raise exception 'fixture audit rejection'; end if;
  return new;
end;$$;
create trigger fixture_reject_audit before insert on public.shop_clearance_code_events for each row execute function fixture.reject_audit();
create function fixture.reject_job() returns trigger language plpgsql as $$
begin
  if new.payload#>>'{safetyClearances,-1,clearanceId}'='00000000-0000-4000-8000-000000000098' then
    raise exception 'fixture job rejection';
  end if;
  return new;
end;$$;
create trigger fixture_reject_job before update on public.service_jobs for each row execute function fixture.reject_job();
create function fixture.reject_code() returns trigger language plpgsql as $$
begin
  if new.holder='Synthetic rejected owner' then raise exception 'fixture code rejection'; end if;
  return new;
end;$$;
create trigger fixture_reject_code before update on public.shop_clearance_codes for each row execute function fixture.reject_code();
set role service_role;
do $$
declare
  v timestamptz;
  v_after timestamptz;
  n integer;
begin
  select updated_at into v from public.shop_clearance_codes where shop_id='shop-a';
  -- Code reset rejected on event insert: no code change.
  begin
    perform public.commit_clearance_code_event_v1('shop-a',v,fixture.code_fields()||'{"holder":"Other"}'::jsonb,
      '00000000-0000-4000-8000-000000000099','RESET','owner-1');
    raise exception 'unexpected commit';
  exception when raise_exception then if sqlerrm <> 'fixture audit rejection' then raise; end if; end;
  if not exists(select 1 from public.shop_clearance_codes where shop_id='shop-a' and updated_at=v and holder='Owner') then
    raise exception 'code reset was not rolled back';
  end if;
  -- Code storage failure cannot produce an audit record.
  begin
    perform public.commit_clearance_code_event_v1('shop-a',v,fixture.code_fields()||'{"holder":"Synthetic rejected owner"}'::jsonb,
      '00000000-0000-4000-8000-000000000097','CHANGE','owner-1');
    raise exception 'unexpected commit';
  exception when raise_exception then if sqlerrm <> 'fixture code rejection' then raise; end if; end;
  if exists(select 1 from public.shop_clearance_code_events where event_id='00000000-0000-4000-8000-000000000097') then
    raise exception 'false code change audit';
  end if;
  -- Failure on SET has no code row; failed attempt has no counter change.
  begin
    perform public.commit_clearance_code_event_v1('shop-b',null,fixture.code_fields(),
      '00000000-0000-4000-8000-000000000099','SET','owner-2');
    raise exception 'unexpected commit';
  exception when raise_exception then if sqlerrm <> 'fixture audit rejection' then raise; end if; end;
  if exists(select 1 from public.shop_clearance_codes where shop_id='shop-b') then raise exception 'SET was not rolled back'; end if;
  begin
    perform public.commit_clearance_code_event_v1('shop-a',v,fixture.code_fields(),
      '00000000-0000-4000-8000-000000000099','FAILED_ATTEMPT','tech-1');
    raise exception 'unexpected commit';
  exception when raise_exception then if sqlerrm <> 'fixture audit rejection' then raise; end if; end;
  if not exists(select 1 from public.shop_clearance_codes where shop_id='shop-a' and failed_attempts=0 and updated_at=v) then
    raise exception 'failed attempt was not rolled back';
  end if;
  perform public.commit_clearance_code_event_v1('shop-a',v,fixture.code_fields(),
      '00000000-0000-4000-8000-000000000002','FAILED_ATTEMPT','tech-1');
  select updated_at into v_after from public.shop_clearance_codes where shop_id='shop-a';
  -- Stale credential version, stale revision, cross tenant all rejected.
  begin
    perform public.commit_safety_hold_clearance_v1('shop-a','held-a',2,v,fixture.record('00000000-0000-4000-8000-000000000003'));
    raise exception 'stale credential accepted';
  exception when sqlstate 'PT409' then if sqlerrm <> 'CLEARANCE_CODE_CONFLICT' then raise; end if; end;
  begin
    perform public.commit_safety_hold_clearance_v1('shop-a','held-a',1,v_after,fixture.record('00000000-0000-4000-8000-000000000003'));
    raise exception 'stale revision accepted';
  exception when sqlstate 'PT409' then if sqlerrm <> 'JOB_REVISION_CONFLICT' then raise; end if; end;
  begin
    perform public.commit_safety_hold_clearance_v1('shop-a','held-b',2,v_after,fixture.record('00000000-0000-4000-8000-000000000003'));
    raise exception 'cross tenant accepted';
  exception when sqlstate 'PT404' then null; end;
  -- Simultaneous job/audit failure proof: neither action is retained.
  begin
    perform public.commit_safety_hold_clearance_v1('shop-a','held-a',2,v_after,fixture.record('00000000-0000-4000-8000-000000000098'));
    raise exception 'unexpected commit';
  exception when raise_exception then if sqlerrm <> 'fixture job rejection' then raise; end if; end;
  begin
    perform public.commit_safety_hold_clearance_v1('shop-a','held-a',2,v_after,fixture.record('00000000-0000-4000-8000-000000000099'));
    raise exception 'unexpected commit';
  exception when raise_exception then if sqlerrm <> 'fixture audit rejection' then raise; end if; end;
  if not exists(select 1 from public.service_jobs where job_id='held-a' and payload->>'revision'='2'
     and jsonb_array_length(payload->'safetyClearances')=0) then raise exception 'hold mutated on failure'; end if;
  if not exists(select 1 from public.shop_clearance_codes where shop_id='shop-a' and failed_attempts=1 and updated_at=v_after) then
    raise exception 'code counter not rolled back'; end if;
  if exists(select 1 from public.shop_clearance_code_events where event_type='HOLD_CLEARED') then raise exception 'false clearance audit'; end if;
  perform public.commit_safety_hold_clearance_v1('shop-a','held-a',2,v_after,fixture.record('00000000-0000-4000-8000-000000000003'));
  if not exists(select 1 from public.service_jobs where job_id='held-a' and payload->>'revision'='3'
     and payload->>'unrelated'='untouched' and payload#>>'{diagnosis,result,driveDisposition}'='DO_NOT_DRIVE'
     and payload#>>'{safetyClearances,0,clearanceId}'='00000000-0000-4000-8000-000000000003') then
    raise exception 'clearance append incorrect';
  end if;
  if not exists(select 1 from public.shop_clearance_code_events where event_id='00000000-0000-4000-8000-000000000003'
     and job_id='held-a' and actor_user_id='tech-1' and event_type='HOLD_CLEARED') then raise exception 'missing matching audit'; end if;
  select updated_at into v_after from public.shop_clearance_codes where shop_id='shop-a';
  begin
    perform public.commit_safety_hold_clearance_v1('shop-a','held-a',3,v_after,fixture.record('00000000-0000-4000-8000-000000000004'));
    raise exception 'duplicate hold clearance';
  exception when sqlstate 'PT409' then if sqlerrm <> 'SAFETY_HOLD_ALREADY_CLEARED' then raise; end if; end;
  select count(*) into n from public.shop_clearance_code_events where event_type='HOLD_CLEARED';
  if n<>1 then raise exception 'duplicate audit'; end if;
end;$$;
reset role;
do $$
begin
  if has_function_privilege('anon','public.commit_clearance_code_event_v1(text,timestamptz,jsonb,uuid,text,text)','EXECUTE')
  or has_function_privilege('authenticated','public.commit_clearance_code_event_v1(text,timestamptz,jsonb,uuid,text,text)','EXECUTE')
  or has_function_privilege('anon','public.commit_safety_hold_clearance_v1(text,text,bigint,timestamptz,jsonb)','EXECUTE')
  or not has_function_privilege('service_role','public.commit_clearance_code_event_v1(text,timestamptz,jsonb,uuid,text,text)','EXECUTE')
  or has_function_privilege('authenticated','public.commit_safety_hold_clearance_v1(text,text,bigint,timestamptz,jsonb)','EXECUTE')
  or not has_function_privilege('service_role','public.commit_safety_hold_clearance_v1(text,text,bigint,timestamptz,jsonb)','EXECUTE') then
    raise exception 'RPC ACL leak or missing grant';
  end if;
end;$$;
select 'PASS: atomic clearance, code events, storage-fault rollback, conflicts, tenant scope, ACL' as result;
