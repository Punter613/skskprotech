const test = require('node:test');
const assert = require('node:assert/strict');
const { QuickAskRetriever, QUICK_ASK_SCAN_BOUNDS } = require('../src/core/knowledge/quick.ask.retriever');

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
        order(field, { ascending = true } = {}) {
          rows.sort((a, b) => {
            const av = fieldValue(a, field) ?? '';
            const bv = fieldValue(b, field) ?? '';
            const cmp = String(av).localeCompare(String(bv));
            return ascending ? cmp : -cmp;
          });
          return q;
        },
        range(from, to) { return Promise.resolve({ data: rows.slice(from, to + 1), error: null }); },
        limit(n) { return Promise.resolve({ data: rows.slice(0, n), count: rows.length, error: null }); }
      };
      return q;
    }
  };
}

const noManual = async () => ({ source: 'LEMON_MANUALS', items: [] });

function trusted({ id, job, cause, result = 'correct', correctionCount = 0, createdAt = '2026-08-17T00:00:00Z', vehicle = { year: 2008, make: 'Kia', model: 'Sorento' } }) {
  return {
    id,
    request_id: job,
    stored_at: createdAt,
    metadata: { trustedForTraining: true, createdAt, source:'confirmed_repair_case', shopId:'shop-fixture' },
    labels: {
      vehicle,
      rawAiOutput: cause,
      mechanicAssessment: { diagnosisCorrect: result, fixWorked: result==='correct'?true:result==='wrong'?false:null },
      actualRepair: { notes: cause },
      confirmedRepairCase: { fingerprint: `fp-${id}`, sourceEventFingerprint: `event-${id}`, verifiedCaseFingerprint: `verified-${job}`, correctionCount }
    }
  };
}

test('Quick Ask keeps TSB evidence separate from confirmed-repair share', async () => {
  const client = fakeClient({
    vehicle_tsb_corpus: [
      { id: '1', year: 2008, make: 'Kia', model: 'Sorento', title: 'A/C compressor noise', bulletin_number: 'AC-1', bulletin_date: '2009-01-01', group_name: 'HVAC', subject: 'compressor', body_text: 'whine with air conditioning', source: 'NHTSA_BULK', source_url: 'nhtsa://1' }
    ],
    feedback_examples: [
      trusted({ id: 'a', job: 'J1', cause: 'A/C compressor clutch bearing' }),
      trusted({ id: 'b', job: 'J2', cause: 'A/C compressor clutch bearing' }),
      trusted({ id: 'c', job: 'J3', cause: 'Idler pulley bearing' })
    ]
  });
  const out = await new QuickAskRetriever(client, noManual).ask({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento' },
    query: 'whining when ac is on'
  });
  assert.equal(out.mode, 'RETRIEVAL_ONLY');
  assert.equal(out.queryMode, 'QUERY');
  assert.equal(out.confirmedRepairSampleSize, 2);
  assert.equal(out.commonConfirmedRepairs[0].confirmedCases, 2);
  assert.equal(out.commonConfirmedRepairs[0].observedRepairShare, 1);
  assert.equal(out.commonConfirmedRepairs[0].evidenceStrength, 'LOW');
  assert.equal(out.publishedEvidence[0].bulletin_number, 'AC-1');
  assert.equal(out.retrievalTelemetry.tsbs.pageSize, QUICK_ASK_SCAN_BOUNDS.tsbs.pageSize);
  assert.equal(out.retrievalTelemetry.confirmedRepairs.maxScan, QUICK_ASK_SCAN_BOUNDS.confirmedRepairs.maxScan);
  assert.match(out.warnings.join(' '), /not diagnostic probability/i);
});

