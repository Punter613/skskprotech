'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const { buildQuickEstimate } = require('../src/services/customer.estimate.center');
const { calculateJobLabor } = require('../src/knowledge/labor.matrix');

test('PR-E: quick estimate with labor hours and no shop rate is refused, never priced at $0', () => {
  assert.throws(
    () => buildQuickEstimate({ jobId: 'quote' }, { workItems: [{ description: 'Brake job', laborHours: 2, partsCost: 120 }] }),
    /laborRate is required: labor is not priced until the shop sets a rate/
  );
});

test('PR-E: a line rate or an estimate rate prices labor exactly', () => {
  const line = buildQuickEstimate({ jobId: 'quote' }, { workItems: [{ description: 'Brake job', laborHours: 2, laborRate: 110, partsCost: 120 }] });
  assert.equal(line.workItems[0].laborCost, 220);
  assert.equal(line.workItems[0].estimatedTotal, 340);
  const doc = buildQuickEstimate({ jobId: 'quote' }, { laborRate: 95.5, workItems: [{ description: 'Diag', laborHours: 1.5 }] });
  assert.equal(doc.workItems[0].laborCost, 143.25);
});

test('PR-E: parts-only lines need no rate and carry no labor charge', () => {
  const quote = buildQuickEstimate({ jobId: 'quote' }, { workItems: [{ description: 'Wiper blades', partsCost: 24.99 }] });
  assert.equal(quote.workItems[0].laborCost, 0);
  assert.equal(quote.workItems[0].estimatedTotal, 24.99);
});

test('PR-E: labor matrix returns hours with no cost when no rate is given', () => {
  const unpriced = calculateJobLabor('no-such-key');
  assert.equal(unpriced.cost, null);
  assert.equal(unpriced.rate, null);
  assert.equal(unpriced.laborPriced, false);
  assert.equal(unpriced.hours, 1.5);
  const priced = calculateJobLabor('no-such-key', 80);
  assert.equal(priced.cost, 120);
  assert.equal(priced.laborPriced, true);
});

test('PR-E: no live route or page invents a $65 rate or an $80 parts price', () => {
  assert.doesNotMatch(read('src/routes/diagnose.js'), /laborRate = 65/);
  assert.doesNotMatch(read('src/routes/estimate.js'), /normalizeFlatPrice\(rawLaborRate, 65|SYSTEM_DEFAULT/);
  assert.doesNotMatch(read('src/knowledge/labor.matrix.js'), /shopRate = 65/);
  const center = read('public/estimate-center.html');
  assert.doesNotMatch(center, /id="laborRate"[^>]*value="65"|\?\?65|\$\('laborRate'\)\.value=65/);
  assert.match(center, /Enter the shop labor rate/);
  const lifecycle = read('public/lifecycle.html');
  assert.doesNotMatch(lifecycle, /id="labor"[^>]*value="65"|id="parts"[^>]*value="80"/);
  const index = read('public/index.html');
  assert.doesNotMatch(index, /id="laborRate"[^>]*value="65"|id="partsCost"[^>]*value="80"|resetField\('laborRate', '65'\)|resetField\('partsCost', '80'\)/);
  assert.doesNotMatch(index, /laborRate: Number\(document\.getElementById\('laborRate'\)\.value \|\| 0\)/);
});

test('PR-E docs: stale Buyer, fabricated-route and front-door claims are corrected', () => {
  const readme = read('README.md');
  const arch = read('ARCHITECTURE_ANALYSIS.md');
  assert.doesNotMatch(readme, /The Buyer route returns 500 on every valid request/);
  assert.doesNotMatch(arch, /`\/api\/buyer` \| API key/);
  assert.doesNotMatch(arch, /meets the broken estimator first/);
});
