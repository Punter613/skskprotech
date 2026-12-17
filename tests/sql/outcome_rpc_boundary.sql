-- Disposable PostgreSQL fixture only. No production identifiers or data.
-- Run after 007, 009 and 013 as the lab database owner.
create schema fixture;
grant usage on schema fixture to anon, authenticated, service_role;

create function fixture.complete(job text, shop text, rev bigint, fp text)
returns public.job_outcome_events
language sql security invoker set search_path = ''
as $$
  select public.record_job_outcome_event_v2(job, shop, rev, 'REPAIR_COMPLETED',
    'verified-fixture', null, null, null, '{"completedBy":"fixture"}'::jsonb,
    null, null, null, 'fixture', 1, fp)
$$;

create function fixture.outcome(job text, shop text, rev bigint, fp text, completion text, supersedes text)
returns public.job_outcome_events
language sql security invoker set search_path = ''
as $$
  select public.record_job_outcome_event_v2(job, shop, rev, 'OUTCOME_RECORDED',
    'verified-fixture', null, null, null, null, completion,
    '{"result":"correct","symptomResolved":true}'::jsonb, supersedes, 'fixture', 1, fp)
$$;

insert into public.service_jobs(job_id,status,payload) values
  ('fixture-a','VERIFIED','{"shopId":"shop-a","status":"VERIFIED","revision":7,"preserve":"original"}'),
  ('fixture-b','VERIFIED','{"shopId":"shop-b","status":"VERIFIED","revision":2}'),
  ('fixture-legacy','VERIFIED','{"shopId":"shop-a","status":"VERIFIED"}'),
  ('fixture-nullrev','VERIFIED','{"shopId":"shop-a","status":"VERIFIED","revision":null}'),
  ('fixture-unscoped','VERIFIED','{"status":"VERIFIED","revision":1}'),
  ('fixture-malformed','VERIFIED','{"shopId":"shop-a","status":"VERIFIED","revision":"7"}'),
  ('fixture-status-drift','VERIFIED','{"shopId":"shop-a","status":"TESTING","revision":3}'),
  ('fixture-rollback','VERIFIED','{"shopId":"shop-a","status":"VERIFIED","revision":2}');

-- Intentionally fail the projection after an event insert to prove rollback.
alter table public.service_jobs add constraint fixture_projection_failure
  check (job_id <> 'fixture-rollback' or status <> 'REPAIR_COMPLETED');

do $$
declare
  old_oid regprocedure := 'public.record_job_outcome_event(text,text,text,text,text,text,jsonb,text,jsonb,text,text,integer,text)'::regprocedure;
  new_oid regprocedure := 'public.record_job_outcome_event_v2(text,text,bigint,text,text,text,text,text,jsonb,text,jsonb,text,text,integer,text)'::regprocedure;
begin
  if has_function_privilege('anon',old_oid,'EXECUTE') or has_function_privilege('authenticated',old_oid,'EXECUTE')
    or has_function_privilege('service_role',old_oid,'EXECUTE')
    or has_function_privilege('anon',new_oid,'EXECUTE') or has_function_privilege('authenticated',new_oid,'EXECUTE')
    or not has_function_privilege('service_role',new_oid,'EXECUTE') then
    raise exception 'ACL contract failed';
  end if;
  if exists (select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
             where p.oid in (old_oid,new_oid) and a.grantee=0 and a.privilege_type='EXECUTE') then
    raise exception 'PUBLIC execute survived';
  end if;
  if not exists (select 1 from pg_proc where oid=new_oid and not prosecdef and proconfig @> array['search_path=""']) then
    raise exception 'RPC is not invoker with empty search path';
  end if;
end;
$$;

-- Verify the new function itself denies browser roles, rather than relying
-- only on the existing table ACLs. No actual data from outside the fixture.
set role anon;
do $$
begin
  begin
    perform fixture.complete('fixture-a','shop-a',7,'forbidden-anon');
    raise exception 'anon unexpectedly executed RPC';
  exception when insufficient_privilege then
    if sqlerrm not like '%record_job_outcome_event_v2%' then raise; end if;
  end;
end;
$$;
reset role;

set role authenticated;
do $$
begin
  begin
    perform fixture.complete('fixture-a','shop-a',7,'forbidden-authenticated');
    raise exception 'authenticated unexpectedly executed RPC';
  exception when insufficient_privilege then
    if sqlerrm not like '%record_job_outcome_event_v2%' then raise; end if;
  end;
end;
$$;
reset role;

