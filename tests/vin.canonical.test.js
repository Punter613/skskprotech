'use strict';

// S-01 / T-01 / S2-01: one canonical VIN form for storage, hold binding and
// decode, plus the check-digit status (owner ruling A1, Dec 27 2026:
// MISMATCH is a warning only). Pure: no store, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalVin, vinCheckDigit, expectedVinCheckDigit } = require('../src/services/vin.canonical');

const V = '1HGCM82633A004352';
const VARIANTS = {
  exact: V,
  dashed: '1HGCM-82633-A004352',
  spaced: ' 1HGCM 82633 A004352 ',
  lowercase: '1hgcm82633a004352',
  nbsp: '1HGCM\u00A082633A004352',
  zeroWidth: '\u200B1HGCM\u200C82633A\u200D004352\u2060\uFEFF',
  fullWidth: '１ＨＧＣＭ８２６３３Ａ００４３５２',
  dotSlash: '1HGCM.82633/A004352',
  tabNewline: '1HGCM\t82633\nA004352',
  letterIOQ: 'IHGCM82633AOQ4352'
};

test('canonicalVin folds every typed variant of one VIN to the same 17 characters', () => {
  for (const [label, raw] of Object.entries(VARIANTS)) assert.equal(canonicalVin(raw), V, label);
});

test('canonicalVin returns empty for anything that is not a valid VIN after folding', () => {
  for (const bad of [undefined, null, '', '   ', 'abc', V.slice(0, 16), V + '9', '1HG\u0421M82633A004352' /* Cyrillic С */, '1HGCM82633A00435#', '1HGCM_82633A004352', {}, 12345]) {
    assert.equal(canonicalVin(bad), '', JSON.stringify(bad));
  }
  assert.equal(canonicalVin(V.toLowerCase()), V);
});

test('different VINs stay different after folding', () => {
  assert.notEqual(canonicalVin('1HGCM82633A004352'), canonicalVin('1HGCM82633A004353'));
  assert.notEqual(canonicalVin('1FTFW1EF5FFA00011'), canonicalVin('1FTFW1EF5FFA00012'));
});

test('check digit: known valid VINs are VALID; a one-character typo is MISMATCH; invalid is NOT_APPLICABLE', () => {
  for (const vin of ['1HGCM82633A004352', '1HGBH41JXMN109186' /* X check */, '1M8GDM9AXKP042788', 'KNDJC736385765089', '11111111111111111']) {
    assert.equal(vinCheckDigit(vin), 'VALID', vin);
  }
  assert.equal(expectedVinCheckDigit('1HGBH41JXMN109186'), 'X');
  assert.equal(vinCheckDigit('1hgcm-82633-a004352'), 'VALID', 'status is computed on the canonical VIN');
  assert.equal(vinCheckDigit('1HGCM82633A004353'), 'MISMATCH', 'last-character typo');
  assert.equal(vinCheckDigit('1HGCM82638A004352'), 'MISMATCH', 'check-position typo');
  for (const bad of ['', 'abc', null, V.slice(0, 16)]) assert.equal(vinCheckDigit(bad), 'NOT_APPLICABLE');
  assert.equal(expectedVinCheckDigit('not a vin'), null);
});

test('vin.js re-exports the canonical form; the NHTSA decode path keeps its strict key (no I/O/Q guessing)', () => {
  const vin = require('../src/services/vin');
  assert.equal(vin.canonicalVin, canonicalVin);
  assert.equal(vin.vinCheckDigit, vinCheckDigit);
  assert.equal(vin.normalizeVin(' 1hgcm82633a004352 '), V);
  assert.equal(vin.normalizeVin('IHGCM82633A004352'), 'IHGCM82633A004352');
  const holds = require('../src/services/hold.clearance');
  assert.equal(holds.normalizeVin, canonicalVin, 'hold.clearance keeps its exported name as an alias');
  const identity = require('../src/services/vehicle.identity');
  assert.equal(identity.validVinCheckDigit('1hgcm82633a004352'), true, 'shared check-digit table');
  assert.equal(identity.validVinFormat('IHGCM82633A004352'), false, 'decode path stays strict');
});

