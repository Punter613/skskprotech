'use strict';
// PR C (S-03 / S-04 / S2-02 / R-04 / S2-06): normalization, scoped denial,
// public recall corpus, benign corpus and a timing bound.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { detectCriticalSafety, detectSafetyAdvisories, reportedSinkingBrake } = require('../src/core/orchestrator/reported.safety');
const { normalizeObservation, negatedBefore } = require('../src/core/orchestrator/observation.normalize');

function corpus(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8').split('\n')
    .map(line => line.replace(/\r$/, ''))
    .filter(line => line.trim() && !line.startsWith('#'))
    .map(line => line.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/\\t/g, '\t'));
}

test('normalizeObservation folds Unicode, spacing, quotes, lookalikes, case and contractions', () => {
  assert.equal(normalizeObservation('Brakes\u00a0 \tFAILED'), 'brakes failed');
  assert.equal(normalizeObservation('bra\u00adkes fa\u200biled'), 'brakes failed');
  assert.equal(normalizeObservation('ＢＲＡＫＥＳ'), 'brakes');
  assert.equal(normalizeObservation('br\u0430k\u0435s \u03bfn'), 'brakes on');
  assert.equal(normalizeObservation('it doesn\u2019t stop'), 'it does not stop');
  assert.equal(normalizeObservation("they aren't, it isn't, we can't, it won't, he couldn't"), 'they are not, it is not, we cannot, it will not, he could not');
  assert.equal(normalizeObservation("the engine's smoking"), 'the engine is smoking');
  assert.equal(normalizeObservation('line one\n  line two'), 'line one\nline two');
  assert.equal(normalizeObservation('my breaks dont work'), 'my brakes do not work');
  assert.equal(normalizeObservation('the car breaks down'), 'the car breaks down');
  assert.equal(normalizeObservation('stearing tyre'), 'steering tire');
  const once = normalizeObservation('Engine\u2019s ON\u00a0fire');
  assert.equal(normalizeObservation(once), once, 'idempotent');
});

test('negation is scoped to three words before the hazard span (S-04)', () => {
  assert.equal(negatedBefore('there was no '), true);
  assert.equal(negatedBefore('never had any '), true);
  assert.equal(negatedBefore('not really sure about the '), false);
  assert.equal(negatedBefore('oil is not leaking and the '), false);
  for (const text of [
    'the engine is on fire and oil is not leaking',
    'brake pedal sinks when stopped and the noise does not go away',
    'engine is on fire with no flames visible yet',
    'smoke from under the hood, oil is not low',
    'the steering locked up and the radio does not work'
  ]) assert.equal(detectCriticalSafety([text]).triggered, true, text);
  assert.equal(reportedSinkingBrake(['brake pedal sinks when stopped and the noise does not go away']), true);
  for (const text of ['brakes are not failing', 'no smoke', 'never lost steering', 'brake pedal does not sink', 'pedal never sinks to the floor'])
    assert.equal(detectCriticalSafety([text]).triggered, false, text);
});

test('public hazard corpus: every line holds DO NOT DRIVE', () => {
  const lines = corpus('hazard-recall-public.txt');
  assert.ok(lines.length >= 80, `need >= 80 hazard lines, have ${lines.length}`);
  const misses = lines.filter(line => !detectCriticalSafety([line]).triggered);
  assert.deepEqual(misses, []);
});

test('public benign corpus: no line holds and advisories never throw', () => {
  const lines = corpus('benign-public.txt');
  assert.ok(lines.length >= 40, `need >= 40 benign lines, have ${lines.length}`);
  const holds = lines.filter(line => detectCriticalSafety([line]).triggered);
  assert.deepEqual(holds, []);
  for (const line of lines) assert.ok(Array.isArray(detectSafetyAdvisories([line])));
});

