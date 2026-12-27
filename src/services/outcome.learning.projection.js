const { getJob } = require('./job.lifecycle');
const { getJobOutcomeEvents } = require('./job.outcome.events');
const { deriveActiveOutcomeEvent, buildConfirmedRepairCase } = require('../core/evidence/confirmed.repair.case');
const { vehicleWithoutIdentifier } = require('./vehicle.identifier');

// The append-only outcome event is the durable retry intent. A retry only
// materializes the current event; it never appends or changes outcome history.
async function projectActiveOutcome(jobId, shopId, expectedFingerprint) {
  const job = await getJob(jobId, shopId, { strict: true, fresh: true });
  if (!job) return { learningIngested: false, learningStatus: 'NOT_FOUND' };
  try {
    const events = await getJobOutcomeEvents(jobId, shopId, { complete: true });
    const active = deriveActiveOutcomeEvent(events);
    if (!active || active.fingerprint !== expectedFingerprint) {
      return { learningIngested: false, learningStatus: 'SUPERSEDED' };
    }
    const confirmedRepairCase = buildConfirmedRepairCase(job, events);
    const { feedbackLoop } = require('../core/learning');
    await feedbackLoop.recordConfirmedOutcome({
      confirmedRepairCase,
      aiRecommendation: job.diagnosis?.result || null,
      vehicle: vehicleWithoutIdentifier(job.vehicle),
      mechanicId: active.outcome?.recordedBy || null,
      shopId
    });
    const after = deriveActiveOutcomeEvent(await getJobOutcomeEvents(jobId, shopId, { complete: true }));
    return after?.fingerprint === expectedFingerprint
      ? { learningIngested: true, learningStatus: 'CURRENT' }
      : { learningIngested: false, learningStatus: 'SUPERSEDED' };
  } catch (_) {
    console.warn('[OutcomeLearning] projection pending; authoritative outcome unchanged');
    return {
      learningIngested: false,
      learningStatus: 'PENDING',
      learningError: 'Learning projection unavailable; retry reconciliation for the current outcome.'
    };
  }
}

module.exports = { projectActiveOutcome };
