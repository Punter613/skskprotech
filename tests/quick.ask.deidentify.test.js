'use strict';

// Quick-ask shares repair knowledge across shops but strips identity
// (owner decision, Brian, Nov 29, 2026). Fixtures carry both the pre-#261
// shape and the #261 shop stamps (feedback_examples.metadata.shopId,
// guard_catches.vehicle._skskShopId) so this stays correct after that lands.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const {
  deidentifyKnowledgeExample,
  deidentifyQuickAskResult,
  scrubFreeText
} = require('../src/core/knowledge/deidentify');
const { QuickAskRetriever } = require('../src/core/knowledge/quick.ask.retriever');
const { BoundedQuickAskRetriever } = require('../src/core/knowledge/quick.ask.bounded');
const {
  buildDiagnosticEvidencePacket,
  compactDiagnosticEvidencePacket
} = require('../src/core/evidence/diagnostic.evidence.packet');

const SHOP_A = 'shop-A-7f3c';
const SHOP_A_VIN = '5XYKT3A12CG000777';
const SHOP_A_MECHANIC = 'mech-a-0042';
const SHOP_A_MECHANIC_NAME = 'Dale Earnhart';
const SHOP_A_CUSTOMER = 'Pat Customer';
const SHOP_A_EMAIL = 'pat.customer@example.com';
const SHOP_A_PHONE = '330-555-0199';
const SHOP_A_PLATE = 'GHJ4821';
const SHOP_A_JOB = 'job-a-998877';
const SHOP_A_TRACE = 'trace-a-112233';

const LEAKS = [SHOP_A, SHOP_A_VIN, SHOP_A_MECHANIC, SHOP_A_MECHANIC_NAME, SHOP_A_CUSTOMER, SHOP_A_EMAIL, SHOP_A_PHONE, SHOP_A_PLATE, SHOP_A_JOB, SHOP_A_TRACE];

function assertNoLeaks(value, label) {
  const json = JSON.stringify(value);
  for (const leak of LEAKS) {
    assert.ok(!json.includes(leak), `${label} leaked ${leak}: ${json}`);
  }
  for (const key of ['"vin"', '"shopId"', '"_skskShopId"', '"mechanicId"', '"mechanicName"', '"customerName"', '"notes"', '"request_id"', '"requestId"', '"traceId"', '"jobId"']) {
    assert.ok(!json.includes(key), `${label} carried identity key ${key}`);
  }
}

function fieldValue(row, field) {
  return String(field).split(/->>?/).filter(Boolean).reduce((value, key) => value?.[key], row);
}

const { fixtureLedger } = require('./fixtures/feedback.ledger');

function fakeClient(tables) {
  tables = { job_outcome_events: fixtureLedger(tables.feedback_examples || []), ...tables };
  return {
    from(name) {
      let rows = [...(tables[name] || [])];
      const q = {
        select() { return q; },
        in(field, values) { rows = rows.filter(r => values.includes(r[field])); return q; },
        eq(field, value) { rows = rows.filter(r => String(fieldValue(r, field)) === String(value)); return q; },
        ilike(field, value) { rows = rows.filter(r => String(fieldValue(r, field) || '').toLowerCase() === String(value).toLowerCase()); return q; },
        order() { return q; },
        limit(n) { return Promise.resolve({ data:rows.slice(0,n), count:rows.length, error:null }); },
        range(from, to) { return Promise.resolve({ data: rows.slice(from, to + 1), error: null }); }
      };
      return q;
    }
  };
}

// A trusted confirmed repair written by shop A, with every kind of identity a
// row can carry today or after #261.
function shopARow(id, cause) {
  return {
    id,
    request_id: `${SHOP_A_JOB}-${id}`,
    stored_at: '2026-08-16T20:00:00.000Z',
    metadata: {
      trustedForTraining: true,
      source: 'confirmed_repair_case',
      createdAt: '2026-08-16T20:00:00.000Z',
      shopId: SHOP_A,
      mechanicId: SHOP_A_MECHANIC,
      traceId: SHOP_A_TRACE
    },
    labels: {
      vehicle: {
        year: 2012, make: 'Kia', model: 'Sorento', engine: '3.5L',
        vin: SHOP_A_VIN, _skskShopId: SHOP_A, plate: SHOP_A_PLATE
      },
      rawAiOutput: cause,
      mechanicAssessment: { diagnosisCorrect: 'correct', fixWorked: true, mechanicName: SHOP_A_MECHANIC_NAME },
      actualRepair: { notes: `Customer ${SHOP_A_CUSTOMER} ${SHOP_A_PHONE} ${SHOP_A_EMAIL} VIN ${SHOP_A_VIN} plate: ${SHOP_A_PLATE}` },
      customer: { name: SHOP_A_CUSTOMER, phone: SHOP_A_PHONE, email: SHOP_A_EMAIL },
      confirmedRepairCase: { fingerprint: `fp-${id}`, verifiedCaseFingerprint: `vfp-${id}`, sourceEventFingerprint: `event-${id}`, correctionCount: 0 }
    }
  };
}

