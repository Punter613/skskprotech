const test = require('node:test');
const assert = require('node:assert/strict');

process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test-key';

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports
  };
}

const diagnosticPayload = JSON.stringify({
  urgency: 'soon',
  safetyRisk: false,
  primaryCause: 'Cylinder 1 ignition fault requires confirmation',
  secondaryCauses: ['Spark plug fault'],
  codeExplanations: { P0301: 'Cylinder 1 misfire detected' },
  probability: [
    { cause: 'Ignition coil fault', likelihood: 70 },
    { cause: 'Spark plug fault', likelihood: 30 }
  ],
  knownIssues: [],
  repairSteps: [],
  proTips: [],
  recommendedTests: ['Swap cylinder 1 ignition coil with another cylinder and recheck misfire counts'],
  additionalChecks: [],
  estimatedRepairTime: 'N/A',
  notes: 'Confirm the fault before repair.'
});

const estimatePayload = JSON.stringify({
  priority: 'medium',
  diagnosis: 'Verified cylinder 1 ignition coil fault',
  estimatedHours: 1,
  candidates: [{
    cause: 'Cylinder 1 ignition coil fault',
    component: 'ignition coil',
    modelConfidence: 90,
    evidenceRefs: [],
    contradictions: [],
    confirmationTests: [],
    evidenceClass: 'MODEL_INFERENCE',
    factorySupported: false,
    mechanicSupported: false,
    measuredSupported: false,
    confirmationRequired: false,
    confirmed: true,
    repairAuthorized: true
  }],
  repairActions: ['Replace verified failed ignition coil'],
  repairSteps: ['Replace verified failed ignition coil'],
  proTips: [],
  additionalChecks: [],
  notes: 'Scope follows technician verification.'
});

let aiCalls = 0;
let modelRiskForTest = false;
stubModule('../src/services/ai/aiClient', {
  aiChat: async payload => {
    aiCalls += 1;
    const prompt = payload?.messages?.map(m => m.content).join('\n') || '';
    const content = prompt.includes('EVIDENCE LEDGER:') ? estimatePayload : modelRiskForTest ? JSON.stringify({...JSON.parse(diagnosticPayload),safetyRisk:true,notes:'MODEL_ONLY_UNTRUSTED_ADVICE'}) : diagnosticPayload;
    return { choices: [{ message: { content } }], model: 'test-model', _provider: 'test' };
  }
});

stubModule('../src/services/vehicle.warmup', {
  resolveVehicleProfile: async (vin, vehicle = {}) => vehicle,
  waitForVehicleWarmup: async () => ({ status: 'TEST_STUB' })
});

stubModule('../src/services/vehicle.evidence', {
  collectVehicleEvidence: async () => ({
    available: false,
    oem: { references: [] },
    tsbs: { references: [] },
    recalls: [],
    knownIssues: [],
    sources: [],
    errors: []
  }),
  selectRelevantTsbs: () => []
});

const { createLifecycleTestApp } = require('./helpers/lifecycle.http.app');

async function withServer(run) {
  const app = createLifecycleTestApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function post(base, path, body) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const json = await response.json();
  return { status: response.status, body: json, replayed: response.headers.get('idempotent-replayed') };
}

async function get(base, path) {
  const response = await fetch(`${base}${path}`);
  const json = await response.json();
  return { status: response.status, body: json };
}

function resetJobs() {
  global.__jobs = {};
  aiCalls = 0;
  modelRiskForTest = false;
}

const fixture = {
  vehicle: { year: 2016, make: 'Chevrolet', model: 'Malibu', engine: '2.5L' },
  customerStates: ['Check-engine light and rough idle'],
  obdCodes: ['P0301'],
  mechanicNotices: ['No parts replaced yet']
};

const CONFIRMED_COIL_FAULT = 'Cylinder 1 ignition coil failure';

function confirmingCoilTest(overrides = {}) {
  return {
    name: 'Swap cylinder 1 ignition coil',
    result: 'misfire moved to swapped cylinder',
    notes: 'Fault followed coil',
    evidenceRole: 'CONFIRMS',
    confirmedFault: CONFIRMED_COIL_FAULT,
    ...overrides
  };
}

test.beforeEach(resetJobs);

test('HTTP lifecycle: Diagnose -> confirmation-grade Test -> VERIFY -> Estimate', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    assert.equal(diagnosed.status, 200);
    assert.ok(diagnosed.body.jobId);
    assert.ok(diagnosed.body.result.recommendedTests.length > 0);
    const jobId = diagnosed.body.jobId;

    const afterDiagnosis = await get(base, `/api/jobs/${jobId}`);
    assert.equal(afterDiagnosis.body.status, 'TESTING');

    const recorded = await post(base, `/api/jobs/${jobId}/tests`, confirmingCoilTest());
    assert.equal(recorded.status, 201);
    assert.equal(recorded.body.status, 'TESTING');
    assert.ok(recorded.body.test.id);
    assert.equal(recorded.body.test.evidenceRole, 'CONFIRMS');
    assert.equal(recorded.body.test.confirmedFault, CONFIRMED_COIL_FAULT);

    const prematureEstimate = await post(base, '/api/estimateHeuristic', { jobId });
    assert.equal(prematureEstimate.status, 409);
    assert.equal(prematureEstimate.body.jobId, jobId);

    const verifyRequest = {
      confirmed: true,
      confirmedCause: CONFIRMED_COIL_FAULT,
      conclusion: 'Misfire moved with the selected coil swap test, confirming the coil as the fault.',
      notes: 'Misfire moved with coil swap',
      evidenceTestIds: [recorded.body.test.id]
    };
    const beforeVerify = await get(base, '/api/jobs/' + jobId);
    const verified = await post(base, '/api/jobs/' + jobId + '/verify', verifyRequest);
    assert.equal(verified.status, 200);
    assert.equal(verified.body.status, 'VERIFIED');
    assert.equal(verified.body.estimateReady, true);
    assert.equal(verified.body.verification.diagnosisRevision, 1);
    assert.deepEqual(verified.body.verification.evidenceTestIds, [recorded.body.test.id]);
    assert.deepEqual(verified.body.verifiedCase.verification.evidenceTestIds, [recorded.body.test.id]);
    assert.equal(verified.body.verifiedCase.verification.diagnosisRevision, 1);

    const committed = await get(base, '/api/jobs/' + jobId);
    assert.equal(committed.body.job.revision, beforeVerify.body.job.revision + 1);
    assert.deepEqual(await post(base, '/api/jobs/' + jobId + '/verify', verifyRequest), verified);
    assert.equal((await post(base, '/api/jobs/' + jobId + '/verify', {...verifyRequest, notes:'conflicting replay'})).status,409);
    assert.deepEqual((await get(base, '/api/jobs/' + jobId)).body.job, committed.body.job);

    const estimated = await post(base, '/api/estimateHeuristic', { jobId, laborRate: 65, partsCost: 80 });
    assert.equal(estimated.status, 200);
    assert.ok(estimated.body.estimate);

    const finalJob = await get(base, `/api/jobs/${jobId}`);
    assert.equal(finalJob.body.status, 'ESTIMATED');
    assert.ok(finalJob.body.estimate);
  });
});

test('HTTP lifecycle: placeholder test results do not count as evidence', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    const jobId = diagnosed.body.jobId;

    for (const result of ['?', 'unknown', 'N/A']) {
      const recorded = await post(base, `/api/jobs/${jobId}/tests`, {
        name: 'Swap cylinder 1 ignition coil',
        result
      });
      assert.equal(recorded.status, 409);
      assert.match(recorded.body.error, /actual observation or measurement|placeholders/i);
    }

    const job = await get(base, `/api/jobs/${jobId}`);
    assert.equal(job.body.job.tests.length, 0);
  });
});

test('HTTP lifecycle: VERIFY is refused until a confirmation test is recorded', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    assert.equal(diagnosed.status, 200);
    const jobId = diagnosed.body.jobId;

    const verify = await post(base, `/api/jobs/${jobId}/verify`, {
      confirmed: true,
      confirmedCause: CONFIRMED_COIL_FAULT,
      conclusion: 'Coil swap confirmed the failure.',
      evidenceTestIds: ['missing-test']
    });
    assert.equal(verify.status, 409);
    assert.match(verify.body.error, /recorded test|persisted/i);

    const estimate = await post(base, '/api/estimateHeuristic', { jobId });
    assert.equal(estimate.status, 409);

    const job = await get(base, `/api/jobs/${jobId}`);
    assert.equal(job.body.status, 'TESTING');
    assert.equal(job.body.job.verification, null);
  });
});

test('HTTP lifecycle: positive VERIFY requires an explicit confirmed cause after testing', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    assert.equal(diagnosed.status, 200);
    const jobId = diagnosed.body.jobId;

    const recorded = await post(base, `/api/jobs/${jobId}/tests`, confirmingCoilTest());
    assert.equal(recorded.status, 201);

    for (const confirmedCause of [undefined, '   ']) {
      const body = {
        confirmed: true,
        conclusion: 'Misfire moved with the selected coil test.',
        evidenceTestIds: [recorded.body.test.id]
      };
      if (confirmedCause !== undefined) body.confirmedCause = confirmedCause;

      const verify = await post(base, `/api/jobs/${jobId}/verify`, body);
      assert.equal(verify.status, 409);
      assert.equal(verify.body.status, 'TESTING');
      assert.match(verify.body.error, /explicit confirmed cause\/fault/i);
    }

    const job = await get(base, `/api/jobs/${jobId}`);
    assert.equal(job.body.status, 'TESTING');
    assert.equal(job.body.job.verification, null);

    const estimate = await post(base, '/api/estimateHeuristic', { jobId });
    assert.equal(estimate.status, 409);
  });
});