test('Quick Ask filters unrelated vehicle evidence for an A/C clutch query', async () => {
  const client = fakeClient({
    vehicle_tsb_corpus: [
      { id: '1', year: 2008, make: 'Kia', model: 'Sorento', title: 'Load carrying capacity labels', bulletin_number: 'TSB-022', bulletin_date: '2009-05-01', group_name: 'Labels', subject: 'FMVSS load carrying capacity', body_text: 'Label requirements for accessories added before retail sale.', source: 'NHTSA_BULK', source_url: 'nhtsa://labels' },
      { id: '2', year: 2008, make: 'Kia', model: 'Sorento', title: 'Engine controls', bulletin_number: 'KT2008090302', bulletin_date: '2008-09-03', group_name: 'Engine', subject: 'P2135 and P2138', body_text: 'Throttle position sensor and accelerator pedal sensor guidance.', source: 'LEMON_MANUALS', source_url: 'lemon://etc' },
      { id: '3', year: 2008, make: 'Kia', model: 'Sorento', title: 'A/C compressor noise', bulletin_number: 'AC-1', bulletin_date: '2009-02-01', group_name: 'HVAC', subject: 'Air conditioning compressor noise', body_text: 'Inspect compressor operation when the A/C is engaged.', source: 'LEMON_MANUALS', source_url: 'lemon://ac' }
    ],
    feedback_examples: [
      trusted({ id: 'ac', job: 'J1', cause: 'A/C compressor clutch bearing' }),
      trusted({ id: 'brake', job: 'J2', cause: 'Brake caliper sticking' })
    ]
  });

  const out = await new QuickAskRetriever(client, noManual).ask({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento' },
    query: 'ac clutch'
  });

  assert.deepEqual(out.publishedEvidence.map(x => x.bulletin_number), ['AC-1']);
  assert.equal(out.confirmedRepairSampleSize, 1);
  assert.deepEqual(out.commonConfirmedRepairs.map(x => x.cause), ['A/C compressor clutch bearing']);
});

test('Quick Ask long warm-up complaint rejects one-token junk and prioritizes exact DTC evidence', async () => {
  const tucson = { year: 2005, make: 'Hyundai', model: 'Tucson' };
  const client = fakeClient({
    vehicle_tsb_corpus: [
      { id: '1', ...tucson, title: 'A/T harsh delayed engagement', bulletin_number: 'AT-OLD', bulletin_date: '2007-09-01', group_name: 'Transmission', subject: 'Harsh engagement into drive or reverse', body_text: 'Automatic transaxle may engage harshly into drive.', source: 'LEMON_MANUALS', source_url: 'lemon://at' },
      { id: '2', ...tucson, title: 'ECM PCM VIN writing', bulletin_number: 'ECM-VIN', bulletin_date: '2004-10-01', group_name: 'Engine Controls', subject: 'ECM and PCM VIN writing', body_text: 'Procedure for engine control module replacement.', source: 'LEMON_MANUALS', source_url: 'lemon://ecm' },
      { id: '3', ...tucson, title: 'Tucson P0171 P0174 system too lean', bulletin_number: '08-FL-006', bulletin_date: '2008-05-01', group_name: 'Engine', subject: 'Tucson P0171 P0174 system too lean', body_text: 'Inspect air filter housings for 2.0L and 2.7L engines when P0171 or P0174 is present.', source: 'NHTSA_BULK', source_url: 'nhtsa://08-FL-006' }
    ],
    feedback_examples: [
      trusted({
        id: 'weak-engine-only', job: 'HY-1',
        cause: 'Severe engine cooling system fluid loss resulting in critical thermal overload and engine overheating',
        vehicle: tucson
      })
    ]
  });

  const out = await new QuickAskRetriever(client, noManual).ask({
    vehicle: { ...tucson, engine: '2.7L V6' },
    query: 'smoke from under the hood when i drive some distance and engine warms up P0300 P0171'
  });

  assert.deepEqual(out.publishedEvidence.map(x => x.bulletin_number), ['08-FL-006']);
  assert.deepEqual(out.commonConfirmedRepairs, []);
  assert.equal(out.confirmedRepairSampleSize, 0);
});

test('Quick Ask ranks relevant TSBs beyond the first 250 vehicle rows', async () => {
  const filler = Array.from({ length: 275 }, (_, i) => ({
    id: String(i).padStart(4, '0'),
    year: 2008,
    make: 'Kia', model: 'Sorento',
    title: `Unrelated bulletin ${i}`,
    bulletin_number: `FILL-${i}`,
    bulletin_date: '2008-01-01',
    group_name: 'Body',
    subject: 'trim information',
    body_text: 'Unrelated body trim information.',
    source: 'NHTSA_BULK',
    source_url: `nhtsa://fill/${i}`
  }));
  filler.push({
    id: '9999', year: 2008, make: 'Kia', model: 'Sorento',
    title: 'A/C compressor clutch whine', bulletin_number: 'AC-LATE', bulletin_date: '2009-01-01',
    group_name: 'HVAC', subject: 'Air conditioning compressor clutch noise',
    body_text: 'Whine when the A/C compressor clutch engages.', source: 'NHTSA_BULK', source_url: 'nhtsa://late'
  });

  const client = fakeClient({ vehicle_tsb_corpus: filler, feedback_examples: [] });
  const out = await new QuickAskRetriever(client, noManual).ask({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento' },
    query: 'ac clutch whine'
  });

  assert.deepEqual(out.publishedEvidence.map(x => x.bulletin_number), ['AC-LATE']);
  assert.equal(out.retrievalTelemetry.tsbs.scanLimitReached, false);
});