test('new classes carry their own DO NOT DRIVE warnings', () => {
  const { criticalSafetyResult } = require('../src/core/orchestrator/reported.safety');
  const airbag = detectCriticalSafety(['the passenger airbag went off in the crash']);
  assert.ok(airbag.hazards.includes('airbagDeployed'));
  assert.match(criticalSafetyResult(airbag).safetyWarning, /airbag deployment/i);
  const battery = detectCriticalSafety(['battery is swelling']);
  assert.ok(battery.hazards.includes('batteryHazard'));
  assert.match(criticalSafetyResult(battery).safetyWarning, /battery/i);
  // An airbag WARNING LIGHT stays an advisory, not a hold.
  assert.equal(detectCriticalSafety(['airbag light is on']).triggered, false);
});

test('bare clarification reports stay advisories (owner rulings unchanged)', () => {
  for (const text of ['fire', 'brakes stopped', 'pedal to the floor'])
    assert.equal(detectCriticalSafety([text]).triggered, false, text);
});

test('timing: 20 inputs x 2000 chars stays under 150 ms worst case', () => {
  const seeds = [
    'brakes '.repeat(300), 'not '.repeat(500), 'smoke from '.repeat(200), 'the steering wheel suddenly '.repeat(80),
    'tire tread '.repeat(200), 'a'.repeat(2000), 'no no no '.repeat(250), 'battery is '.repeat(200),
    'fuel is '.repeat(250), 'car will not '.repeat(160), "it's ".repeat(400), 'brakes\u00a0\u200b'.repeat(250),
    'in park and '.repeat(180), 'airbags '.repeat(250), '.,;'.repeat(700), 'steering '.repeat(230),
    'on fire with no '.repeat(130), 'pedal is '.repeat(230), 'x '.repeat(1000), 'brake pedal sinks and '.repeat(95)
  ];
  const inputs = seeds.map(seed => seed.slice(0, 1990) + ' end');
  assert.equal(inputs.length, 20);
  for (const input of inputs) assert.ok(input.length >= 1990 && input.length <= 2000);
  let worst = 0;
  for (let round = 0; round < 3; round++) {
    for (const input of inputs) {
      const start = process.hrtime.bigint();
      detectCriticalSafety([input]);
      detectSafetyAdvisories([input]);
      worst = Math.max(worst, Number(process.hrtime.bigint() - start) / 1e6);
    }
  }
  const start = process.hrtime.bigint();
  detectCriticalSafety(inputs);
  const batch = Number(process.hrtime.bigint() - start) / 1e6;
  assert.ok(worst < 150, `worst single input ${worst.toFixed(1)} ms`);
  assert.ok(batch < 150 * 20, `batch ${batch.toFixed(1)} ms`);
});

test('S2-06: hazard text in confirmedFault, units or name of a recorded test holds', () => {
  const { lockReassessmentSafety, hasPersistedSafetyHold } = require('../src/services/diagnostic.reassessment');
  const base = test => ({
    intake: {}, tests: [{ id: 't1', recordedAt: '2026-12-27T09:00:00.000Z', ...test }],
    diagnosis: { revision: 1, recordedAt: '2026-12-27T08:00:00.000Z', result: { driveDisposition: 'OK_TO_DRIVE' } }
  });
  const held = test => hasPersistedSafetyHold(lockReassessmentSafety(base(test), { driveDisposition: 'OK_TO_DRIVE', primaryCause: 'x' }));
  assert.equal(held({ name: 'Road test: brakes quit at 20 mph', result: 'Yes' }), true, 'name');
  assert.equal(held({ name: 'Visual', result: 'Observed', evidenceRole: 'CONFIRMS', confirmedFault: 'Brake hose burst and is spraying fluid' }), true, 'confirmedFault');
  assert.equal(held({ name: 'Pedal travel', result: '100', units: '% - pedal goes to the floor' }), true, 'units');
  assert.equal(held({ name: 'Pedal travel', result: 'brakes failed' }), true, 'result (control)');
  // Procedure-style names prefilled from guidance are prompts, not reports.
  assert.equal(held({ name: 'Verify whether the brake pedal sinks under steady pressure', result: 'Pedal firm, no drop' }), false, 'procedure name');
  assert.equal(held({ name: 'Does smoke come from under the hood?', result: 'none seen' }), false, 'question name');
  assert.equal(held({ name: 'Brake pedal hold', result: 'firm', units: 'mm', confirmedFault: '' }), false, 'benign fields');
});