test('HTTP lifecycle: positive VERIFY requires selected persisted evidence and mechanic conclusion', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    const jobId = diagnosed.body.jobId;
    const recorded = await post(base, `/api/jobs/${jobId}/tests`, confirmingCoilTest());
    assert.equal(recorded.status, 201);

    const noEvidence = await post(base, `/api/jobs/${jobId}/verify`, {
      confirmed: true,
      confirmedCause: CONFIRMED_COIL_FAULT,
      conclusion: 'Misfire moved with coil swap.'
    });
    assert.equal(noEvidence.status, 409);
    assert.match(noEvidence.body.error, /confirmation-grade test/i);

    const foreignEvidence = await post(base, `/api/jobs/${jobId}/verify`, {
      confirmed: true,
      confirmedCause: CONFIRMED_COIL_FAULT,
      conclusion: 'Misfire moved with coil swap.',
      evidenceTestIds: ['not-this-job']
    });
    assert.equal(foreignEvidence.status, 409);
    assert.match(foreignEvidence.body.error, /persisted on this job/i);

    const noConclusion = await post(base, `/api/jobs/${jobId}/verify`, {
      confirmed: true,
      confirmedCause: CONFIRMED_COIL_FAULT,
      evidenceTestIds: [recorded.body.test.id]
    });
    assert.equal(noConclusion.status, 409);
    assert.match(noConclusion.body.error, /mechanic conclusion/i);

    const job = await get(base, `/api/jobs/${jobId}`);
    assert.equal(job.body.status, 'TESTING');
    assert.equal(job.body.job.verification, null);
  });
});

test('HTTP lifecycle: neutral/supporting/refuting evidence can rerank but cannot unlock VERIFY', async () => {
  await withServer(async base => {
    for (const evidenceRole of ['NEUTRAL', 'SUPPORTS', 'REFUTES']) {
      resetJobs();
      const diagnosed = await post(base, '/api/diagnose', fixture);
      const jobId = diagnosed.body.jobId;
      const recorded = await post(base, `/api/jobs/${jobId}/tests`, {
        name: 'Road-test torque reversal observation',
        result: 'Mechanical driveline impact reproduced during throttle release and torque reversal.',
        evidenceRole
      });
      assert.equal(recorded.status, 201);
      assert.equal(recorded.body.test.evidenceRole, evidenceRole);

      const verify = await post(base, `/api/jobs/${jobId}/verify`, {
        confirmed: true,
        confirmedCause: 'Worn propeller shaft U-joint',
        conclusion: 'Road test points toward the driveline.',
        evidenceTestIds: [recorded.body.test.id]
      });
      assert.equal(verify.status, 409);
      assert.match(verify.body.error, /CONFIRMS|confirmation-grade/i);

      const job = await get(base, `/api/jobs/${jobId}`);
      assert.equal(job.body.status, 'TESTING');
      assert.equal(job.body.job.verification, null);

      const estimate = await post(base, '/api/estimateHeuristic', { jobId });
      assert.equal(estimate.status, 409);
    }
  });
});

test('HTTP lifecycle: CONFIRMS evidence must name the fault at test-save time', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    const jobId = diagnosed.body.jobId;

    const recorded = await post(base, `/api/jobs/${jobId}/tests`, {
      name: 'Coil swap',
      result: 'misfire moved with coil',
      evidenceRole: 'CONFIRMS'
    });
    assert.equal(recorded.status, 409);
    assert.match(recorded.body.error, /must name the exact fault/i);

    const job = await get(base, `/api/jobs/${jobId}`);
    assert.equal(job.body.job.tests.length, 0);
  });
});

test('HTTP lifecycle: positive VERIFY fault must match selected CONFIRMS evidence', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    const jobId = diagnosed.body.jobId;
    const recorded = await post(base, `/api/jobs/${jobId}/tests`, confirmingCoilTest());
    assert.equal(recorded.status, 201);

    const verify = await post(base, `/api/jobs/${jobId}/verify`, {
      confirmed: true,
      confirmedCause: 'Cylinder 1 spark plug failure',
      conclusion: 'Trying to bind a different fault to the same test.',
      evidenceTestIds: [recorded.body.test.id]
    });
    assert.equal(verify.status, 409);
    assert.match(verify.body.error, /must exactly match/i);

    const job = await get(base, `/api/jobs/${jobId}`);
    assert.equal(job.body.status, 'TESTING');
    assert.equal(job.body.job.verification, null);
  });
});

test('HTTP lifecycle: request-body verification cannot bypass persisted job state', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    const jobId = diagnosed.body.jobId;

    const bypass = await post(base, '/api/estimateHeuristic', {
      jobId,
      diagnosisVerified: true,
      verificationStatus: 'VERIFIED',
      verifiedFaults: [CONFIRMED_COIL_FAULT]
    });

    assert.equal(bypass.status, 409);
    assert.equal(bypass.body.jobId, jobId);
    assert.equal(aiCalls, 1, 'only Diagnose may call AI before persisted VERIFY');
  });
});

test('HTTP lifecycle: unverified diagnosis returns a best diagnosis but cannot unlock Estimate', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    assert.equal(diagnosed.status, 200);
    const jobId = diagnosed.body.jobId;

    const fallback = await post(base, `/api/jobs/${jobId}/unverified-diagnosis`, {});
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.status, 'TESTING');
    assert.equal(fallback.body.safetyDisposition, 'NO_RECORDED_HOLD');
    assert.equal(fallback.body.diagnosisState, 'UNVERIFIED_DIAGNOSIS');
    assert.equal(fallback.body.unverifiedDiagnosis.state, 'UNVERIFIED_DIAGNOSIS');
    assert.equal(fallback.body.unverifiedDiagnosis.mostLikelyCause, 'Cylinder 1 ignition fault requires confirmation');
    assert.equal(fallback.body.unverifiedDiagnosis.physicallyVerified, false);
    assert.equal(fallback.body.unverifiedDiagnosis.repairAuthorized, false);
    assert.equal(fallback.body.unverifiedDiagnosis.estimateReady, false);
    assert.equal(fallback.body.unverifiedDiagnosis.learningEligible, false);
    assert.match(fallback.body.unverifiedDiagnosis.warning, /not been physically verified/i);
    assert.equal(fallback.body.verifiedCase, null);
    assert.equal(fallback.body.estimateReady, false);
    assert.equal(aiCalls, 1, 'fallback must use persisted diagnosis/evidence rather than minting a second unverifiable model answer');

    const estimate = await post(base, '/api/estimateHeuristic', {
      jobId,
      diagnosisVerified: true,
      verificationStatus: 'UNVERIFIED_DIAGNOSIS',
      verifiedFaults: [fallback.body.unverifiedDiagnosis.mostLikelyCause]
    });
    assert.equal(estimate.status, 409);

    const job = await get(base, `/api/jobs/${jobId}`);
    assert.equal(job.body.job.status, 'TESTING');
    assert.equal(job.body.job.verification, null);
    assert.equal(job.body.job.verifiedCase, undefined);
    assert.equal(job.body.unverifiedDiagnosis.state, 'UNVERIFIED_DIAGNOSIS');
  });
});

test('HTTP lifecycle: later physical VERIFY supersedes but never converts UNVERIFIED_DIAGNOSIS into verified truth', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    const jobId = diagnosed.body.jobId;

    const fallback = await post(base, `/api/jobs/${jobId}/unverified-diagnosis`, {});
    assert.equal(fallback.status, 200);

    const noTestVerify = await post(base, `/api/jobs/${jobId}/verify`, {
      confirmed: true,
      confirmedCause: fallback.body.unverifiedDiagnosis.mostLikelyCause,
      conclusion: 'SKSK said it was likely.',
      evidenceTestIds: []
    });
    assert.equal(noTestVerify.status, 409);

    const recorded = await post(base, `/api/jobs/${jobId}/tests`, confirmingCoilTest());
    assert.equal(recorded.status, 201);

    const afterNewEvidence = await get(base, `/api/jobs/${jobId}`);
    assert.equal(afterNewEvidence.body.job.unverifiedDiagnosis.stale, true);
    assert.equal(afterNewEvidence.body.job.unverifiedDiagnosis.supersededBy, 'NEW_TEST_EVIDENCE');

    const verified = await post(base, `/api/jobs/${jobId}/verify`, {
      confirmed: true,
      confirmedCause: CONFIRMED_COIL_FAULT,
      conclusion: 'Misfire moved with the selected coil swap test, physically confirming the coil fault.',
      evidenceTestIds: [recorded.body.test.id]
    });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.status, 'VERIFIED');
    assert.equal(verified.body.verifiedCase.stage, 'VERIFIED');
    assert.equal(verified.body.verifiedCase.verification.confirmedCause, CONFIRMED_COIL_FAULT);
    assert.ok(!JSON.stringify(verified.body.verifiedCase).includes('UNVERIFIED_DIAGNOSIS'));

    const job = await get(base, `/api/jobs/${jobId}`);
    assert.equal(job.body.job.unverifiedDiagnosis.state, 'UNVERIFIED_DIAGNOSIS');
    assert.equal(job.body.job.unverifiedDiagnosis.supersededBy, 'VERIFIED_CASE');
    assert.ok(job.body.job.unverifiedDiagnosis.supersededAt);
    assert.equal(job.body.job.verifiedCase.verification.confirmedCause, CONFIRMED_COIL_FAULT);
  });
});