set role service_role;
do $$
begin
  begin
    perform public.record_job_outcome_event('fixture-a','REPAIR_COMPLETED','verified-fixture',
      null,null,null,'{}'::jsonb,null,null,null,'fixture',1,'forbidden-legacy');
    raise exception 'legacy backend RPC unexpectedly executed';
  exception when insufficient_privilege then
    if sqlerrm not like '%record_job_outcome_event%' then raise; end if;
  end;

  begin
    perform fixture.complete('fixture-a','shop-b',7,'foreign-shop');
    raise exception 'cross-shop write succeeded';
  exception when sqlstate 'PT404' then null; end;
  begin
    perform fixture.complete('fixture-unscoped','shop-a',1,'claim-legacy');
    raise exception 'unscoped job was claimed';
  exception when sqlstate 'PT404' then null; end;
  begin
    perform fixture.complete('fixture-a','',7,'empty-scope');
    raise exception 'empty scope accepted';
  exception when sqlstate 'PT404' then null; end;
  begin
    perform fixture.complete('fixture-a',null,7,'null-scope');
    raise exception 'NULL scope accepted';
  exception when sqlstate 'PT404' then null; end;
  begin
    perform fixture.complete('fixture-a','shop-a',6,'stale-revision');
    raise exception 'stale revision accepted';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'JOB_REVISION_CONFLICT' then raise; end if;
  end;
  begin
    perform fixture.complete('fixture-a','shop-a',null,'missing-revision');
    raise exception 'missing expected revision accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform fixture.complete('fixture-malformed','shop-a',7,'malformed-revision');
    raise exception 'malformed persisted revision accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform fixture.complete('fixture-status-drift','shop-a',3,'status-drift');
    raise exception 'status projection drift accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform fixture.complete('fixture-rollback','shop-a',2,'rollback-event');
    raise exception 'forced projection failure unexpectedly succeeded';
  exception when check_violation then null; end;
  if exists (select 1 from public.job_outcome_events) then
    raise exception 'rejected calls left an event';
  end if;
  if not exists (select 1 from public.service_jobs where job_id='fixture-rollback' and status='VERIFIED' and payload->>'revision'='2') then
    raise exception 'failed projection changed job';
  end if;

  perform fixture.complete('fixture-a','shop-a',7,'a-complete');
  perform fixture.complete('fixture-b','shop-b',2,'b-complete');
  perform fixture.complete('fixture-legacy','shop-a',0,'legacy-complete');
  perform fixture.complete('fixture-nullrev','shop-a',0,'nullrev-complete');
  if not exists (select 1 from public.service_jobs where job_id='fixture-a' and status='REPAIR_COMPLETED'
      and payload->>'status'='REPAIR_COMPLETED' and payload->>'revision'='8' and payload->>'preserve'='original') then
    raise exception 'completion projection mismatch';
  end if;
  if (select count(*) from public.service_jobs where job_id in ('fixture-legacy','fixture-nullrev') and payload->>'revision'='1') <> 2 then
    raise exception 'legacy revision initialization failed';
  end if;
  begin
    perform fixture.outcome('fixture-a','shop-a',8,'foreign-completion','b-complete',null);
    raise exception 'cross-job completion accepted';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'OUTCOME_LINEAGE_CONFLICT' then raise; end if;
  end;
  perform fixture.outcome('fixture-a','shop-a',8,'a-outcome','a-complete',null);
  perform fixture.outcome('fixture-b','shop-b',3,'b-outcome','b-complete',null);
  begin
    perform fixture.outcome('fixture-a','shop-a',9,'foreign-supersedes','a-complete','b-outcome');
    raise exception 'cross-job supersession accepted';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'OUTCOME_LINEAGE_CONFLICT' then raise; end if;
  end;
  perform fixture.outcome('fixture-a','shop-a',9,'a-correction','a-complete','a-outcome');
  begin
    perform fixture.outcome('fixture-a','shop-a',9,'stale-correction','a-complete','a-outcome');
    raise exception 'stale correction accepted';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'JOB_REVISION_CONFLICT' then raise; end if;
  end;
  if not exists (select 1 from public.service_jobs where job_id='fixture-a' and status='OUTCOME_CONFIRMED'
      and payload->>'status'='OUTCOME_CONFIRMED' and payload->>'revision'='10') then
    raise exception 'outcome projection mismatch';
  end if;
  if (select count(*) from public.job_outcome_events) <> 7 then
    raise exception 'event count mismatch';
  end if;
end;
$$;
reset role;

-- Exercise the optional column even on a production-shaped schema that
-- did not yet have it. No migration assigns legacy ownership.
alter table public.service_jobs add column if not exists shop_id text;
insert into public.service_jobs(job_id,status,payload,shop_id) values
 ('fixture-column-drift','VERIFIED','{"shopId":"shop-a","status":"VERIFIED","revision":1}','shop-b'),
 ('fixture-column-match','VERIFIED','{"shopId":"shop-a","status":"VERIFIED","revision":1}','shop-a');
set role service_role;
do $$
begin
  begin
    perform fixture.complete('fixture-column-drift','shop-a',1,'column-drift');
    raise exception 'inconsistent ownership accepted';
  exception when sqlstate 'PT404' then null; end;
  perform fixture.complete('fixture-column-match','shop-a',1,'column-match');
  if (select count(*) from public.job_outcome_events) <> 8 then raise exception 'column verification mismatch'; end if;
end;
$$;
reset role;

-- Fixture-a is at revision 10. The shell harness now attempts two concurrent
-- corrections at exactly that revision, with unique event fingerprints.
select 'PASS: native PostgreSQL ACL, scope, lineage, revision, and atomic rollback' as result;