test('job intake stores the canonical VIN, keeps what was typed, and records the check-digit status', async () => {
  const db = require('../src/db');
  const saved = { supabase: db.supabase, jobs: global.__jobs, env: process.env.NODE_ENV };
  db.supabase = null; global.__jobs = {}; process.env.NODE_ENV = 'test';
  try {
    const { createJob } = require('../src/services/job.lifecycle');
    const typed = await createJob({ customer: { name: 'Synthetic' }, vin: '1hgcm-82633 a004352', symptoms: ['noise'] }, 'shop_a');
    assert.equal(typed.vehicle.vin, V);
    assert.equal(typed.vehicle.vinEntered, '1hgcm-82633 a004352');
    assert.equal(typed.vehicle.vinCheckDigit, 'VALID');
    assert.equal(typed.vehicle.vinWarning, undefined);

    const clean = await createJob({ customer: { name: 'Synthetic' }, vehicle: { vin: V }, symptoms: ['noise'] }, 'shop_a');
    assert.equal(clean.vehicle.vin, V);
    assert.equal(Object.hasOwn(clean.vehicle, 'vinEntered'), false, 'no vinEntered when nothing changed');

    const typo = await createJob({ customer: { name: 'Synthetic' }, vin: '1HGCM82633A004353', symptoms: ['noise'] }, 'shop_a');
    assert.equal(typo.vehicle.vin, '1HGCM82633A004353');
    assert.equal(typo.vehicle.vinCheckDigit, 'MISMATCH');
    assert.match(typo.vehicle.vinWarning, /warning only and does not block release/);

    const invalid = await createJob({ customer: { name: 'Synthetic' }, vin: 'not-a-vin', symptoms: ['noise'] }, 'shop_a');
    assert.equal(invalid.vehicle.vin, '', 'an invalid VIN stays unset, as release already treats it');
    assert.equal(invalid.vehicle.vinEntered, 'not-a-vin');
    assert.equal(invalid.vehicle.vinCheckDigit, 'NOT_APPLICABLE');

    const none = await createJob({ customer: { name: 'Synthetic' }, symptoms: ['noise'] }, 'shop_a');
    assert.equal(none.vehicle.vin, '');
    assert.equal(Object.hasOwn(none.vehicle, 'vinEntered'), false);
  } finally {
    db.supabase = saved.supabase; global.__jobs = saved.jobs;
    if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env;
  }
});

test('the typed VIN is redacted from observability payloads like the VIN itself', () => {
  const { sanitize } = require('../src/middleware/observability');
  const out = sanitize({ vehicle: { vin: V, vinEntered: '1hgcm-82633', vinCheckDigit: 'VALID' } });
  assert.equal(out.vehicle.vin, '[redacted]');
  assert.equal(out.vehicle.vinEntered, '[redacted]');
  assert.equal(out.vehicle.vinCheckDigit, 'VALID');
});

test('migration 018: identical in db/ and supabase/, idempotent, stored generated column from immutable functions, shop+canon index', () => {
  const root = path.join(__dirname, '..');
  const a = fs.readFileSync(path.join(root, 'db/migrations/018_service_jobs_vin_canon.sql'), 'utf8');
  const b = fs.readFileSync(path.join(root, 'supabase/migrations/20261227020000_service_jobs_vin_canon.sql'), 'utf8');
  assert.equal(a, b);
  const sql = a.replace(/--.*$/gm, '').replace(/\s+/g, ' ').toLowerCase();
  assert.match(sql, /alter table public\.service_jobs add column if not exists vehicle_vin_canon text generated always as \(/);
  assert.match(sql, /\) stored;/);
  assert.match(sql, /translate\(regexp_replace\(upper\(coalesce\(vehicle_vin, ''\)\), '\[\^a-z0-9\]', '', 'g'\), 'ioq', '100'\)/);
  assert.match(sql, /~ '\^\[a-hj-npr-z0-9\]\{17\}\$'/);
  assert.match(sql, /create index if not exists service_jobs_shop_payload_vin_canon_idx on public\.service_jobs \(\(payload->>'shopid'\), vehicle_vin_canon\);/);
  const expr = sql.slice(sql.indexOf('generated always as ('), sql.indexOf(') stored;'));
  const calls = new Set([...expr.matchAll(/\b([a-z_]+)\s*\(/g)].map(m => m[1]));
  for (const fn of calls) {
    assert.ok(['as', 'upper', 'regexp_replace', 'translate', 'coalesce'].includes(fn), 'non-allowlisted function in generated column: ' + fn);
  }
});