const noManual = async () => ({ source: 'LEMON_MANUALS', items: [] });

test('shop B receives shop A repair knowledge with no VIN, shop, mechanic or notes identity', async () => {
  const client = fakeClient({
    vehicle_tsb_corpus: [],
    feedback_examples: [
      shopARow('a1', 'Failed ignition coil cylinder 3 misfire'),
      shopARow('a2', 'Failed ignition coil cylinder 3 misfire')
    ]
  });
  const shopBRequest = { vehicle: { year: 2012, make: 'Kia', model: 'Sorento', engine: '3.5L', vin: 'KNDJC735785123456' }, query: 'misfire ignition coil' };

  for (const retriever of [new QuickAskRetriever(client, noManual), new BoundedQuickAskRetriever(client, noManual)]) {
    const result = await retriever.ask(shopBRequest);
    // Knowledge is still shared across shops.
    assert.equal(result.commonConfirmedRepairs.length, 1);
    assert.equal(result.commonConfirmedRepairs[0].cause, 'Failed ignition coil cylinder 3 misfire');
    assert.equal(result.commonConfirmedRepairs[0].confirmedCases, 2);
    assert.equal(result.priorConfirmedCases.length, 2);
    assert.equal(result.priorConfirmedCases[0].cause, 'Failed ignition coil cylinder 3 misfire');
    assert.equal(result.priorConfirmedCases[0].verifiesCurrentFault, false);
    // Identity is not.
    assertNoLeaks(result, retriever.constructor.name);
    // The response vehicle is the caller's own and never echoes a VIN.
    assert.deepEqual(Object.keys(result.vehicle).sort(), ['engine', 'make', 'model', 'year']);
  }

  const prior = await new BoundedQuickAskRetriever(client, noManual).priorCases(shopBRequest);
  assert.equal(prior.length, 2);
  assertNoLeaks(prior, 'priorCases');
});

test('a VIN, email, phone or plate inside free-text knowledge is scrubbed and notes are dropped', async () => {
  const leakyCause = `Replaced coil pack on ${SHOP_A_VIN} for ${SHOP_A_EMAIL} call ${SHOP_A_PHONE} plate: ${SHOP_A_PLATE}`;
  const client = fakeClient({ vehicle_tsb_corpus: [], feedback_examples: [shopARow('v1', leakyCause)] });
  const result = await new QuickAskRetriever(client, noManual).ask({
    vehicle: { year: 2012, make: 'Kia', model: 'Sorento', engine: '3.5L' },
    query: 'coil pack'
  });
  const cause = result.commonConfirmedRepairs[0].cause;
  assert.match(cause, /^Replaced coil pack on \[redacted\]/);
  assert.ok(!cause.includes(SHOP_A_VIN));
  assertNoLeaks(result, 'scrubbed result');

  // Lower-case VINs and mixed text.
  assert.equal(scrubFreeText(`vin ${SHOP_A_VIN.toLowerCase()} noted`), 'vin [redacted] noted');
  // Ordinary repair language survives.
  const repairText = 'Throttle plate 2mm carbon, tagged wire harness, P0300 electromechanical 18-22 ft-lb';
  assert.equal(scrubFreeText(repairText), repairText);
});

test('allowlist: unknown and identity fields are never passed through', () => {
  const out = deidentifyKnowledgeExample({
    type: 'PRIOR_CONFIRMED_CASE',
    cause: 'Leaking intake gasket',
    confirmedCases: 3,
    sampleSize: 4,
    observedRepairShare: 0.75,
    evidenceStrength: 'LOW',
    matchedDtcs: ['p0171', 'not-a-code'],
    historicalOnly: true,
    verifiesCurrentFault: false,
    authorizesRepair: false,
    confidence: 0.8,
    vehicle: { year: '2012', make: 'Kia', model: 'Sorento', engine: '3.5L', trim: 'EX', drivetrain: 'AWD', vin: SHOP_A_VIN, _skskShopId: SHOP_A, plate: SHOP_A_PLATE, owner: SHOP_A_CUSTOMER },
    createdAt: '2026-08-16T20:00:00.000Z',
    vin: SHOP_A_VIN,
    shopId: SHOP_A,
    _skskShopId: SHOP_A,
    mechanicId: SHOP_A_MECHANIC,
    mechanicName: SHOP_A_MECHANIC_NAME,
    customerName: SHOP_A_CUSTOMER,
    phone: SHOP_A_PHONE,
    email: SHOP_A_EMAIL,
    plate: SHOP_A_PLATE,
    request_id: SHOP_A_JOB,
    jobId: SHOP_A_JOB,
    traceId: SHOP_A_TRACE,
    notes: `notes ${SHOP_A_VIN}`,
    metadata: { shopId: SHOP_A },
    labels: { vehicle: { vin: SHOP_A_VIN } },
    someFutureColumn: 'should not appear'
  });

  assert.deepEqual(out, {
    type: 'PRIOR_CONFIRMED_CASE',
    cause: 'Leaking intake gasket',
    matchedDtcs: ['P0171'],
    confirmedCases: 3,
    sampleSize: 4,
    observedRepairShare: 0.75,
    confidence: 0.8,
    evidenceStrength: 'LOW',
    historicalOnly: true,
    verifiesCurrentFault: false,
    authorizesRepair: false,
    vehicle: { year: 2012, make: 'Kia', model: 'Sorento', engine: '3.5L', trim: 'EX', drivetrain: 'AWD' },
    observedMonth: '2026-08'
  });
  assertNoLeaks(out, 'allowlist');
});

