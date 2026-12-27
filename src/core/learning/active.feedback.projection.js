// Feedback rows are materialized projections, not authority. Validate against
// complete durable history, including corrections whose projection failed.
const BATCH_SIZE = 100;
const MAX_JOBS = 1000;
const MAX_EVENTS = 1000;
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

function unavailable() {
  return Object.assign(new Error('Feedback authority storage unavailable'), {
    code: 'FEEDBACK_STORE_UNAVAILABLE', statusCode: 503
  });
}

// Match migration 013 ownership: the server-owned payload must agree; a
// legacy NULL column is allowed, but a conflicting column is not.
function activeHistory(events, shopId) {
  if (!events.length || events.some(e => e.service_jobs?.owner !== shopId ||
      (e.service_jobs.shop_id !== null && e.service_jobs.shop_id !== shopId) || !e.fingerprint)) return null;
  const outcomes = events.filter(e => e.event_type === 'OUTCOME_RECORDED');
  const byId = new Map(outcomes.map(e => [e.fingerprint, e]));
  if (!outcomes.length || byId.size !== outcomes.length) return null;
  const superseded = new Set();
  for (const event of outcomes) {
    const prior = event.supersedes_event_fingerprint;
    if (prior) {
      if (!byId.has(prior) || superseded.has(prior)) return null;
      superseded.add(prior);
    }
  }
  const leaves = outcomes.filter(e => !superseded.has(e.fingerprint));
  if (leaves.length !== 1) return null;
  const active = leaves[0];
  // A disconnected cycle can otherwise conceal malformed history.
  const visited = new Set();
  for (let e = active; e; e = byId.get(e.supersedes_event_fingerprint)) {
    if (visited.has(e.fingerprint)) return null;
    visited.add(e.fingerprint);
  }
  if (visited.size !== outcomes.length) return null;
  const completion = events.find(e => e.event_type === 'REPAIR_COMPLETED' &&
    e.fingerprint === active.completion_event_fingerprint);
  if (!completion || !active.verified_case_fingerprint ||
      completion.verified_case_fingerprint !== active.verified_case_fingerprint) return null;
  return { active, correctionCount: outcomes.length - 1 };
}

async function validateActiveFeedback(client, input = []) {
  const candidates = input.filter(row => row.metadata?.trustedForTraining === true &&
    row.metadata?.source === 'confirmed_repair_case' && safeId(row.request_id) &&
    safeId(row.metadata?.shopId) && row.labels?.confirmedRepairCase?.fingerprint &&
    row.labels.confirmedRepairCase.sourceEventFingerprint &&
    row.labels.confirmedRepairCase.verifiedCaseFingerprint);
  const allIds = [...new Set(candidates.map(row => row.request_id))];
  const ids = allIds.slice(0, MAX_JOBS);
  let partial = ids.length < allIds.length;
  const histories = new Map();
  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    let result;
    try {
      result = await client.from('job_outcome_events')
        .select('job_id,event_type,fingerprint,verified_case_fingerprint,completion_event_fingerprint,supersedes_event_fingerprint,verdict:outcome->>result,service_jobs!inner(shop_id,owner:payload->>shopId)', { count: 'exact' })
        .in('job_id', ids.slice(offset, offset + BATCH_SIZE)).limit(MAX_EVENTS);
    } catch (_) { throw unavailable(); }
    if (!result || result.error || !Array.isArray(result.data) || !Number.isInteger(result.count)) throw unavailable();
    // Never use a truncated event history as proof of a current outcome.
    if (result.count !== result.data.length) { partial = true; continue; }
    for (const event of result.data) {
      if (!histories.has(event.job_id)) histories.set(event.job_id, []);
      histories.get(event.job_id).push(event);
    }
  }
  const rows = candidates.filter(row => {
    const current = activeHistory(histories.get(row.request_id) || [], row.metadata.shopId);
    if (!current) return false;
    const { active, correctionCount } = current;
    const confirmed = row.labels.confirmedRepairCase;
    const assessment = row.labels.mechanicAssessment;
    const verdict = { CORRECT: ['correct', true], WRONG: ['wrong', false], PARTIAL: ['partial', null] }[active.verdict];
    return !!verdict && confirmed.sourceEventFingerprint === active.fingerprint &&
      confirmed.verifiedCaseFingerprint === active.verified_case_fingerprint &&
      confirmed.correctionCount === correctionCount &&
      assessment?.diagnosisCorrect === verdict[0] && assessment.fixWorked === verdict[1];
  });
  return { rows, partial };
}

module.exports = { validateActiveFeedback };
