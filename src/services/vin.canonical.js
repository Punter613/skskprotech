'use strict';

// S-01 / T-01 / S2-01: the one canonical VIN form, used for storage, hold
// binding and decode. NFKC folds full-width characters; whitespace (incl.
// NBSP), zero-width characters and the separators - . / are removed; I, O and
// Q (never valid in a VIN) map to 1, 0 and 0, which can only over-match (the
// safe direction for a safety hold). Returns '' unless 17 valid characters
// remain. The SQL column service_jobs.vehicle_vin_canon (migration 018)
// mirrors these rules.
const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/;
const VIN_STRIP = /[\s\u00A0\u200B-\u200D\u2060\uFEFF.\/-]+/g;

function canonicalVin(raw) {
  if (raw === undefined || raw === null) return '';
  const vin = String(raw).normalize('NFKC').replace(VIN_STRIP, '').toUpperCase()
    .replace(/I/g, '1').replace(/[OQ]/g, '0');
  return VIN_PATTERN.test(vin) ? vin : '';
}

// North American check digit (position 9), 49 CFR 565.
const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const VIN_TRANSLITERATION = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9
};

// Expected check character for an already-canonical VIN, or null.
function expectedVinCheckDigit(vin) {
  const value = String(vin || '');
  if (!VIN_PATTERN.test(value)) return null;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const char = value[i];
    sum += (/\d/.test(char) ? Number(char) : VIN_TRANSLITERATION[char]) * VIN_WEIGHTS[i];
  }
  const remainder = sum % 11;
  return remainder === 10 ? 'X' : String(remainder);
}

// 'VALID' | 'MISMATCH' | 'NOT_APPLICABLE' (no valid VIN). Owner ruling A1
// (Dec 27 2026): MISMATCH is a warning only and never blocks a release, since
// many non-North-American VINs do not use the check digit.
function vinCheckDigit(raw) {
  const vin = canonicalVin(raw);
  if (!vin) return 'NOT_APPLICABLE';
  return vin[8] === expectedVinCheckDigit(vin) ? 'VALID' : 'MISMATCH';
}

module.exports = { canonicalVin, vinCheckDigit, expectedVinCheckDigit, VIN_PATTERN };