test('AI-prompt path: prior cases entering the diagnostic evidence packet are de-identified', () => {
  const callerVin = 'KNDJC735785123456';
  const packet = buildDiagnosticEvidencePacket({
    vin: callerVin,
    vehicle: { year: 2012, make: 'Kia', model: 'Sorento', engine: '3.5L' },
    customerObservations: ['misfire at idle'],
    mechanicObservations: [],
    dtcEvidence: [],
    oemReferences: [],
    tsbReferences: [],
    sources: [],
    priorConfirmedCases: [{
      type: 'PRIOR_CONFIRMED_CASE',
      cause: `Coil pack failed on ${SHOP_A_VIN}, customer ${SHOP_A_EMAIL} ${SHOP_A_PHONE}`,
      historicalOnly: true,
      verifiesCurrentFault: false,
      authorizesRepair: false,
      shopId: SHOP_A,
      _skskShopId: SHOP_A,
      mechanicId: SHOP_A_MECHANIC,
      vin: SHOP_A_VIN,
      notes: `${SHOP_A_CUSTOMER} ${SHOP_A_PLATE}`
    }]
  });

  assert.equal(packet.advisory.priorConfirmedCases.length, 1);
  assert.match(packet.advisory.priorConfirmedCases[0].cause, /^Coil pack failed on \[redacted\]/);
  assertNoLeaks(packet.advisory, 'packet.advisory');
  // Neither the full packet (persisted / returned) nor the prompt string carries shop A identity.
  for (const leak of LEAKS) {
    assert.ok(!JSON.stringify(packet).includes(leak), `packet leaked ${leak}`);
    assert.ok(!compactDiagnosticEvidencePacket(packet).includes(leak), `prompt leaked ${leak}`);
  }
});

test('route boundary: /api/quick-ask de-identifies even if a retriever returns raw rows', async () => {
  const original = BoundedQuickAskRetriever.prototype.ask;
  BoundedQuickAskRetriever.prototype.ask = async function ask({ vehicle }) {
    return {
      status: 'SUCCESS',
      mode: 'RETRIEVAL_ONLY',
      vehicle: { ...vehicle },
      repairDiagnosisEvidence: [],
      publishedEvidence: [],
      commonConfirmedRepairs: [{
        cause: `Bad coil ${SHOP_A_VIN}`, confirmedCases: 1, sampleSize: 1, observedRepairShare: 1, evidenceStrength: 'LOW',
        shopId: SHOP_A, _skskShopId: SHOP_A, mechanicId: SHOP_A_MECHANIC, vin: SHOP_A_VIN, request_id: SHOP_A_JOB,
        notes: `${SHOP_A_CUSTOMER} ${SHOP_A_PHONE}`
      }],
      priorConfirmedCases: [{
        type: 'PRIOR_CONFIRMED_CASE', cause: 'Bad coil', historicalOnly: true, verifiesCurrentFault: false, authorizesRepair: false,
        metadata: { shopId: SHOP_A }, vehicle: { year: 2012, make: 'Kia', model: 'Sorento', vin: SHOP_A_VIN, _skskShopId: SHOP_A }
      }],
      retrievalTelemetry: {},
      warnings: []
    };
  };

  delete require.cache[require.resolve('../src/routes/quick.ask')];
  const router = require('../src/routes/quick.ask');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { type: 'user', id: 'mech-b', shopId: 'shop-B' }; next(); });
  app.use('/api/quick-ask', router);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/quick-ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vehicle: { year: 2012, make: 'Kia', model: 'Sorento', engine: '3.5L' }, query: 'coil' })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.commonConfirmedRepairs[0].cause, 'Bad coil [redacted]');
    assert.equal(body.priorConfirmedCases[0].cause, 'Bad coil');
    assert.deepEqual(body.priorConfirmedCases[0].vehicle, { year: 2012, make: 'Kia', model: 'Sorento' });
    assertNoLeaks(body, 'route response');
  } finally {
    BoundedQuickAskRetriever.prototype.ask = original;
    await new Promise(resolve => server.close(resolve));
  }
});

test('deidentifyQuickAskResult leaves published TSB and manual references untouched', () => {
  const tsb = { title: 'Coil TSB', bulletin_number: 'K-1', source_url: 'nhtsa://1' };
  const manual = { title: 'Ignition coil test', url: 'https://example.test/coil' };
  const result = deidentifyQuickAskResult({ publishedEvidence: [tsb], repairDiagnosisEvidence: [manual], commonConfirmedRepairs: [], priorConfirmedCases: [] });
  assert.deepEqual(result.publishedEvidence, [tsb]);
  assert.deepEqual(result.repairDiagnosisEvidence, [manual]);
});