test('Quick Ask keeps older vehicle outcomes after 500 newer global feedback rows', async () => {
  const newerOtherVehicles = Array.from({ length: 500 }, (_, i) => trusted({
    id: `other-${String(i).padStart(3, '0')}`,
    job: `OTHER-${i}`,
    cause: 'Unrelated repair',
    createdAt: `2026-08-17T${String(23 - Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`,
    vehicle: { year: 2020, make: 'Ford', model: 'F-150' }
  }));
  const olderTarget = trusted({
    id: 'target-old', job: 'KIA-1', cause: 'A/C compressor clutch bearing',
    createdAt: '2026-08-01T00:00:00Z'
  });
  const client = fakeClient({ vehicle_tsb_corpus: [], feedback_examples: [...newerOtherVehicles, olderTarget] });

  const out = await new QuickAskRetriever(client, noManual).ask({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento' },
    query: 'ac clutch'
  });

  assert.equal(out.confirmedRepairSampleSize, 1);
  assert.deepEqual(out.commonConfirmedRepairs.map(x => x.cause), ['A/C compressor clutch bearing']);
  assert.equal(out.retrievalTelemetry.confirmedRepairs.rowsScanned, 1);
  assert.equal(out.retrievalTelemetry.confirmedRepairs.vehicleFilterStage, 'database-json');
});

test('Quick Ask surfaces a partial-results warning at the TSB maximum scan bound', async () => {
  const maxScan = QUICK_ASK_SCAN_BOUNDS.tsbs.maxScan;
  const rows = Array.from({ length: maxScan }, (_, i) => ({
    id: String(i).padStart(6, '0'), year: 2008, make: 'Kia', model: 'Sorento',
    title: `Unrelated bulletin ${i}`, bulletin_number: `FILL-${i}`, bulletin_date: '2008-01-01',
    group_name: 'Body', subject: 'trim information', body_text: 'Unrelated body trim information.',
    source: 'NHTSA_BULK', source_url: `nhtsa://fill/${i}`
  }));
  rows.push({
    id: '999999', year: 2008, make: 'Kia', model: 'Sorento',
    title: 'A/C compressor clutch whine', bulletin_number: 'AC-OUTSIDE-BOUND', bulletin_date: '2009-01-01',
    group_name: 'HVAC', subject: 'Air conditioning compressor clutch noise',
    body_text: 'Whine when the A/C compressor clutch engages.', source: 'NHTSA_BULK', source_url: 'nhtsa://outside-bound'
  });

  const out = await new QuickAskRetriever(fakeClient({ vehicle_tsb_corpus: rows, feedback_examples: [] }), noManual).ask({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento' }, query: 'ac clutch whine'
  });

  assert.deepEqual(out.publishedEvidence, []);
  assert.equal(out.retrievalTelemetry.tsbs.rowsScanned, maxScan);
  assert.equal(out.retrievalTelemetry.tsbs.scanLimitReached, true);
  assert.equal(out.retrievalTelemetry.tsbs.resultsMayBePartial, true);
  assert.match(out.warnings.join(' '), /TSB retrieval reached.*results may be partial/i);
});

test('Quick Ask surfaces a partial-results warning at the confirmed-repair maximum scan bound', async () => {
  const maxScan = QUICK_ASK_SCAN_BOUNDS.confirmedRepairs.maxScan;
  const rows = Array.from({ length: maxScan }, (_, i) => trusted({
    id: `target-${String(i).padStart(6, '0')}`, job: `KIA-${i}`, cause: 'Brake caliper sticking'
  }));
  rows.push(trusted({
    id: 'target-999999', job: 'KIA-OUTSIDE', cause: 'A/C compressor clutch bearing'
  }));

  const out = await new QuickAskRetriever(fakeClient({ vehicle_tsb_corpus: [], feedback_examples: rows }), noManual).ask({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento' }, query: 'ac clutch'
  });

  assert.equal(out.confirmedRepairSampleSize, 0);
  assert.deepEqual(out.commonConfirmedRepairs, []);
  assert.equal(out.retrievalTelemetry.confirmedRepairs.rowsScanned, maxScan);
  assert.equal(out.retrievalTelemetry.confirmedRepairs.scanLimitReached, true);
  assert.equal(out.retrievalTelemetry.confirmedRepairs.resultsMayBePartial, true);
  assert.match(out.warnings.join(' '), /Confirmed-repair retrieval reached.*shares may be partial/i);
});