test('HTTP lifecycle: Diagnose ignores client-supplied jobId and cannot overwrite an existing lifecycle', async () => {
  await withServer(async base => {
    const original = await post(base, '/api/diagnose', fixture);
    const originalId = original.body.jobId;
    const recorded = await post(base, `/api/jobs/${originalId}/tests`, confirmingCoilTest());
    const verified = await post(base, `/api/jobs/${originalId}/verify`, {
      confirmed: true,
      confirmedCause: CONFIRMED_COIL_FAULT,
      conclusion: 'Physical test confirmed the persisted fault.',
      evidenceTestIds: [recorded.body.test.id]
    });
    assert.equal(verified.status, 200);
    const estimated = await post(base, '/api/estimateHeuristic', { jobId: originalId, laborRate: 65, partsCost: 80 });
    assert.equal(estimated.status, 200);

    const before = await get(base, `/api/jobs/${originalId}`);
    const attack = await post(base, '/api/diagnose', {
      ...fixture,
      jobId: originalId,
      customer: { name: 'overwrite attempt' },
      customerStates: ['different complaint']
    });
    assert.equal(attack.status, 200);
    assert.notEqual(attack.body.jobId, originalId);

    const after = await get(base, `/api/jobs/${originalId}`);
    assert.equal(after.body.job.status, before.body.job.status);
    assert.deepEqual(after.body.job.estimate, before.body.job.estimate);
    assert.deepEqual(after.body.job.verification, before.body.job.verification);
    assert.deepEqual(after.body.job.verifiedCase, before.body.job.verifiedCase);
    assert.deepEqual(after.body.job.customer, before.body.job.customer);
  });
});

test('HTTP lifecycle: Verify cannot re-enter or mutate an ESTIMATED lifecycle', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    const jobId = diagnosed.body.jobId;
    const recorded = await post(base, `/api/jobs/${jobId}/tests`, confirmingCoilTest());
    const verified = await post(base, `/api/jobs/${jobId}/verify`, {
      confirmed: true,
      confirmedCause: CONFIRMED_COIL_FAULT,
      conclusion: 'Physical test confirmed the persisted fault.',
      evidenceTestIds: [recorded.body.test.id]
    });
    assert.equal(verified.status, 200);
    const estimated = await post(base, '/api/estimateHeuristic', { jobId, laborRate: 65, partsCost: 80 });
    assert.equal(estimated.status, 200);

    const before = await get(base, `/api/jobs/${jobId}`);
    const rejected = await post(base, `/api/jobs/${jobId}/verify`, {
      confirmed: false,
      conclusion: 'attempt to reopen completed verification'
    });
    assert.equal(rejected.status, 409);
    assert.match(rejected.body.error, /verification is unavailable while job is ESTIMATED/i);

    const after = await get(base, `/api/jobs/${jobId}`);
    assert.equal(after.body.job.status, 'ESTIMATED');
    assert.deepEqual(after.body.job.estimate, before.body.job.estimate);
    assert.deepEqual(after.body.job.verification, before.body.job.verification);
    assert.deepEqual(after.body.job.verifiedCase, before.body.job.verifiedCase);
  });
});

test('odometer survives diagnosis and job retrieval as unknown, zero, or observed mileage', async () => {
  await withServer(async base => {
    for (const mileage of [undefined, 0, 150000]) {
      const diagnosed = await post(base, '/api/diagnose', { ...fixture, mileage });
      assert.equal(diagnosed.status, 200);
      const recalled = await get(base, `/api/jobs/${diagnosed.body.jobId}`);
      assert.equal(recalled.status, 200);
      assert.equal(recalled.body.job.vehicle.mileage, mileage ?? null);
    }
  });
});


test('SAF-003: persisted provisional safety hold is not a diagnostic candidate', async () => {
  await withServer(async base => {
    const diagnosed=await post(base,'/api/diagnose',{...fixture,vehicle:{...fixture.vehicle,componentData:{brakes:{padThicknessMm:1.5}}}});
    assert.equal(diagnosed.status,200,JSON.stringify(diagnosed.body));
    const jobId=diagnosed.body.jobId;
    assert.ok(jobId);
    const hold=diagnosed.body.result;
    assert.equal(hold.primaryCause,'');
    assert.equal(hold.driveDisposition,'DO_NOT_DRIVE');
    assert.equal(hold.diagnosisGenerated,false);
    assert.equal(hold.repairAuthorized,false);
    const stored=await get(base,`/api/jobs/${jobId}`);
    assert.equal(stored.body.job.diagnosis.result.safetyAuthority,'DETERMINISTIC_PROVISIONAL_HOLD');
    assert.equal(stored.body.job.diagnosis.result.primaryCause,'');
    assert.equal(stored.body.job.diagnosis.evidencePacket.deterministic.safetyTriggered,true);
    const unverified=await post(base,`/api/jobs/${jobId}/unverified-diagnosis`,{});
    assert.equal(unverified.status,409,JSON.stringify(unverified.body));
    const recorded=await post(base,`/api/jobs/${jobId}/tests`,confirmingCoilTest());
    assert.equal(recorded.status,201,JSON.stringify(recorded.body));
    const verified=await post(base,`/api/jobs/${jobId}/verify`,{confirmed:true,confirmedCause:CONFIRMED_COIL_FAULT,conclusion:'Fault followed coil',evidenceTestIds:[recorded.body.test.id]});
    assert.equal(verified.status,409,JSON.stringify(verified.body));
    assert.equal((await get(base,`/api/jobs/${jobId}`)).body.status,'TESTING');
  });
});


test('SAF-001A: reported-only hold persists without a diagnostic candidate or request-derived advice', async () => {
  await withServer(async base => {
    const marker='UNTRUSTED_CONFIG_INSTRUCTION';
    const diagnosed=await post(base,'/api/diagnose',{...fixture,
      vehicle:{...fixture.vehicle,engine:marker},customerStates:['brake pedal sinks to floor']});
    assert.equal(diagnosed.status,200,JSON.stringify(diagnosed.body));
    const jobId=diagnosed.body.jobId;
    assert.ok(jobId);
    const result=diagnosed.body.result;
    assert.equal(result.safetyAuthority,'DETERMINISTIC_REPORTED_HOLD');
    assert.equal(result.driveDisposition,'DO_NOT_DRIVE');
    assert.equal(result.repairAuthorized,false);
    assert.equal(result.diagnosisGenerated,false);
    assert.equal(result.primaryCause,'');
    assert.deepEqual(result.probability,[]);
    assert.deepEqual(result.repairSteps,[]);
    assert.doesNotMatch(JSON.stringify(diagnosed.body),/UNTRUSTED_CONFIG_INSTRUCTION/);
    const persisted=await get(base,`/api/jobs/${jobId}`);
    assert.deepEqual(persisted.body.job.diagnosis.result,result);
    assert.equal(result.vehicleConfiguration.vinStatus,'MANUAL_UNVERIFIED');
    assert.equal(result.vehicleConfiguration.engineStatus,'MANUAL_UNVERIFIED');
    assert.equal(result.vehicleConfiguration.drivetrainStatus,'UNKNOWN');
    assert.deepEqual(persisted.body.job.diagnosis.evidencePacket.vehicleConfiguration,result.vehicleConfiguration);
    assert.equal(persisted.body.job.diagnosis.evidencePacket.deterministic.safetyTriggered,true);
    assert.equal((await post(base,`/api/jobs/${jobId}/unverified-diagnosis`,{})).status,409);
    const recorded=await post(base,`/api/jobs/${jobId}/tests`,confirmingCoilTest());
    assert.equal(recorded.status,201);
    const verified=await post(base,`/api/jobs/${jobId}/verify`,{confirmed:true,confirmedCause:CONFIRMED_COIL_FAULT,conclusion:'Fault followed coil',evidenceTestIds:[recorded.body.test.id]});
    assert.equal(verified.status,409);
    assert.equal((await get(base,`/api/jobs/${jobId}`)).body.status,'TESTING');
  });
});


test('SAF-001B: model precautionary hold persists without falsely claiming deterministic evidence',async()=>{
 await withServer(async base=>{
   modelRiskForTest=true;
   const diagnosed=await post(base,'/api/diagnose',fixture);
   assert.equal(diagnosed.status,200,JSON.stringify(diagnosed.body));
   const jobId=diagnosed.body.jobId;
   const result=diagnosed.body.result;
   assert.equal(result.safetyAuthority,'MODEL_SIGNAL_PRECAUTIONARY_HOLD');
   assert.equal(result.safetyTriage,'PRECAUTIONARY');
   assert.equal(result.driveDisposition,'DO_NOT_DRIVE');
   assert.equal(result.diagnosisGenerated,false);
   assert.equal(result.repairAuthorized,false);
   assert.equal(result.primaryCause,'');
   assert.match(result.safetyWarning,/not been independently verified/i);
   assert.doesNotMatch(JSON.stringify(diagnosed.body),/MODEL_ONLY_UNTRUSTED_ADVICE/);
   const stored=await get(base,`/api/jobs/${jobId}`);
   assert.deepEqual(stored.body.job.diagnosis.result,result);
   assert.equal(result.vehicleConfiguration.policy,'PROVE_COMPONENT_EXISTS_OR_QUALIFY_IF_EQUIPPED');
   assert.equal(result.vehicleConfiguration.vinStatus,'MANUAL_UNVERIFIED');
   assert.equal(result.vehicleConfiguration.engineStatus,'MANUAL_UNVERIFIED');
   assert.equal(result.vehicleConfiguration.drivetrainStatus,'UNKNOWN');
   assert.deepEqual(stored.body.job.diagnosis.evidencePacket.vehicleConfiguration,result.vehicleConfiguration);
   assert.equal(stored.body.job.diagnosis.evidencePacket.deterministic.safetyTriggered,false);
   assert.equal((await post(base,`/api/jobs/${jobId}/unverified-diagnosis`,{})).status,409);
   const recorded=await post(base,`/api/jobs/${jobId}/tests`,confirmingCoilTest());
   assert.equal(recorded.status,201);
   const verified=await post(base,`/api/jobs/${jobId}/verify`,{confirmed:true,confirmedCause:CONFIRMED_COIL_FAULT,conclusion:'Fault followed coil',evidenceTestIds:[recorded.body.test.id]});
   assert.equal(verified.status,409);
   assert.equal((await get(base,`/api/jobs/${jobId}`)).body.status,'TESTING');
 });
});

