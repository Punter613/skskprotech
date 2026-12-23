'use strict';

// B11: invalid tester-quota configuration must never disable the limits.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTestDiagnosisQuota } = require('../src/middleware/test.diagnose');

const ENV = ['SKSK_TEST_DIAGNOSE_DAILY_MAX', 'SKSK_TEST_DIAGNOSE_PER_IP_MAX', 'SKSK_TEST_DIAGNOSE_MAX_IN_FLIGHT', 'SKSK_TEST_DIAGNOSE_MAX_IN_FLIGHT_PER_IP', 'SKSK_TEST_DIAGNOSE_MAX_HOLD_MS'];

function fakeRes() {
  const res = { statusCode: 200, headers: {}, ended: false, listeners: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; res.end(); return res; };
  res.end = () => { res.ended = true; };
  res.once = (event, fn) => { res.listeners[event] = fn; };
  return res;
}
function hit(quota, ip) {
  const res = fakeRes();
  let passed = false;
  quota({ ip }, res, () => { passed = true; });
  return { passed, res };
}
function withEnv(value, fn) {
  const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
  for (const k of ENV) process.env[k] = value;
  const warn = console.warn; console.warn = () => {};
  try { return fn(); } finally {
    console.warn = warn;
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

for (const bad of ['abc', 'Infinity', '0', '-3', 'NaN']) {
  test(`B11: ${bad} as every quota setting keeps safe defaults (per-IP in-flight 1, per-IP daily 8)`, () => {
    withEnv(bad, () => {
      const quota = createTestDiagnosisQuota();
      const first = hit(quota, '203.0.113.5');
      assert.equal(first.passed, true);
      const second = hit(quota, '203.0.113.5');
      assert.equal(second.passed, false, 'a second concurrent request from one address is refused');
      assert.equal(second.res.statusCode, 429);
      first.res.end();
      let allowed = 1;
      for (let i = 0; i < 20; i += 1) {
        const r = hit(quota, '203.0.113.5');
        if (r.passed) { allowed += 1; r.res.end(); }
      }
      assert.equal(allowed, 8, 'per-IP daily cap stays at the default 8');
    });
  });
}

test('B11: a NaN hold bound does not free slots immediately', async () => {
  await withEnv('abc', async () => {
    const quota = createTestDiagnosisQuota();
    const first = hit(quota, '198.51.100.7');
    assert.equal(first.passed, true);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(hit(quota, '198.51.100.7').passed, false, 'slot still held after 20 ms');
    first.res.end();
  });
});

test('B11: valid settings still apply', () => {
  const quota = createTestDiagnosisQuota({ perIpMax: '2', maxInFlightPerIp: '5', maxInFlight: '5', dailyMax: '100' });
  assert.equal(hit(quota, '192.0.2.1').passed, true);
  assert.equal(hit(quota, '192.0.2.1').passed, true);
  assert.equal(hit(quota, '192.0.2.1').passed, false);
});