test('Quick Ask returns relevant Repair and Diagnosis references separately', async () => {
  const client = fakeClient({ vehicle_tsb_corpus: [], feedback_examples: [] });
  const manualProvider = async () => ({
    source: 'CHARM',
    fromCache: false,
    items: [
      {
        title: 'Compressor Clutch Relay — 2008 Kia Sorento Service Manual',
        url: 'https://charm.li/Kia/2008/Sorento%204WD%20V6-3.8L/Repair%20and%20Diagnosis/Relays%20and%20Modules/HVAC/Compressor%20Clutch%20Relay/',
        meta: { headings: 'Repair and Diagnosis | HVAC | Compressor Clutch Relay', snippet: 'Heating and air conditioning compressor clutch relay testing and inspection.', matchedKeywords: 'air conditioning, hvac, compressor clutch', facts: '{}' }
      },
      {
        title: 'Steering Rack Inspection',
        url: 'https://charm.li/example/steering',
        meta: { headings: 'Steering', snippet: 'Inspect steering rack bushings for play.', matchedKeywords: 'steering', facts: '{}' }
      },
      {
        title: 'Technical Service Bulletin - Engine Controls',
        url: 'https://charm.li/example/tsb',
        meta: { headings: 'Technical Service Bulletins', snippet: 'Service bulletin for throttle control.', matchedKeywords: 'tsb', facts: '{}' }
      }
    ]
  });

  const out = await new QuickAskRetriever(client, manualProvider).ask({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento', engine: 'V6-3.8L', drivetrain: '4WD' },
    query: 'ac clutch'
  });

  assert.equal(out.repairDiagnosisEvidence.length, 1);
  assert.equal(out.repairDiagnosisEvidence[0].source, 'CHARM');
  assert.match(out.repairDiagnosisEvidence[0].title, /compressor clutch relay/i);
  assert.doesNotMatch(out.repairDiagnosisEvidence[0].title, /steering|bulletin/i);
  assert.equal(out.repairDiagnosisSource, 'CHARM');
});

test('Quick Ask dedupes corrected trusted outcomes and ignores wrong outcomes', async () => {
  const client = fakeClient({
    vehicle_tsb_corpus: [],
    feedback_examples: [
      trusted({ id: 'old', job: 'J1', cause: 'Wrong old cause', result: 'correct', correctionCount: 0, createdAt: '2026-08-17T00:00:00Z' }),
      trusted({ id: 'new', job: 'J1', cause: 'Brake caliper sticking', result: 'correct', correctionCount: 1, createdAt: '2026-08-17T01:00:00Z' }),
      trusted({ id: 'wrong', job: 'J2', cause: 'Wheel bearing', result: 'wrong' })
    ]
  });
  const out = await new QuickAskRetriever(client, noManual).ask({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento' },
    query: ''
  });
  assert.equal(out.queryMode, 'VEHICLE_ONLY');
  assert.equal(out.confirmedRepairSampleSize, 1);
  assert.equal(out.commonConfirmedRepairs.length, 1);
  assert.equal(out.commonConfirmedRepairs[0].cause, 'Brake caliper sticking');
  assert.equal(out.commonConfirmedRepairs[0].observedRepairShare, 1);
  assert.deepEqual(out.repairDiagnosisEvidence, []);
  assert.deepEqual(out.publishedEvidence, []);
  assert.match(out.warnings.join(' '), /manual evidence are not ranked without a query/i);
});