test('HTTP lifecycle: legacy partial VERIFIED cannot estimate before exact recovery', async () => {
  await withServer(async base => {
    const diagnosed=await post(base,'/api/diagnose',fixture);
    assert.equal(diagnosed.status,200);
    const jobId=diagnosed.body.jobId;
    const recorded=await post(base,'/api/jobs/'+jobId+'/tests',confirmingCoilTest());
    const request={confirmed:true,confirmedCause:CONFIRMED_COIL_FAULT,conclusion:'Fault followed the coil',evidenceTestIds:[recorded.body.test.id]};
    // Model the historical durable state after the successful first write.
    const {patchJob,getJob}=require('../src/services/job.lifecycle');
    const before=await getJob(jobId);
    const verifiedAt=new Date().toISOString();
    await patchJob(jobId,{status:'VERIFIED',verification:{...request,notes:'',diagnosisRevision:before.diagnosis.revision,verifiedAt}},'',{expectedRevision:before.revision});
    const calls=aiCalls;
    const blocked=await post(base,'/api/estimateHeuristic',{jobId,laborRate:65,partsCost:80});
    assert.equal(blocked.status,409);
    assert.equal(aiCalls,calls,'no provider call without canonical case');
    const partial=await get(base,'/api/jobs/'+jobId);
    assert.equal(partial.body.job.verifiedCase,undefined);
    assert.equal((await post(base,'/api/jobs/'+jobId+'/verify',{...request,conclusion:'replacement'})).status,409);
    const recovered=await post(base,'/api/jobs/'+jobId+'/verify',request);
    assert.equal(recovered.status,200);
    assert.equal(recovered.body.estimateReady,true);
    assert.equal(recovered.body.verification.verifiedAt,verifiedAt);
    const after=await get(base,'/api/jobs/'+jobId);
    assert.equal(after.body.job.revision,partial.body.job.revision+1);
    assert.deepEqual(await post(base,'/api/jobs/'+jobId+'/verify',request),recovered);
    const estimated=await post(base,'/api/estimateHeuristic',{jobId,laborRate:65,partsCost:80});
    assert.equal(estimated.status,200);
  });
});


// Owner ruling Dec 23 2026: release steps need a valid VIN on the job.
const RELEASE_VIN = '1G1ZE5ST4GF123456';
async function ensureReleaseVin(jobId) {
  const { getJob, patchJob } = require('../src/services/job.lifecycle');
  const job = await getJob(jobId);
  if (job && job.vehicle?.vin !== RELEASE_VIN) await patchJob(jobId, { vehicle: { ...(job.vehicle || {}), vin: RELEASE_VIN } });
}

async function prepareInspectionInvoice(base, id, basis = 'CUSTOMER_REQUEST') {
  await ensureReleaseVin(id);
  const center = '/api/jobs/estimate-center/' + id;
  const path = '/api/jobs/' + id;
  const input = {
    basis, laborRate: 100, taxRate: 7.25,
    workItems: [
      { description: 'Stationary inspection', laborHours: 0.35 },
      { description: 'Deferred inspection', partsCost: 20 }
    ]
  };
  const beforeQuote = (await get(base, path)).body.job;
  const quote = await post(base, center + '/quick', input);
  let estimate;
  if (basis === 'VERIFIED_REPAIR') {
    // Generic creation now refuses a claimed verified basis. Preserve the
    // original DOT-FIN-01 downstream test against a historical stored quote
    // from before that guard, rather than weakening the invoice assertion.
    assert.equal(quote.status, 409, JSON.stringify(quote.body));
    assert.deepEqual((await get(base, path)).body.job, beforeQuote);
    const { buildQuickEstimate } = require('../src/services/customer.estimate.center');
    const { patchJob } = require('../src/services/job.lifecycle');
    const historical = buildQuickEstimate(beforeQuote, input);
    await patchJob(id, { customerEstimateCenter: { quickEstimates: [historical] } });
    estimate = (await get(base, center)).body.quickEstimates[0];
    assert.equal(estimate.basis, 'VERIFIED_REPAIR');
    assert.equal(estimate.sourceVerifiedEstimateFingerprint, undefined);
  } else {
    assert.equal(quote.status, 201, JSON.stringify(quote.body));
    estimate = quote.body.estimate;
  }
  assert.equal(estimate.workItems[0].estimatedTotal, 37.54);
  assert.equal(estimate.workItems[1].estimatedTotal, 21.45);
  const decisions = await post(base, center + '/quick/QE-001/1/decisions', {
    decisions: [{ itemId: 'LI-001', decision: 'AUTHORIZED' }, { itemId: 'LI-002', decision: 'DEFERRED' }]
  });
  assert.equal(decisions.status, 200, JSON.stringify(decisions.body));
  const deferred = await post(base, path + '/work-orders', { estimateId: 'QE-001', revision: 1, itemIds: ['LI-002'] });
  assert.equal(deferred.status, 409, JSON.stringify(deferred.body));
  const order = await post(base, path + '/work-orders', { estimateId: 'QE-001', revision: 1, itemIds: ['LI-001'] });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const state = path + '/work-orders/' + order.body.workOrder.workOrderId + '/items/WOI-001/state';
  const early = await post(base, path + '/final-invoice', {});
  assert.equal(early.status, 409);
  assert.equal(early.body.code, 'WORK_REMAINS_OPEN');
  assert.equal((await get(base, path + '/final-invoice')).status, 404);
  const blocked = await post(base, state, { state: 'BLOCKED', blockedReason: 'Awaiting stationary inspection access' });
  assert.equal(blocked.status, 200);
  assert.equal((await get(base, center)).body.finalInvoiceEligible, false);
  assert.equal((await post(base, path + '/final-invoice', {})).body.code, 'WORK_REMAINS_OPEN');
  const started = await post(base, state, { state: 'IN_PROGRESS' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const completed = await post(base, state, { state: 'COMPLETED', completionNote: 'Stationary inspection completed; vehicle not driven.' });
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  return { path, center, state };
}

// Stores a recorded clearance for the job's current hold directly. The
// unscoped test server cannot use the audited route (no authenticated shop);
// that route is pinned in tests/hold.clearance.http.test.js.
async function recordTestClearance(jobId) {
  const { getJob, patchJob } = require('../src/services/job.lifecycle');
  const job = await getJob(jobId);
  await patchJob(jobId, { safetyClearances: [{ clearanceId: 'test-clearance',
    hold: { diagnosisRevision: Number(job.diagnosis.revision) || 0, recordedAt: String(job.diagnosis.recordedAt || '') },
    vin: '1G1ZE5ST4GF123456', evidence: { correctiveAction: 'Replaced master cylinder', verifiedResult: 'Firm pedal held 60 s' },
    clearedBy: { codeHolder: 'Shop manager', principalType: null, principalId: null }, clearedAt: new Date().toISOString() }] });
}

test('DOT-FIN-01: safety-only TESTING lifecycle bills authorized completed independent work only after audited clearance, without changing diagnostic truth', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', { ...fixture, customerStates: ['brake pedal sinks to floor'] });
    assert.equal(diagnosed.status, 200, JSON.stringify(diagnosed.body));
    assert.equal(diagnosed.body.result.diagnosticStatus, 'SAFETY_TRIAGE_ONLY');
    {
      const { getJob, patchJob } = require('../src/services/job.lifecycle');
      const held = await getJob(diagnosed.body.jobId);
      await patchJob(held.jobId, { vehicle: { ...held.vehicle, vin: '1G1ZE5ST4GF123456' } });
    }
    const { path, center, state } = await prepareInspectionInvoice(base, diagnosed.body.jobId);
    const before = (await get(base, path)).body.job;
    assert.equal(before.status, 'TESTING');
    assert.equal(before.diagnosis.result.driveDisposition, 'DO_NOT_DRIVE');
    const { patchJob } = require('../src/services/job.lifecycle');
    await assert.rejects(patchJob(before.jobId, { status: 'INVOICED', invoice: { type: 'FINAL_INVOICE', status: 'FINAL' } }), /Illegal job status transition/);
    assert.deepEqual((await get(base, path)).body.job, before);
    // Owner ruling Dec 23 2026: the final invoice is a release step, refused
    // while the DO NOT DRIVE hold is uncleared, with no mutation.
    assert.equal((await get(base, center)).body.finalInvoiceEligible, false);
    const refused = await post(base, path + '/final-invoice', {
      requestId: 'stationary-final', verifiedCase: { stage: 'VERIFIED' }, status: 'INVOICED', driveDisposition: 'OK_TO_DRIVE'
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'SAFETY_HOLD_ACTIVE');
    assert.deepEqual((await get(base, path)).body.job, before);
    // This unscoped test server has no authenticated shop, so the clearance
    // route refuses (fail closed). The audited route itself is pinned in
    // tests/hold.clearance.http.test.js; here a recorded clearance for this
    // exact hold is stored directly so the billing math stays covered.
    assert.equal((await post(base, path + '/safety-clearance', { code: 'shop-code-1',
      evidence: { correctiveAction: 'Replaced master cylinder', verifiedResult: 'Firm pedal held 60 s' } })).body.code, 'SHOP_REQUIRED');
    assert.deepEqual((await get(base, path)).body.job, before);
    {
      const { patchJob } = require('../src/services/job.lifecycle');
      await patchJob(before.jobId, { safetyClearances: [{ clearanceId: 'test-clearance',
        hold: { diagnosisRevision: Number(before.diagnosis.revision) || 0, recordedAt: String(before.diagnosis.recordedAt || '') },
        vin: '1G1ZE5ST4GF123456', evidence: { correctiveAction: 'Replaced master cylinder', verifiedResult: 'Firm pedal held 60 s' },
        clearedBy: { codeHolder: 'Shop manager', principalType: null, principalId: null }, clearedAt: new Date().toISOString() }] });
    }
    const cleared = (await get(base, path)).body.job;
    assert.equal(cleared.revision, before.revision + 1);
    const ready = (await get(base, center)).body;
    const invoice = await post(base, path + '/final-invoice', {
      requestId: 'stationary-final', verifiedCase: { stage: 'VERIFIED' }, status: 'INVOICED', driveDisposition: 'OK_TO_DRIVE'
    });
    assert.equal(invoice.status, 201, JSON.stringify(invoice.body));
    assert.equal(ready.finalInvoiceEligible, true);
    assert.equal(invoice.body.invoice.total, 37.54);
    assert.equal(invoice.body.invoice.totals.tax, 2.54);
    assert.equal(invoice.body.invoice.lineItems.length, 1);
    assert.equal(invoice.body.invoice.lineItems[0].sourceEstimateItemId, 'LI-001');
    assert.equal(invoice.body.invoice.lineItems[0].diagnosticTruth.physicallyVerified, false);
    const after = (await get(base, path)).body.job;
    assert.equal(after.revision, cleared.revision + 1);
    assert.deepEqual(after.safetyClearances, cleared.safetyClearances);
    assert.equal(after.status, 'TESTING');
    for (const key of ['diagnosis', 'unverifiedDiagnosis', 'tests', 'verification', 'verifiedCase', 'estimate', 'customerEstimateCenter']) {
      assert.deepEqual(after[key], before[key], key);
    }
    assert.equal(after.workOrderCenter.workOrders[0].workItems[0].billing.invoiceNumber, invoice.body.invoice.invoiceNumber);
    assert.equal((await get(base, center)).body.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal((await get(base, center)).body.finalInvoiceEligible, false);
    assert.deepEqual((await get(base, path + '/final-invoice')).body.invoice, invoice.body.invoice);
    const retry = await post(base, path + '/final-invoice', { requestId: 'retry' });
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.body.invoice, invoice.body.invoice);
    assert.equal((await post(base, state, { state: 'COMPLETED' })).status, 409);
    assert.equal((await post(base, path + '/work-orders', { estimateId: 'QE-001', revision: 1, itemIds: ['LI-001'] })).status, 409);
    assert.equal((await post(base, path + '/verify', { confirmed: true, confirmedCause: CONFIRMED_COIL_FAULT, conclusion: 'No fabricated proof' })).status, 409);
    assert.deepEqual((await get(base, path)).body.job, after, 'replay and rejected mutations do not change the job');
    assert.equal(aiCalls, 0);
  });
});

