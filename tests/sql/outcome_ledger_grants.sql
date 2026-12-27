-- Run only in the fresh socket-only synthetic outcome lab after 020.
-- Check effective grants, not text ACLs; check executable denial (SQLSTATE
-- 42501) before row-trigger rejection and retain legitimate v2 paths.
do $$
declare
  v_table regclass := 'public.job_outcome_events'::regclass;
  v_priv text;
  v_role text;
begin
  foreach v_priv in array array['UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] loop
    if has_table_privilege('service_role',v_table,v_priv) then
      raise exception 'unexpected service_role privilege %', v_priv;
    end if;
  end loop;
  if current_setting('server_version_num')::integer >= 170000 then
    if has_table_privilege('service_role',v_table,'MAINTAIN') then raise exception 'unexpected MAINTAIN'; end if;
  end if;
  if not has_table_privilege('service_role',v_table,'SELECT')
     or not has_table_privilege('service_role',v_table,'INSERT')
     or has_any_column_privilege('service_role',v_table,'UPDATE')
     or has_any_column_privilege('service_role',v_table,'REFERENCES')
     or has_any_column_privilege('service_role',v_table,'SELECT WITH GRANT OPTION')
     or has_any_column_privilege('service_role',v_table,'INSERT WITH GRANT OPTION') then
    raise exception 'outcome append/read ACL mismatch';
  end if;
  foreach v_role in array array['anon','authenticated'] loop
    foreach v_priv in array array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] loop
      if has_table_privilege(v_role,v_table,v_priv) then raise exception 'unexpected % % grant',v_role,v_priv; end if;
    end loop;
  end loop;
  -- Existing DB-013 invoker function grants and service_jobs capabilities are
  -- exercised by real RPC calls below and the full legacy/current lab.
  if not has_table_privilege('service_role','public.service_jobs','UPDATE') then
    raise exception 'unrelated service_jobs write capability changed';
  end if;
  if (select count(*) from pg_trigger where tgrelid=v_table and not tgisinternal
      and tgenabled='O' and tgname in ('job_outcome_events_no_update','job_outcome_events_no_delete')) <> 2 then
    raise exception 'existing append-only row triggers changed';
  end if;
end;
$$;

insert into public.service_jobs(job_id,status,payload,shop_id) values
  ('d27-grant-job','VERIFIED','{"shopId":"shop-a","status":"VERIFIED","revision":1}','shop-a');
set role service_role;
do $$
begin
  perform fixture.complete('d27-grant-job','shop-a',1,'grant-complete');
  perform fixture.outcome('d27-grant-job','shop-a',2,'grant-outcome','grant-complete',null);
  perform fixture.outcome('d27-grant-job','shop-a',3,'grant-correction','grant-complete','grant-outcome');
  if (select count(*) from public.job_outcome_events where job_id='d27-grant-job') <> 3 then
    raise exception 'v2 outcome insert/read failed';
  end if;

  begin
    update public.job_outcome_events set recorded_by='forbidden' where fingerprint='grant-outcome';
    raise exception 'UPDATE unexpectedly succeeded';
  exception when insufficient_privilege then null; end;
  begin
    delete from public.job_outcome_events where fingerprint='grant-outcome';
    raise exception 'DELETE unexpectedly succeeded';
  exception when insufficient_privilege then null; end;
  begin
    truncate table public.job_outcome_events;
    raise exception 'TRUNCATE unexpectedly succeeded';
  exception when insufficient_privilege then null; end;

  if (select count(*) from public.job_outcome_events where job_id='d27-grant-job') <> 3
     or not exists(select 1 from public.job_outcome_events where fingerprint='grant-correction' and supersedes_event_fingerprint='grant-outcome')
     or not exists(select 1 from public.service_jobs where job_id='d27-grant-job' and status='OUTCOME_CONFIRMED' and payload->>'revision'='4') then
    raise exception 'ledger or projection changed during forbidden operations';
  end if;
end;
$$;
reset role;
select 'PASS: D27-03 effective ACL + SQLSTATE 42501 update/delete/truncate + v2 complete/outcome/correction' as result;