test('Quick Ask collapses duplicate drivetrain bulletin copies and cleans LEMON text', async () => {
  const dirtyBody = 'Engine Management DTCs - P2135 and P2138 - &#09; Description KMA has found this condition. Engine Controls — 2008 Kia Sorento 4WD V6-3.8L Service Manual ~ LEMON Manuals LEMON Manuals : Even more car manuals for everyone: 1960-2025 Home >> Kia >> 2008';
  const client = fakeClient({
    vehicle_tsb_corpus: [
      { id: '1', year: 2008, make: 'Kia', model: 'Sorento', title: 'Engine Controls - P2135/P2138', bulletin_number: 'KT2008090302', bulletin_date: 'Wednesday, September 03, 2008 Area N.America Subject Engine Management', group_name: 'Engine Controls', subject: 'Engine Management DTCs - P2135 and P2138', body_text: dirtyBody, source: 'LEMON_MANUALS', source_url: 'https://example.test/2wd' },
      { id: '2', year: 2008, make: 'Kia', model: 'Sorento', title: 'Engine Controls - P2135/P2138', bulletin_number: 'KT2008090302', bulletin_date: 'Wednesday, September 03, 2008 Area N.America Subject Engine Management', group_name: 'Engine Controls', subject: 'Engine Management DTCs - P2135 and P2138', body_text: `${dirtyBody} duplicate 4wd copy`, source: 'LEMON_MANUALS', source_url: 'https://example.test/4wd' },
      { id: '3', year: 2008, make: 'Kia', model: 'Sorento', title: 'Electronic throttle control', bulletin_number: 'KT2008110401', bulletin_date: 'Tuesday, November 04, 2008 Area N.America', group_name: 'Engine Controls', subject: 'Electronic throttle control guidance', body_text: 'Throttle initialization occurs every time the ignition is turned on.', source: 'LEMON_MANUALS', source_url: 'https://example.test/etc' }
    ],
    feedback_examples: []
  });

  const out = await new QuickAskRetriever(client, noManual).ask({
    vehicle: { year: 2008, make: 'Kia', model: 'Sorento' },
    query: 'P2135 throttle position sensor'
  });

  assert.equal(out.publishedEvidence.filter(x => x.bulletin_number === 'KT2008090302').length, 1);
  assert.equal(out.publishedEvidence[0].bulletin_date, 'September 03, 2008');
  assert.doesNotMatch(out.publishedEvidence[0].body_text, /&#09;|LEMON Manuals|Home >>/i);
  assert.match(out.publishedEvidence[0].body_text, /KMA has found this condition/i);
  assert.ok(out.publishedEvidence[0].body_text.length <= 320);
});

test('Quick Ask requires make and model', async () => {
  const client = fakeClient({ vehicle_tsb_corpus: [], feedback_examples: [] });
  await assert.rejects(() => new QuickAskRetriever(client, noManual).ask({ vehicle: { make: 'Kia' } }), /requires vehicle\.make and vehicle\.model/);
});

test('prior cases require successful trusted lineage, matching engine and active outcome', async () => {
  const vehicle = {year:2008,make:'Kia',model:'Sorento',engine:'3.8L'};
  const makeRow = (id, overrides = {}) => {
    const row = trusted({id,job:id,cause:'A/C compressor clutch bearing',vehicle,...overrides});
    row.metadata.source = 'confirmed_repair_case';
    return row;
  };
  const wrong = makeRow('wrong',{job:'corrected',result:'wrong',correctionCount:1});
  const stale = makeRow('stale',{job:'corrected'});
  const pending = makeRow('pending'); pending.metadata.trustedForTraining = false;
  const missing = makeRow('missing'); delete missing.labels.confirmedRepairCase.verifiedCaseFingerprint;
  const mismatch = makeRow('mismatch',{vehicle:{...vehicle,engine:'3.3L'}});
  const eligible = ['a','b','c','d'].map(id=>makeRow(id));
  const ask = rows => new QuickAskRetriever(fakeClient({feedback_examples:rows}),noManual).ask({vehicle,query:'A/C compressor clutch'});
  assert.deepEqual((await ask([wrong,stale,pending,missing,mismatch])).priorConfirmedCases,[]);
  const out = await ask(eligible);
  assert.equal(out.priorConfirmedCases.length,3);
  assert.ok(out.priorConfirmedCases.every(x=>x.type==='PRIOR_CONFIRMED_CASE' && x.historicalOnly && !x.verifiesCurrentFault && !x.authorizesRepair));
});

// Real manufacturer communication, local in-memory rows only. This does not
// seed a live corpus or activate the separate TSB weighting engine.
const mazdaFixture = require('./fixtures/mazda-01-005-19.json');
const { BoundedQuickAskRetriever } = require('../src/core/knowledge/quick.ask.bounded');
const { applyTsbWeights, MAX_BOOST } = require('../src/brain/tsb.weight.engine');

const mazdaVehicle = { year: 2018, make: 'Mazda', model: 'CX-5' };
const mazdaQuery = 'P0456 EVAP fuel cap sealing';
const mazdaContext = { obdCodes: ['P0456'], symptoms: 'EVAP fuel cap sealing' };

test('issue 211: bounded Ask Brain retrieves real applicable bulletin as published evidence only', async () => {
  const row = mazdaFixture.corpusRow;
  const client = fakeClient({ vehicle_tsb_corpus: [row], feedback_examples: [] });
  const retriever = new BoundedQuickAskRetriever(client, noManual);
  const matched = await retriever.ask({ vehicle: mazdaVehicle, query: mazdaQuery });

  assert.equal(matched.status, 'SUCCESS');
  assert.equal(matched.mode, 'RETRIEVAL_ONLY');
  assert.equal(matched.retrievalTelemetry.tsbs.vehicleFilterStage, 'database');
  assert.equal(matched.publishedEvidence.length, 1);
  assert.equal(matched.publishedEvidence[0].bulletin_number, mazdaFixture.provenance.bulletinNumber);
  assert.equal(matched.publishedEvidence[0].source_url, mazdaFixture.provenance.sourceUrl);
  assert.equal(matched.publishedEvidence[0].source, 'NHTSA_BULK');
  assert.deepEqual(matched.commonConfirmedRepairs, []);
  assert.equal(matched.confirmedRepairSampleSize, 0);
  assert.match(matched.warnings.join(' '), /does not verify a fault or unlock repair authorization/i);
  assert.doesNotMatch(JSON.stringify(matched), /tsbRankScore|tsbBoost|tsbTier/);

  for (const vehicle of [
    { ...mazdaVehicle, year: 2012 },
    { ...mazdaVehicle, make: 'Honda' },
    { ...mazdaVehicle, model: 'CX-30' }
  ]) {
    const result = await retriever.ask({ vehicle, query: mazdaQuery });
    assert.deepEqual(result.publishedEvidence, []);
  }
  const unrelated = await retriever.ask({ vehicle: mazdaVehicle, query: 'windshield wiper motor' });
  assert.deepEqual(unrelated.publishedEvidence, []);

  const empty = await new BoundedQuickAskRetriever(fakeClient({
    vehicle_tsb_corpus: [], feedback_examples: []
  }), noManual).ask({ vehicle: mazdaVehicle, query: mazdaQuery });
  assert.deepEqual(empty.publishedEvidence, []);
  assert.deepEqual(empty.commonConfirmedRepairs, matched.commonConfirmedRepairs);
  assert.equal(empty.confirmedRepairSampleSize, matched.confirmedRepairSampleSize);
});

function loadFixtureCorpus(client) {
  // Exercise the actual trusted adapter. Replace only the database boundary
  // while loading a fresh instance, then restore the require cache.
  const dbPath = require.resolve('../src/db');
  const corpusPath = require.resolve('../src/services/nhtsa.tsb.corpus');
  const priorDb = require.cache[dbPath];
  const priorCorpus = require.cache[corpusPath];
  try {
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { supabase: client } };
    delete require.cache[corpusPath];
    return require(corpusPath).loadNhtsaCorpus;
  } finally {
    if (priorDb) require.cache[dbPath] = priorDb; else delete require.cache[dbPath];
    if (priorCorpus) require.cache[corpusPath] = priorCorpus; else delete require.cache[corpusPath];
  }
}