test('DOT-FIN-01: ineligible TESTING paths reject invoice without mutation, including claimed verified-repair basis', async () => {
  await withServer(async base => {
    for (const [customerStates, basis] of [
      [fixture.customerStates, 'CUSTOMER_REQUEST'],
      [['brake pedal sinks to floor'], 'VERIFIED_REPAIR']
    ]) {
      const diagnosed = await post(base, '/api/diagnose', { ...fixture, customerStates });
      assert.equal(diagnosed.status, 200, JSON.stringify(diagnosed.body));
      const { path, center } = await prepareInspectionInvoice(base, diagnosed.body.jobId, basis);
      const before = (await get(base, path)).body.job;
      assert.equal(before.status, 'TESTING');
      const result = await post(base, path + '/final-invoice', { basis: 'CUSTOMER_REQUEST', stationary: true });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal((await get(base, center)).body.finalInvoiceEligible, false);
      assert.equal((await get(base, path + '/final-invoice')).status, 404);
      assert.deepEqual((await get(base, path)).body.job, before);
    }
  });
});

test('DOT-FIN-01: estimate-only commercial control retains INVOICED and identical authorized cents', async () => {
  await withServer(async base => {
    const created = await post(base, '/api/jobs/estimate-center/job', { customer: { name: 'Synthetic estimate-only control' } });
    assert.equal(created.status, 201);
    const { path, center } = await prepareInspectionInvoice(base, created.body.jobId, 'PRELIMINARY_INSPECTION');
    const ready = (await get(base, center)).body;
    const billed = await post(base, path + '/final-invoice', {});
    assert.equal(billed.status, 201, JSON.stringify(billed.body));
    assert.equal(billed.body.invoice.total, 37.54);
    assert.equal(billed.body.invoice.lineItems.length, 1);
    assert.equal((await get(base, path)).body.job.status, 'INVOICED');
    assert.equal(ready.finalInvoiceEligible, true);
  });
});

test('S1: new critical reassessment evidence persists a safety-only hold without a provider, not an unverified cause', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    assert.equal(diagnosed.status, 200);
    const id = diagnosed.body.jobId;
    const path = '/api/jobs/' + id;
    const before = (await get(base, path)).body.job;
    const calls = aiCalls;
    const evidence = [{id:'held-observation', name:'Stationary brake inspection',
      result:'Brake pedal sinks to floor', evidenceRole:'CONFIRMS', confirmedFault:'Brake hydraulic fault'}];
    const held = await post(base, path + '/unverified-diagnosis', {evidence});
    assert.equal(held.status, 409, JSON.stringify(held.body));
    assert.equal(held.body.code, 'SAFETY_HOLD_ACTIVE');
    assert.equal(held.body.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(held.body.evidenceSavedCount, 1);
    assert.equal(held.body.savedEvidence[0].id, 'held-observation');
    assert.equal(held.body.estimateReady, false);
    assert.equal(held.body.unverifiedDiagnosis, undefined);
    assert.equal(aiCalls, calls);
    const after = (await get(base, path)).body.job;
    assert.equal(after.status, 'TESTING');
    assert.equal(after.diagnosis.revision, before.diagnosis.revision + 1);
    assert.equal(after.diagnosis.result.diagnosisGenerated, false);
    assert.equal(after.diagnosis.result.primaryCause, '');
    assert.equal(after.diagnosis.result.safetyAuthority, 'DETERMINISTIC_REPORTED_HOLD');
    assert.equal(after.diagnosis.result.driveDisposition, 'DO_NOT_DRIVE');
    assert.equal(after.tests.length, 1);
    assert.ok(!after.unverifiedDiagnosis || after.unverifiedDiagnosis.stale);
    const retry = await post(base, path + '/unverified-diagnosis', {evidence});
    assert.equal(retry.status, 409);
    assert.equal(retry.body.safetyDisposition, 'DO_NOT_DRIVE');
    assert.equal(retry.body.evidenceReusedCount, 1);
    const reread = (await get(base, path)).body.job;
    assert.deepEqual(reread, after);
    assert.equal(aiCalls, calls);
    assert.equal((await post(base, path + '/verify', {confirmed:true, confirmedCause:'Brake hydraulic fault',
      conclusion:'Confirmed by stationary inspection', evidenceTestIds:['held-observation']})).status, 409);
    assert.equal((await post(base, '/api/estimateHeuristic', {jobId:id})).status, 409);
  });
});

for (const route of ['tests', 'tests/batch']) {
  test('S1: standalone ' + route + ' records the observation and safety hold atomically', async () => {
    await withServer(async base => {
      const diagnosed = await post(base, '/api/diagnose', fixture);
      assert.equal(diagnosed.status, 200);
      const id = diagnosed.body.jobId;
      const path = '/api/jobs/' + id;
      assert.equal((await post(base,path + '/unverified-diagnosis',{})).status,200);
      const before = (await get(base,path)).body.job;
      const calls = aiCalls;
      const item = {id:'standalone-critical',name:'Stationary brake inspection',
        result:'Brake pedal sinks to floor', evidenceRole:'CONFIRMS',confirmedFault:'Brake hydraulic fault'};
      const payload = route === 'tests' ? item : {evidence:[item]};
      const saved = await post(base,path + '/' + route,payload);
      assert.equal(saved.status,201,JSON.stringify(saved.body));
      assert.equal(saved.body.safetyDisposition,'DO_NOT_DRIVE');
      const held = (await get(base,path)).body.job;
      assert.equal(held.revision,before.revision+1,'hold and evidence must be one revision-checked commit');
      assert.equal(held.tests.length,1);
      assert.equal(held.tests[0].id,item.id);
      assert.equal(held.status,'TESTING');
      assert.equal(held.diagnosis.revision,before.diagnosis.revision+1);
      assert.equal(held.diagnosis.result.driveDisposition,'DO_NOT_DRIVE');
      assert.equal(held.diagnosis.result.diagnosisGenerated,false);
      assert.equal(held.diagnosis.result.primaryCause,'');
      assert.equal(held.diagnosis.result.safetyAuthority,'DETERMINISTIC_REPORTED_HOLD');
      assert.equal(held.unverifiedDiagnosis.stale,true);
      assert.equal(aiCalls,calls);
      const retry = await post(base,path + '/' + route,payload);
      assert.ok([200,201].includes(retry.status));
      assert.equal(retry.body.safetyDisposition,'DO_NOT_DRIVE');
      assert.deepEqual((await get(base,path)).body.job,held);
      assert.equal((await post(base,path+'/verify',{confirmed:true,confirmedCause:'Brake hydraulic fault',
        conclusion:'Stationary inspection',evidenceTestIds:[item.id]})).status,409);
      assert.equal((await post(base,'/api/estimateHeuristic',{jobId:id})).status,409);
      assert.deepEqual((await get(base,path)).body.job,held);
      assert.equal(aiCalls,calls);
    });
  });
}

