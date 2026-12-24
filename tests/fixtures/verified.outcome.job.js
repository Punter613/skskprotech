'use strict';

function verifiedJobPayload(jobId) {
  const { buildDiagnosticEvidencePacket } = require('../../src/core/evidence/diagnostic.evidence.packet');
  const { buildVerifiedCase } = require('../../src/core/evidence/verified.case');

  const evidencePacket = buildDiagnosticEvidencePacket({
    vin: 'KNDJC735785123456',
    mileage: 150000,
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento', engine: '3.8L', drivetrain: '4WD' },
    customerObservations: ['bump on accelerator release'],
    mechanicObservations: ['CV axles replaced'],
    dtcs: ['P0300'],
    evidenceAvailable: true
  });

  const confirmedCause = 'Worn outer CV joint';
  const job = {
    jobId,
    status: 'VERIFIED',
    // Release steps need a valid VIN on the job (owner ruling, Dec 23 2026).
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento', vin: 'KNDJC735785123456' },
    diagnosis: {
      result: { primaryCause: confirmedCause, probability: [{ cause: confirmedCause, likelihood: 80 }] },
      evidencePacket,
      revision: 1
    },
    tests: [{
      id: 'T1',
      name: 'Axle rotation test',
      result: 'clicking on turn',
      evidenceRole: 'CONFIRMS',
      confirmedFault: confirmedCause,
      recordedAt: '2026-08-15T00:00:00.000Z'
    }],
    verification: {
      confirmed: true,
      confirmedCause,
      conclusion: 'Clicking isolated to CV joint',
      evidenceTestIds: ['T1'],
      diagnosisRevision: 1,
      notes: '',
      verifiedAt: '2026-08-15T00:01:00.000Z'
    },
    estimate: null,
    invoice: null
  };
  job.verifiedCase = buildVerifiedCase(job);
  return job;
}

module.exports = { verifiedJobPayload };
