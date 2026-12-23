'use strict';

// B8 slice: /api/quick-ask never returns internal error text to clients.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => { if (previous) require.cache[resolved] = previous; else delete require.cache[resolved]; };
}

async function withRoute(stubs, run) {
  const restores = Object.entries(stubs).map(([p, e]) => stubModule(p, e));
  const routePath = require.resolve('../src/routes/quick.ask');
  delete require.cache[routePath];
  const warn = console.warn, error = console.error;
  console.warn = () => {}; console.error = () => {};
  const app = express();
  app.use(express.json());
  app.use('/api/quick-ask', require('../src/routes/quick.ask'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  try { await run(`http://127.0.0.1:${server.address().port}/api/quick-ask`); } finally {
    console.warn = warn; console.error = error;
    await new Promise(r => server.close(r));
    delete require.cache[routePath];
    restores.reverse().forEach(fn => fn());
  }
}
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  .then(async res => ({ status: res.status, body: await res.json() }));

test('B8: an internal retrieval failure is a generic 500 with no error detail', async () => {
  class Failing { async ask() { throw new Error('connect ECONNREFUSED 10.0.0.7:5432 relation "corpus_secret" does not exist'); } }
  await withRoute({ '../src/core/knowledge/quick.ask.bounded': { BoundedQuickAskRetriever: Failing } }, async url => {
    const res = await post(url, { vehicle: { year: 2017, make: 'Kia', model: 'Sorento' }, query: 'rough idle' });
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'Quick ask could not be completed');
    assert.doesNotMatch(JSON.stringify(res.body), /ECONNREFUSED|10\.0\.0\.7|corpus_secret/);
  });
});

test('B8: the known input-validation message is still returned as a 400', async () => {
  class Invalid { async ask() { throw new Error('Quick ask requires vehicle.make and vehicle.model'); } }
  await withRoute({ '../src/core/knowledge/quick.ask.bounded': { BoundedQuickAskRetriever: Invalid } }, async url => {
    const res = await post(url, { vehicle: {}, query: 'x' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /requires vehicle\.make and vehicle\.model/);
  });
});

test('B8: a VIN decode failure warns without upstream error text', async () => {
  await withRoute({ '../src/services/vin': { decodeVinNhtsa: async () => { throw new Error('getaddrinfo ENOTFOUND vpic.internal.example token=abc123'); } } }, async () => {
    const { resolveVehicle } = require('../src/routes/quick.ask');
    const out = await resolveVehicle({ vin: '5XYPGDA30HG000001', make: 'Kia', model: 'Sorento' });
    assert.equal(out.warning, 'VIN decode unavailable; manual applicability is based on the entered vehicle fields.');
  });
});
