// Synthetic committed histories for legacy search fixtures. Tests of failed
// projection supply their ledger explicitly; it is never inferred in runtime.
function fixtureLedger(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!row.metadata?.trustedForTraining || !row.labels?.confirmedRepairCase?.verifiedCaseFingerprint) continue;
    if (!groups.has(row.request_id)) groups.set(row.request_id, []);
    groups.get(row.request_id).push(row);
  }
  return [...groups].flatMap(([job, items]) => {
    items.sort((a,b)=>a.labels.confirmedRepairCase.correctionCount-b.labels.confirmedRepairCase.correctionCount);
    const shop = items[0].metadata.shopId;
    const verified = items[0].labels.confirmedRepairCase.verifiedCaseFingerprint;
    const base = { job_id:job, verified_case_fingerprint:verified, service_jobs:{shop_id:shop,owner:shop} };
    const completion = 'completion-'+job;
    let previous = null;
    return [{...base,event_type:'REPAIR_COMPLETED',fingerprint:completion},...items.map(row=>{
      const event = {...base,event_type:'OUTCOME_RECORDED',fingerprint:row.labels.confirmedRepairCase.sourceEventFingerprint,completion_event_fingerprint:completion,supersedes_event_fingerprint:previous,verdict:row.labels.mechanicAssessment.diagnosisCorrect.toUpperCase()};
      previous=event.fingerprint;
      return event;
    })];
  });
}
module.exports = { fixtureLedger };