test('S1: explicit return visit carries a prior recorded restriction without old diagnostic or billing authority', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', fixture);
    assert.equal(diagnosed.status,200);
    const parent = diagnosed.body.jobId;
    const path = '/api/jobs/' + parent;
    assert.equal((await post(base,path+'/tests',{id:'prior-critical',name:'Brake inspection',result:'Brake pedal sinks to floor'})).body.safetyDisposition,'DO_NOT_DRIVE');
    const before = (await get(base,path)).body.job;
    const calls = aiCalls;
    const create = id => post(base,'/api/jobs/estimate-center/'+id+'/return-visit',{customerStates:['Routine follow-up'],safetyDisposition:'NO_RECORDED_HOLD'});
    let response = await create(parent);
    for (let i=0;i<2;i++) {
      assert.equal(response.status,201,JSON.stringify(response.body));
      const id = response.body.jobId;
      const child = (await get(base,'/api/jobs/'+id)).body.job;
      assert.equal(child.diagnosis?.result?.driveDisposition,'DO_NOT_DRIVE');
      assert.equal(response.body.safetyDisposition,'DO_NOT_DRIVE');
      assert.equal(child.status,'TESTING');
      assert.equal(child.revision,1,'relationship and restriction must be born together');
      assert.equal(child.relationship.rootLifecycleNumber,parent);
      assert.equal(child.diagnosis.result.safetyAuthority,'PRIOR_LIFECYCLE_PRECAUTIONARY_HOLD');
      assert.equal(child.diagnosis.result.primaryCause,'');
      assert.equal(child.diagnosis.result.diagnosisGenerated,false);
      assert.equal(child.diagnosis.result.driveDisposition,'DO_NOT_DRIVE');
      assert.equal(child.diagnosis.inheritedSafetyHold.priorLifecycleNumber,child.relationship.priorLifecycleNumber);
      assert.deepEqual(child.tests,[]);
      assert.equal(child.verification,null);
      assert.equal(child.estimate,null);
      assert.equal(child.invoice,null);
      assert.equal(child.verifiedCase,undefined);
      assert.equal((await get(base,'/api/jobs/estimate-center/'+id)).body.safetyDisposition,'DO_NOT_DRIVE');
      const hold = await post(base,'/api/jobs/'+id+'/unverified-diagnosis',{});
      assert.equal(hold.status,409);
      assert.equal(hold.body.safetyDisposition,'DO_NOT_DRIVE');
      assert.equal((await post(base,'/api/jobs/'+id+'/verify',{confirmed:true,confirmedCause:'Brake fault',conclusion:'inspection'})).status,409);
      assert.equal((await post(base,'/api/estimateHeuristic',{jobId:id})).status,409);
      if (i===0) response = await create(id);
    }
    assert.equal(aiCalls,calls);
    assert.deepEqual((await get(base,path)).body.job,before);
  });
});

test('S1: return visit detects explicitly critical fresh intake, while ordinary independent visit remains clean', async () => {
  await withServer(async base => {
    const diagnosed = await post(base,'/api/diagnose',fixture);
    assert.equal(diagnosed.status,200);
    const center = '/api/jobs/estimate-center/'+diagnosed.body.jobId+'/return-visit';
    const calls=aiCalls;
    const clean = await post(base,center,{customerStates:['Routine maintenance']});
    assert.equal(clean.status,201);
    assert.equal((await get(base,'/api/jobs/'+clean.body.jobId)).body.job.diagnosis,null);
    const held = await post(base,center,{customerStates:['Brake pedal sinks to floor']});
    assert.equal(held.status,201);
    const child=(await get(base,'/api/jobs/'+held.body.jobId)).body.job;
    assert.equal(child.diagnosis?.result?.driveDisposition,'DO_NOT_DRIVE');
    assert.equal(held.body.safetyDisposition,'DO_NOT_DRIVE');
    assert.equal(clean.body.safetyDisposition,'NO_RECORDED_HOLD');
    assert.equal(child.diagnosis.result.safetyAuthority,'DETERMINISTIC_REPORTED_HOLD');
    assert.equal(child.diagnosis.inheritedSafetyHold,undefined);
    assert.equal(aiCalls,calls);
  });
});

async function prepareOverlappingAuthorization(base) {
  const created = await post(base, '/api/jobs/estimate-center/job', {
    customer: { name: 'Synthetic authorization identity' }
  });
  assert.equal(created.status, 201);
  await ensureReleaseVin(created.body.jobId);
  const path = '/api/jobs/' + created.body.jobId;
  const center = '/api/jobs/estimate-center/' + created.body.jobId;
  const quote = await post(base, center + '/quick', {
    basis: 'CUSTOMER_REQUEST', laborRate: 100, taxRate: 0,
    workItems: [
      { description: 'Stationary inspection', laborHours: 0.35 },
      { description: 'Bench inspection', partsCost: 20 },
      { description: 'Deferred inspection', partsCost: 10 }
    ]
  });
  assert.equal(quote.status, 201);
  const decisions = await post(base, center + '/quick/QE-001/1/decisions', {
    decisions: [
      { itemId: 'LI-001', decision: 'AUTHORIZED' },
      { itemId: 'LI-002', decision: 'AUTHORIZED' },
      { itemId: 'LI-003', decision: 'DEFERRED' }
    ]
  });
  assert.equal(decisions.status, 200);
  const create = (itemIds, requestId) => post(base, path + '/work-orders', {
    estimateId: 'QE-001', revision: 1, itemIds, requestId
  });
  const first = await create(['LI-001'], 'scope-first');
  assert.equal(first.status, 201);
  const complete = async order => {
    const state = path + '/work-orders/' + order.workOrderId + '/items/WOI-001/state';
    assert.equal((await post(base, state, { state: 'IN_PROGRESS' })).status, 200);
    assert.equal((await post(base, state, { state: 'COMPLETED', completionNote: 'Stationary work performed' })).status, 200);
  };
  return { id: created.body.jobId, path, center, first: first.body.workOrder, create, complete };
}

test('B2: exact Work Order replay is read-only, overlapping scope rejects, disjoint scope bills once', async () => {
  await withServer(async base => {
    const { path, first, create, complete } = await prepareOverlappingAuthorization(base);
    const before = (await get(base, path)).body.job;
    for (const requestId of ['scope-first', 'scope-replay']) {
      const replay = await create(['LI-001'], requestId);
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.deepEqual(replay.body.workOrder, first);
    }
    const overlap = await create(['LI-001', 'LI-002'], 'scope-overlap');
    assert.equal(overlap.status, 409, JSON.stringify(overlap.body));
    assert.equal(overlap.body.code, 'WORK_ORDER_SCOPE_OVERLAP');
    assert.deepEqual((await get(base, path)).body.job, before);
    const second = await create(['LI-002'], 'scope-disjoint');
    assert.equal(second.status, 201);
    await complete(first);
    await complete(second.body.workOrder);
    const invoice = await post(base, path + '/final-invoice', {});
    assert.equal(invoice.status, 201, JSON.stringify(invoice.body));
    assert.equal(invoice.body.invoice.total, 55);
    assert.equal(invoice.body.invoice.lineItems.length, 2);
  });
});

test('B2: historical duplicate completed authorization cannot be invoiced or marked billed', async () => {
  await withServer(async base => {
    const { id, path, center, first, complete } = await prepareOverlappingAuthorization(base);
    await complete(first);
    const { patchJob } = require('../src/services/job.lifecycle');
    const { assertScopeIntegrity } = require('../src/services/work.order');
    const job = (await get(base, path)).body.job;
    const order = job.workOrderCenter.workOrders[0];
    // Simulate the same immutable authorized scope in another historical
    // Work Order. Order/document number are not part of the scope fingerprint.
    const duplicate = { ...structuredClone(order), workOrderId: 'WO-002', documentNumber: 'WO-002' };
    assert.equal(assertScopeIntegrity(duplicate), true);
    await patchJob(id, { workOrderCenter: { ...job.workOrderCenter, workOrders: [order, duplicate] } }, job.shopId);
    const before = (await get(base, path)).body.job;
    assert.equal((await get(base, center)).body.finalInvoiceEligible, false);
    const invoice = await post(base, path + '/final-invoice', {});
    assert.equal(invoice.status, 409, JSON.stringify(invoice.body));
    assert.equal(invoice.body.code, 'DUPLICATE_AUTHORIZED_WORK');
    assert.equal((await get(base, path + '/final-invoice')).status, 404);
    assert.deepEqual((await get(base, path)).body.job, before);
  });
});