test('issue 211: real-bulletin adapter wrappers support offline investigation ordering only; removal restores baseline', async () => {
  const row = mazdaFixture.corpusRow;
  const loadCorpus = loadFixtureCorpus(fakeClient({ vehicle_tsb_corpus: [row] }));
  const loaded = await loadCorpus(mazdaVehicle, mazdaContext);
  assert.equal(loaded.totalFetched, 1);
  assert.equal(loaded.trustedTsbReferences.length, 1);
  assert.equal(loaded.references[0].bulletinNumber, mazdaFixture.provenance.bulletinNumber);
  assert.ok(loaded.references[0].matchedSignals.includes('DTC:P0456'));

  const candidates = [
    { id: 'unrelated', system: 'charging', possibleIssues: ['alternator'], obdCodes: ['P0562'],
      rawScore: 0.61, confidence: 0.7, status: 'UNVERIFIED', verified: false, repairAuthorized: false },
    { id: 'applicable', system: 'EVAP', possibleIssues: ['fuel cap sealing'], obdCodes: ['P0456'],
      rawScore: 0.50, confidence: 0.4, status: 'UNVERIFIED', verified: false, repairAuthorized: false }
  ];
  const original = structuredClone(candidates);
  const weight = refs => applyTsbWeights(candidates, mazdaVehicle, refs, { sortByRankScore: true });
  const baseline = weight([]);
  const supported = weight(loaded.trustedTsbReferences);
  assert.deepEqual(baseline.map(c => c.id), ['unrelated', 'applicable']);
  assert.deepEqual(supported.map(c => c.id), ['applicable', 'unrelated']);
  assert.equal(supported[0].tsbTier, 'SUPPORTS');
  assert.ok(supported[0].tsbBoost > 0 && supported[0].tsbBoost <= MAX_BOOST);
  assert.equal(supported[0].tsbRefs[0].bulletinNumber, row.bulletin_number);
  assert.equal(supported[0].tsbRefs[0].source, 'NHTSA_BULK');
  assert.equal(supported[1].tsbBoost, 0);
  assert.deepEqual(supported[1].tsbRefs, []);
  // Preserve every input field, including confidence and authority, byte-for-byte.
  for (const result of supported) {
    const { tsbTier, tsbBoost, tsbRankScore, tsbRefs, ...unchanged } = result;
    assert.deepEqual(unchanged, original.find(c => c.id === result.id));
  }
  assert.deepEqual(candidates, original);
  assert.deepEqual(weight([]), baseline);

  // Published rows cannot be treated as trusted wrappers, even if genuine.
  assert.deepEqual(weight(loaded.references), baseline);
  for (const vehicle of [
    { ...mazdaVehicle, year: 2012 },
    { ...mazdaVehicle, make: 'Honda' },
    { ...mazdaVehicle, model: 'CX-30' }
  ]) {
    const wrongScope = await loadCorpus(vehicle, mazdaContext);
    assert.deepEqual(wrongScope.trustedTsbReferences, []);
    assert.deepEqual(
      applyTsbWeights(candidates, vehicle, loaded.trustedTsbReferences, { sortByRankScore: true }),
      applyTsbWeights(candidates, vehicle, [], { sortByRankScore: true })
    );
  }
  const irrelevant = await loadCorpus(mazdaVehicle, { obdCodes: ['P0562'], symptoms: 'alternator' });
  assert.deepEqual(irrelevant.trustedTsbReferences, []);
  const removed = await loadFixtureCorpus(fakeClient({ vehicle_tsb_corpus: [] }))(mazdaVehicle, mazdaContext);
  assert.deepEqual(weight(removed.trustedTsbReferences), baseline);
});

