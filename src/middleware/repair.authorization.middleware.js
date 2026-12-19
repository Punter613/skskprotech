'use strict';

const { evaluateRepairAuthorization } = require('../core/orchestrator/repair.authorization.guard');

function verificationPayloadFromJob(job = {}) {
  const verification = job.verification || {};
  const confirmedCause = typeof verification.confirmedCause === 'string' ? verification.confirmedCause.trim() : '';
  const statusVerified = job.status === 'VERIFIED';
  const diagnosisVerified = statusVerified && verification.confirmed === true;
  return {
    diagnosisVerified,
    verificationStatus: statusVerified ? 'VERIFIED' : 'UNVERIFIED',
    verifiedFaults: (diagnosisVerified && confirmedCause) ? [{
      component: confirmedCause,
      cause: confirmedCause,
      finding: typeof verification.conclusion === 'string' ? verification.conclusion.trim() : ''
    }] : [],
    diagnosticTests: job.tests || [],
    evidenceTestIds: verification.evidenceTestIds || []
  };
}

function authorizeJobRepair(job = {}) {
  return evaluateRepairAuthorization(verificationPayloadFromJob(job));
}

module.exports = { verificationPayloadFromJob, authorizeJobRepair };
