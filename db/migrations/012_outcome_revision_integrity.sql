-- Advance optimistic concurrency revision within the existing locked outcome transaction.
create or replace function record_job_outcome_event(
  p_job_id text,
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
  p_schema_version int,
  p_fingerprint text
) returns job_outcome_events
language plpgsql
set search_path = public
as $$
declare
  v_event job_outcome_events;
  v_current_status text;
  v_next_status text;
begin
  select status into v_current_status
    from service_jobs
    where job_id = p_job_id
    for update;

  if not found then
    raise exception 'record_job_outcome_event: job % not found', p_job_id;
  end if;

  if p_event_type = 'REPAIR_COMPLETED' then
    if v_current_status not in ('VERIFIED', 'ESTIMATED', 'INVOICED') then
      raise exception 'record_job_outcome_event: job % is %, cannot record REPAIR_COMPLETED', p_job_id, v_current_status;
    end if;
    v_next_status := 'REPAIR_COMPLETED';
  elsif p_event_type = 'OUTCOME_RECORDED' then
    if v_current_status not in ('REPAIR_COMPLETED', 'OUTCOME_CONFIRMED') then
      raise exception 'record_job_outcome_event: job % is %, cannot record OUTCOME_RECORDED', p_job_id, v_current_status;
    end if;
    v_next_status := 'OUTCOME_CONFIRMED';
  else
    raise exception 'record_job_outcome_event: invalid event_type %', p_event_type;
  end if;

  insert into job_outcome_events (
    job_id, event_type, verified_case_fingerprint, repair_resolution_fingerprint,
    estimate_fingerprint, invoiced_estimate_fingerprint, performed_repair,
    completion_event_fingerprint, outcome, supersedes_event_fingerprint, recorded_by,
    schema_version, fingerprint
  ) values (
    p_job_id, p_event_type, p_verified_case_fingerprint, p_repair_resolution_fingerprint,
    p_estimate_fingerprint, p_invoiced_estimate_fingerprint, p_performed_repair,
    p_completion_event_fingerprint, p_outcome, p_supersedes_event_fingerprint, p_recorded_by,
    p_schema_version, p_fingerprint
  )
  returning * into v_event;

  update service_jobs
    set status = v_next_status,
        payload = jsonb_set(
          jsonb_set(coalesce(payload, '{}'::jsonb), '{status}', to_jsonb(v_next_status)),
          '{revision}', to_jsonb(coalesce((payload->>'revision')::bigint, 0) + 1)
        ),
        updated_at = now()
    where job_id = p_job_id;

  return v_event;
end;
$$;