test('issue 211: actual Ask Brain HTTP route preserves bulletin provenance without diagnostic authority', async () => {
  const express = require('express');
  let rows = [mazdaFixture.corpusRow];
  // Inject only the in-memory data/manual-provider boundary into the real
  // retriever; route, intent, ranking, guarding and response code run unchanged.
  class FixtureRetriever extends BoundedQuickAskRetriever {
    constructor() {
      super(fakeClient({ vehicle_tsb_corpus: rows, feedback_examples: [] }), noManual);
    }
  }
  const boundedPath = require.resolve('../src/core/knowledge/quick.ask.bounded');
  const routePath = require.resolve('../src/routes/quick.ask');
  const priorBounded = require.cache[boundedPath];
  const priorRoute = require.cache[routePath];
  let server;
  try {
    require.cache[boundedPath] = { id: boundedPath, filename: boundedPath, loaded: true,
      exports: { ...priorBounded.exports, BoundedQuickAskRetriever: FixtureRetriever } };
    delete require.cache[routePath];
    const app = express();
    app.use(express.json());
    app.use('/api/quick-ask', require(routePath));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const post = async (vehicle, query) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/quick-ask', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ vehicle, query })
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const matched = await post(mazdaVehicle, mazdaQuery);
    assert.equal(matched.mode, 'RETRIEVAL_ONLY');
    assert.equal(matched.publishedEvidence.length, 1);
    assert.equal(matched.publishedEvidence[0].bulletin_number, mazdaFixture.provenance.bulletinNumber);
    assert.equal(matched.publishedEvidence[0].source_url, mazdaFixture.provenance.sourceUrl);
    assert.deepEqual(matched.commonConfirmedRepairs, []);
    assert.match(matched.warnings.join(' '), /does not verify a fault or unlock repair authorization/i);
    assert.doesNotMatch(JSON.stringify(matched), /tsbRankScore|tsbBoost|tsbTier/);
    assert.deepEqual((await post({ ...mazdaVehicle, year: 2012 }, mazdaQuery)).publishedEvidence, []);
    assert.deepEqual((await post(mazdaVehicle, 'windshield wiper motor')).publishedEvidence, []);
    rows = [];
    const removed = await post(mazdaVehicle, mazdaQuery);
    assert.deepEqual(removed.publishedEvidence, []);
    assert.deepEqual(removed.commonConfirmedRepairs, matched.commonConfirmedRepairs);
    assert.equal(removed.mode, matched.mode);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (priorBounded) require.cache[boundedPath] = priorBounded; else delete require.cache[boundedPath];
    if (priorRoute) require.cache[routePath] = priorRoute; else delete require.cache[routePath];
  }
});