test('B1: Final Invoice refuses transplanted or inconsistent records without hiding a recorded hold', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', { ...fixture, customerStates: ['brake pedal sinks to floor'] });
    const id = diagnosed.body.jobId;
    const { path, center } = await prepareInspectionInvoice(base, id);
    await recordTestClearance(id);
    const final = await post(base, path + '/final-invoice', { requestId: 'integrity-original' });
    assert.equal(final.status, 201);
    const good = final.body.invoice;
    assert.equal(good.total, 37.54);

    const other = await post(base, '/api/jobs/estimate-center/job', { customer: { name: 'Other synthetic lifecycle' } });
    const source = await prepareInspectionInvoice(base, other.body.jobId);
    const otherFinal = await post(base, source.path + '/final-invoice', {});
    assert.equal(otherFinal.status, 201);
    const { patchJob } = require('../src/services/job.lifecycle');
    for (const [label, invoice] of [
      ['wrong jobId alias', { ...good, jobId: other.body.jobId }],
      ['wrong total alias', { ...good, total: 0 }],
      ['wrong final status', { ...good, status: 'DRAFT' }],
      ['intact other lifecycle invoice', otherFinal.body.invoice]
    ]) {
      await patchJob(id, { invoice });
      const before = (await get(base, path)).body.job;
      const read = await get(base, path + '/final-invoice');
      assert.equal(read.status, 409, label);
      assert.equal(read.body.code, 'FINAL_INVOICE_INTEGRITY_FAILED', label);
      const replay = await post(base, path + '/final-invoice', { requestId: 'integrity-original' });
      assert.equal(replay.status, 409, label);
      assert.equal(replay.body.code, 'FINAL_INVOICE_INTEGRITY_FAILED', label);
      assert.equal(read.body.invoice, undefined);
      assert.equal(replay.body.invoice, undefined);
      const projected = await get(base, center);
      assert.equal(projected.status, 200, label);
      assert.equal(projected.body.invoice, null, label);
      assert.equal(projected.body.invoiceIntegrityError, 'FINAL_INVOICE_INTEGRITY_FAILED', label);
      assert.equal(projected.body.finalInvoiceEligible, false, label);
      assert.equal(projected.body.safetyDisposition, 'DO_NOT_DRIVE', label);
      assert.deepEqual((await get(base, path)).body.job, before, label);
    }
    await patchJob(id, { invoice: good });
    const before = (await get(base, path)).body.job;
    const read = await get(base, path + '/final-invoice');
    const replay = await post(base, path + '/final-invoice', { requestId: 'another-retry' });
    assert.equal(read.status, 200);
    assert.equal(replay.status, 200);
    assert.deepEqual(read.body.invoice, good);
    assert.deepEqual(replay.body.invoice, good);
    assert.deepEqual((await get(base, path)).body.job, before);
    assert.equal((await get(base, center)).body.invoice.total, 37.54);
  });
});


test('B1 replay: same invoice key cannot acknowledge conflicting metadata; exact and retrieval replays stay read-only', async () => {
  await withServer(async base => {
    const diagnosed = await post(base, '/api/diagnose', { ...fixture, customerStates: ['brake pedal sinks to floor'] });
    const { path, center } = await prepareInspectionInvoice(base, diagnosed.body.jobId);
    await recordTestClearance(diagnosed.body.jobId);
    const original = { requestId: 'invoice-key-1', recordedBy: 'service desk', note: 'Stationary inspection invoice' };
    const invoicePath = path + '/final-invoice';
    const badInput = [
      { requestId: 'one', idempotencyKey: 'two' },
      { requestId: 42 }, { idempotencyKey: null }, { requestId: 'x'.repeat(161) },
      { requestId: 'one', note: {} }, { requestId: 'one', recordedBy: 'x'.repeat(121) },
      { requestId: 'one', note: 'x'.repeat(801) }
    ];
    const before = (await get(base, path)).body.job;
    // Prove conflict after a successful commit independently of input validation.
    const finalized = await post(base, invoicePath, original);
    assert.equal(finalized.status, 201);
    const invoice = finalized.body.invoice;
    assert.equal(invoice.total, 37.54);
    const after = (await get(base, path)).body.job;
    assert.equal(after.revision, before.revision + 1);
    for (const changed of [
      { ...original, note: 'Different invoice note' },
      { ...original, recordedBy: 'Different actor' },
      { requestId: original.requestId },
      { idempotencyKey: original.requestId, recordedBy: original.recordedBy, note: 'Different note' }
    ]) {
      const reply = await post(base, invoicePath, changed);
      assert.equal(reply.status, 409, JSON.stringify(changed));
      assert.equal(reply.body.code, 'FINAL_INVOICE_IDEMPOTENCY_KEY_REUSED');
      assert.equal(reply.body.invoice, undefined);
      assert.deepEqual((await get(base, path)).body.job, after);
    }
    for (const payload of [
      original,
      { idempotencyKey: original.requestId, recordedBy: ' service  desk ', note: 'Stationary inspection invoice' },
      { requestId: original.requestId, idempotencyKey: original.requestId, recordedBy: original.recordedBy, note: original.note },
      { requestId: 'new-retrieval-key' }, {}
    ]) {
      const retry = await post(base, invoicePath, payload);
      assert.equal(retry.status, 200, JSON.stringify(payload));
      assert.equal(retry.body.created, false);
      assert.deepEqual(retry.body.invoice, invoice);
    }
    for (const payload of badInput) {
      const rejected = await post(base, invoicePath, payload);
      assert.equal(rejected.status, 400, JSON.stringify(payload));
      assert.equal(rejected.body.code, 'INVALID_FINAL_INVOICE_REQUEST');
    }
    assert.deepEqual((await get(base, path)).body.job, after);
    assert.deepEqual((await get(base, invoicePath)).body.invoice, invoice);
    assert.equal((await get(base, center)).body.safetyDisposition, 'DO_NOT_DRIVE');
  });
});

test('B1 replay: invalid request-key aliases and metadata reject before first invoice or billing write', async () => {
  await withServer(async base => {
    const job = await post(base, '/api/jobs/estimate-center/job', { customer: { name: 'Synthetic invoice key control' } });
    const { path } = await prepareInspectionInvoice(base, job.body.jobId);
    const before = (await get(base, path)).body.job;
    for (const payload of [
      { requestId: 'A', idempotencyKey: 'B' }, { requestId: [] }, { requestId: 'a'.repeat(161) },
      { recordedBy: false }, { note: 'n'.repeat(801) }
    ]) {
      const reply = await post(base, path + '/final-invoice', payload);
      assert.equal(reply.status, 400, JSON.stringify(payload));
      assert.equal(reply.body.code, 'INVALID_FINAL_INVOICE_REQUEST');
      assert.deepEqual((await get(base, path)).body.job, before);
    }
    const final = await post(base, path + '/final-invoice', { requestId: ' ', idempotencyKey: 'fallback-key', note: '' });
    assert.equal(final.status, 201);
    assert.equal(final.body.invoice.request.requestId, 'fallback-key');
    assert.equal(final.body.invoice.total, 37.54);
  });
});


test('B1 replay: concurrent conflicting uses of one final invoice key commit only the winning request', async () => {
  await withServer(async base => {
    const job = await post(base, '/api/jobs/estimate-center/job', { customer: { name: 'Synthetic concurrent invoice' } });
    const { path } = await prepareInspectionInvoice(base, job.body.jobId);
    const before = (await get(base, path)).body.job;
    const invoicePath = path + '/final-invoice';
    const requests = [
      { requestId: 'concurrent-key', note: 'Pickup A' },
      { requestId: 'concurrent-key', note: 'Pickup B' }
    ];
    const replies = await Promise.all(requests.map(payload => post(base, invoicePath, payload)));
    assert.deepEqual(replies.map(reply => reply.status).sort(), [201, 409]);
    const winner = replies.find(reply => reply.status === 201);
    const loser = replies.find(reply => reply.status === 409);
    assert.equal(loser.body.code, 'FINAL_INVOICE_IDEMPOTENCY_KEY_REUSED');
    assert.equal(loser.body.invoice, undefined);
    const after = (await get(base, path)).body.job;
    assert.equal(after.revision, before.revision + 1);
    assert.deepEqual(after.invoice, winner.body.invoice);
    assert.equal(after.invoice.total, 37.54);
    const other = await post(base, '/api/jobs/estimate-center/job', { customer: { name: 'Distinct key scope control' } });
    const independent = await prepareInspectionInvoice(base, other.body.jobId);
    const billed = await post(base, independent.path + '/final-invoice', requests[0]);
    assert.equal(billed.status, 201);
    assert.notEqual(billed.body.invoice.documentNumber, winner.body.invoice.documentNumber);
    assert.deepEqual((await get(base, path)).body.job, after);
  });
});

