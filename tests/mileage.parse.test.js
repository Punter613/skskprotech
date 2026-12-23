'use strict';

// B22 (Brian's ruling Dec 23 2026): commas accepted, tenths rounded down,
// blank is unknown, anything else is an error.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMileage } = require('../src/core/mileage');

test('B22: accepted odometer forms', () => {
  for (const [input, miles] of [['120000', 120000], ['120,000', 120000], ['120 000', 120000], ['123456.7', 123456], [123456.7, 123456], [0, 0], ['2,000,000', 2000000]]) {
    assert.deepEqual(parseMileage(input), { valid: true, miles }, JSON.stringify(input));
  }
  for (const blank of [undefined, null, '', '   ']) assert.deepEqual(parseMileage(blank), { valid: true, miles: undefined });
});

test('B22: rejected odometer forms', () => {
  for (const input of ['85000.55', 85000.55, '85000.', '-1', -1, '1e5', '0x10', 'abc', true, [], {}, 2_000_001, '2,000,001', '12,34', '1,20,000', NaN, Infinity]) {
    assert.equal(parseMileage(input).valid, false, JSON.stringify(input));
  }
});

test('B22: the shop diagnose lifecycle rejects invalid mileage and normalizes accepted forms', async () => {
  const express = require('express');
  const { diagnosisLifecycle } = require('../src/middleware/job.lifecycle.middleware');
  const app = express();
  app.use(express.json());
  let seen;
  app.use('/api/diagnose', diagnosisLifecycle, (req, res) => { seen = req.body; res.json({ success: true, result: { primaryCause: 'Vacuum leak at intake manifold gasket', probability: [{ cause: 'Vacuum leak at intake manifold gasket', likelihood: 100 }], recommendedTests: ['Smoke test the intake'] } }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const post = body => fetch(`http://127.0.0.1:${server.address().port}/api/diagnose`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const quiet = [console.log, console.warn]; console.log = console.warn = () => {};
  try {
    for (const mileage of ['1e5', 'abc', -5, '85000.55', true]) {
      const res = await post({ vehicle: { make: 'Kia', model: 'Sorento' }, symptoms: ['Rough idle'], mileage });
      assert.equal(res.status, 400, JSON.stringify(mileage));
      assert.equal((await res.json()).error, 'Invalid mileage');
    }
    const ok = await post({ vehicle: { make: 'Kia', model: 'Sorento', mileage: '150,000.8' }, symptoms: ['Rough idle'] });
    assert.equal(ok.status, 200, JSON.stringify(await ok.clone().json()));
    assert.equal(seen.mileage, 150000);
    assert.equal(seen.vehicle.mileage, 150000);
    const stored = Object.values(global.__jobs || {}).map(job => job.vehicle?.mileage);
    assert.ok(stored.includes(150000), 'job record keeps whole miles');
  } finally {
    [console.log, console.warn] = quiet;
    await new Promise(r => server.close(r));
    global.__jobs = {};
  }
});