test('D27-01: failed correction is authoritative across Quick Ask and coverage, and incomplete/outage history fails closed', async () => {
  const { validateActiveFeedback } = require('../src/core/learning/active.feedback.projection');
  const { buildCommonVehicleCoverage } = require('../src/services/common.vehicle.knowledge.builder');
  const older=trusted({id:'older',job:'reconcile-job',cause:'A/C compressor clutch bearing'});
  const correction=trusted({id:'correction',job:'reconcile-job',cause:'A/C compressor clutch bearing',result:'wrong',correctionCount:1});
  const ledger=fixtureLedger([older,correction]);
  const tables={ feedback_examples:[older], job_outcome_events:ledger, vehicle_tsb_corpus:[] };
  const client=fakeClient(tables);
  const vehicle={year:2008,make:'Kia',model:'Sorento'};
  const out=await new QuickAskRetriever(client,noManual).ask({vehicle,query:'ac clutch'});
  assert.equal(out.confirmedRepairSampleSize,0);
  assert.deepEqual(out.priorConfirmedCases,[]);
  assert.equal((await buildCommonVehicleCoverage({client})).summary.verifiedRepairCases,0);
  const valid=await validateActiveFeedback(fakeClient({...tables,feedback_examples:[older,correction]}),[older,correction]);
  assert.deepEqual(valid.rows,[correction]);
  const forged={...correction,metadata:{...correction.metadata,shopId:'shop-other'}};
  const falseVerdict={...correction,labels:{...correction.labels,mechanicAssessment:{diagnosisCorrect:'correct',fixWorked:true}}};
  const wrongCount={...correction,labels:{...correction.labels,confirmedRepairCase:{...correction.labels.confirmedRepairCase,correctionCount:2}}};
  assert.deepEqual((await validateActiveFeedback(client,[forged,falseVerdict,wrongCount])).rows,[]);
  const badOwner=ledger.map(event=>({...event,service_jobs:{...event.service_jobs,shop_id:'wrong-shop'}}));
  assert.deepEqual((await validateActiveFeedback(fakeClient({...tables,job_outcome_events:badOwner}),[correction])).rows,[]);
  const legacyOwner=ledger.map(event=>({...event,service_jobs:{...event.service_jobs,shop_id:null}}));
  assert.deepEqual((await validateActiveFeedback(fakeClient({...tables,job_outcome_events:legacyOwner}),[correction])).rows,[correction]);
  const branch={...ledger.at(-1),fingerprint:'other-correction'};
  assert.deepEqual((await validateActiveFeedback(fakeClient({...tables,job_outcome_events:[...ledger,branch]}),[correction])).rows,[]);
  const missingSource={...correction,labels:{...correction.labels,confirmedRepairCase:{...correction.labels.confirmedRepairCase,sourceEventFingerprint:null}}};
  assert.deepEqual((await validateActiveFeedback(client,[missingSource])).rows,[]);
  const faults = fakeClient(tables);
  const normal = faults.from;
  faults.from = name=>name==='job_outcome_events' ? {select:()=>({in:()=>({limit:()=>({data:[ledger[0],ledger[1]],count:3,error:null})})})} : normal(name);
  const truncated=await validateActiveFeedback(faults,[older]);
  assert.deepEqual(truncated.rows,[]);
  assert.equal(truncated.partial,true);
  const partial=await new QuickAskRetriever(faults,noManual).ask({vehicle,query:'ac clutch'});
  assert.equal(partial.confirmedRepairSampleSize,0);
  assert.equal(partial.retrievalTelemetry.confirmedRepairs.authorityValidationPartial,true);
  faults.from = name=>name==='job_outcome_events' ? {select:()=>({in:()=>({limit:()=>({data:null,error:{message:'private db detail'}})})})} : normal(name);
  await assert.rejects(()=>validateActiveFeedback(faults,[older]),{code:'FEEDBACK_STORE_UNAVAILABLE',message:'Feedback authority storage unavailable'});
  const coverage=await buildCommonVehicleCoverage({client:faults});
  assert.equal(coverage.summary.verifiedRepairCases,0);
  assert.equal(coverage.scanTelemetry.verifiedRepairCorpus.errorCode,'SCAN_FAILED');
});