test('B1/R1 keyed Diagnose retry replays the committed response for the scoped job without dispatching again', async () => {
  await withServer(async base => {
    const intake={...fixture,requestId:'diagnosis-recovery-1',jobId:'CLIENT-CHOSEN',shopId:'CLIENT-SHOP'};
    const first=await post(base,'/api/diagnose',intake);
    assert.equal(first.status,200);
    const id=first.body.jobId;
    assert.match(id,/^SKSK-D-[0-9A-F]{32}$/);
    const path='/api/jobs/'+id;
    const before=(await get(base,path)).body.job;
    assert.equal(before.shopId,'');
    assert.equal(before.creationRequest.kind,'INITIAL_DIAGNOSIS');
    assert.equal(before.intake.obdCodes.length,0);
    assert.ok(before.diagnosis.evidencePacket);
    const calls=aiCalls;
    assert.ok(calls>0);
    const {requestId,jobId,shopId,...fields}=intake;
    const retry=await post(base,'/api/diagnose',{...fields,vehicle:{engine:'2.5L',model:'Malibu',make:'Chevrolet',year:2016},idempotencyKey:requestId});
    // Stride R1: the committed original response, not a fresh candidate.
    assert.equal(retry.status,200);
    assert.equal(retry.replayed,'true');
    assert.deepEqual(retry.body,first.body);
    assert.equal(retry.body.jobId,id);
    assert.equal(aiCalls,calls);
    for(const modified of [
      {...intake,customerStates:['Different observation']},
      {...intake,vehicle:{...fixture.vehicle,componentData:{brakes:{padThicknessMm:1.5}}}},
      {...intake,laborRate:0},
      {...intake,dtcEvidence:[{code:'P0301',source:'SCAN_TOOL',verified:true}]}
    ]){
      const conflict=await post(base,'/api/diagnose',modified);
      assert.equal(conflict.status,409);
      assert.equal(conflict.body.code,'DIAGNOSIS_CREATION_KEY_REUSED');
      assert.equal(conflict.body.jobId,undefined);
    }
    assert.equal(aiCalls,calls);
    assert.equal(Object.keys(global.__jobs).length,1);
    assert.deepEqual((await get(base,path)).body.job,before);
  });
});

test('B1 concurrent keyed Diagnose admits one provider dispatch and rejects malformed keys before any new job',async()=>{
  await withServer(async base=>{
    for(const keys of [{requestId:''},{requestId:[]},{requestId:'A',idempotencyKey:'B'},{idempotencyKey:null},{requestId:'a b'},{requestId:'x'.repeat(161)}]){
      const result=await post(base,'/api/diagnose',{...fixture,...keys});
      assert.equal(result.status,400);assert.equal(result.body.code,'INVALID_DIAGNOSIS_CREATION_KEY');
    }
    assert.equal(aiCalls,0);assert.equal(Object.keys(global.__jobs).length,0);
    const body={...fixture,requestId:'concurrent-diagnosis'};
    const replies=await Promise.all([post(base,'/api/diagnose',body),post(base,'/api/diagnose',body)]);
    // Stride R1: the loser sees the in-flight claim (202) or, if it arrived
    // after completion, the committed replay; never a second dispatch.
    const fresh=replies.filter(r=>r.status===200&&r.replayed!=='true');
    assert.equal(fresh.length,1);
    const other=replies.find(r=>r!==fresh[0]);
    assert.ok(other.status===202&&other.body.code==='DIAGNOSIS_PROCESSING'||other.status===200&&other.replayed==='true',JSON.stringify(other.body).slice(0,200));
    assert.equal(replies[0].body.jobId,replies[1].body.jobId);
    assert.equal(aiCalls,1);
    assert.equal(Object.keys(global.__jobs).length,1);
    const unkeyed=await post(base,'/api/diagnose',fixture);
    assert.equal(unkeyed.status,200);
    assert.match(unkeyed.body.jobId,/^SKSK-\d{8}-[0-9A-F]{6}$/);
    assert.notEqual(unkeyed.body.jobId,replies[0].body.jobId);
  });
});

test('B1 keyed critical intake stays DO NOT DRIVE on exact replay without provider dispatch or stale candidate',async()=>{
  await withServer(async base=>{
    const body={...fixture,requestId:'held-diagnosis',notes:['Brake pedal sinks to the floor']};
    const first=await post(base,'/api/diagnose',body);
    assert.equal(first.status,200);
    assert.equal(first.body.result.driveDisposition,'DO_NOT_DRIVE');
    assert.equal(aiCalls,0);
    const path='/api/jobs/'+first.body.jobId;
    const before=(await get(base,path)).body.job;
    const retry=await post(base,'/api/diagnose',body);
    // Stride R1: the committed safety-only hold is replayed exactly.
    assert.equal(retry.status,200);
    assert.equal(retry.replayed,'true');
    assert.deepEqual(retry.body,first.body);
    assert.equal(retry.body.result.driveDisposition,'DO_NOT_DRIVE');
    assert.equal(retry.body.result.diagnosisGenerated,false);
    assert.equal(aiCalls,0);
    assert.deepEqual((await get(base,path)).body.job,before);
  });
});

test('B7 an interrupted completion never leaves a diagnosis result without its evidence packet', async () => {
  await withServer(async base => {
    // Fail the first durable write after a diagnosis result exists; whatever
    // reached storage must be all-or-nothing for the result + packet.
    let failedOnce = false;
    global.__jobs = new Proxy({}, { set(target, key, value) {
      if (!failedOnce && value?.diagnosis?.result && value.status === 'TESTING') {
        failedOnce = true;
        if (!value.diagnosis.evidencePacket) { target[key] = value; return true; } // first of two writes lands
        throw new Error('simulated storage interruption');
      }
      if (failedOnce && value?.diagnosis?.evidencePacket && !target[key]?.diagnosis?.evidencePacket) {
        throw new Error('simulated storage interruption');
      }
      target[key] = value; return true;
    } });
    const response = await post(base, '/api/diagnose', { ...fixture, requestId: 'b7-interrupted' });
    assert.notEqual(response.status, 200, 'an interrupted completion is not acknowledged');
    const stored = Object.values(global.__jobs);
    assert.equal(stored.length, 1);
    const job = stored[0];
    assert.ok(!(job.diagnosis?.result && !job.diagnosis?.evidencePacket),
      'a persisted diagnosis result must carry its evidence packet: ' + JSON.stringify({status: job.status, hasResult: !!job.diagnosis?.result, hasPacket: !!job.diagnosis?.evidencePacket}));
  });
});

test('B7 a successful Diagnose persists result, packet and sanitized intake in one write', async () => {
  await withServer(async base => {
    const writes = [];
    global.__jobs = new Proxy({}, { set(target, key, value) { writes.push(JSON.parse(JSON.stringify(value))); target[key] = value; return true; } });
    const response = await post(base, '/api/diagnose', { ...fixture, requestId: 'b7-single-write' });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const withResult = writes.filter(job => job.diagnosis?.result);
    assert.equal(withResult.length, 1, 'exactly one write carries the diagnosis result');
    assert.ok(withResult[0].diagnosis.evidencePacket, 'and it carries the evidence packet');
    assert.equal(withResult[0].status, 'TESTING');
    assert.deepEqual(withResult[0].intake.obdCodes, [], 'untrusted entered codes stay out of trusted obdCodes');
    const stored = (await get(base, '/api/jobs/' + response.body.jobId)).body.job;
    assert.deepEqual(stored.diagnosis.evidencePacket, withResult[0].diagnosis.evidencePacket);
  });
});

test('#373 Diagnose carries a non-hold advisory for grinding brakes without a DO NOT DRIVE hold', async () => {
  await withServer(async base => {
    const response = await post(base, '/api/diagnose', { ...fixture, customerStates: ['Check-engine light and rough idle', 'grinding brakes'] });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const result = response.body.result;
    assert.notEqual(result.driveDisposition, 'DO_NOT_DRIVE');
    assert.deepEqual(result.safetyAdvisories.map(item => item.class), ['brakeGrinding']);
    assert.match(result.notes, /^Reported grinding brakes: safety assessment required/);
    assert.ok(['soon', 'immediate'].includes(result.urgency));
    const held = await post(base, '/api/diagnose', { ...fixture, customerStates: ['spongy brake pedal', 'grinding brakes'] });
    assert.equal(held.body.result.driveDisposition, 'DO_NOT_DRIVE');
    assert.equal(held.body.result.safetyAdvisories, undefined);
  });
});

test('#423: normal and held lifecycle persist a partial VIN decode without upgrading manual config fields', async () => {
  const path = require.resolve('../src/services/vin');
  const previous = require.cache[path];
  let decoded = 0;
  stubModule('../src/services/vin', {decodeVinNhtsa:async () => {
    decoded++;
    return {year:2016,make:'Chevrolet',model:'Malibu'};
  }});
  try {
    await withServer(async base => {
      const intake = {...fixture,vin:'1HGCM82633A004352',vehicle:{...fixture.vehicle,drivetrain:'FWD'}};
      for (const held of [false,true]) {
        modelRiskForTest=held;
        const diagnosed=await post(base,'/api/diagnose',intake);
        assert.equal(diagnosed.status,200);
        const result=diagnosed.body.result, cfg=result.vehicleConfiguration;
        assert.equal(cfg.vinStatus,'VIN_VERIFIED');
        assert.equal(cfg.engineStatus,'MANUAL_UNVERIFIED');
        assert.equal(cfg.drivetrainStatus,'MANUAL_UNVERIFIED');
        assert.match(cfg.warnings.join(' '),/engine entry is manual\/unverified/i);
        assert.match(cfg.warnings.join(' '),/drivetrain entry is manual\/unverified/i);
        assert.equal(result.repairAuthorized,false);
        if(held) {
          assert.equal(result.driveDisposition,'DO_NOT_DRIVE');
          assert.equal(result.diagnosisGenerated,false);
        }
        const stored=await get(base,'/api/jobs/'+diagnosed.body.jobId);
        assert.deepEqual(stored.body.job.diagnosis.evidencePacket.vehicleConfiguration,cfg);
        assert.deepEqual(stored.body.job.diagnosis.result.vehicleConfiguration,cfg);
      }
      assert.equal(decoded,2);
    });
  } finally {
    modelRiskForTest=false;
    if(previous) require.cache[path]=previous;
    else delete require.cache[path];
  }
});
