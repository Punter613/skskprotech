'use strict';

// Stride J1 (owner ruling Brian, Dec 26 2026): all ten tire cord, steel belt,
// steel and wire phrasings found by the Dec 26 probe hold DO NOT DRIVE under
// the Dec 23 tireStructure ruling. Belts, cords and wires that are not on a
// tire, negations and fixed history never hold.

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectCriticalSafety } = require('../src/core/orchestrator/reported.safety');
const { detectedRecallClasses } = require('../src/core/orchestrator/reported.safety.recall');

const RULED = [
  'Left front tire shows cords',
  'tire is showing cords',
  'showing cords on the left front',
  'can see the cords on the tire',
  'tire worn down to the cords',
  'tire worn to the steel belts',
  'tire tread down to the belts',
  'shows steel belts',
  'steel showing on the tire',
  'wires showing on the tire'
];

const VARIANTS = [
  'LF tire now shows cords at the shoulder',
  // H1 residual (Dec 26 2026): the post-clearance retest phrasing.
  'now shows cords at the shoulder',
  'showing steel on the inside edge',
  'right rear tyre has wires showing',
  'tire has steel belts exposed',
  'customer says the sidewall is showing cords',
  'tires worn all the way down to the steel',
  'seeing steel belts on the inside edge',
  'cords showing through the tread on the passenger side tire',
  'steel poking through on the driver side front tire'
];

const NOT_HELD = [
  'no cords showing on any tire',
  'cords are not showing',
  'tire is not showing cords',
  'no steel showing on the tire',
  'tire is bald',
  'tire worn down to 4/32',
  'serpentine belt worn down to the cords',
  'drive belt shows cords',
  'timing belt showing cords',
  'inspection shows belt wear',
  'seat belt shows wear',
  'power cord showing on the dash',
  'wires showing under the dash',
  'checked for cords showing on the tire',
  'replaced the tire that was showing cords last year and it was fixed'
];

test('J1: the ten ruled tire cord and belt phrasings hold DO NOT DRIVE', () => {
  for (const phrase of RULED) {
    assert.ok(detectedRecallClasses([phrase]).has('tireStructure'), phrase);
    const detected = detectCriticalSafety([phrase]);
    assert.equal(detected.triggered, true, phrase);
  }
});

test('J1: close variants of the same hazard hold', () => {
  for (const phrase of VARIANTS) assert.equal(detectCriticalSafety([phrase]).triggered, true, phrase);
});

test('J1: non-tire belts and cords, negations, tread depths and fixed history do not hold', () => {
  for (const phrase of NOT_HELD) assert.equal(detectCriticalSafety([phrase]).triggered, false, phrase);
});

test('J1: a new phrasing does not suppress another reported hazard in the same report', () => {
  const detected = detectCriticalSafety(['no cords showing on the tire', 'brake pedal goes all the way down']);
  assert.equal(detected.triggered, true);
});
