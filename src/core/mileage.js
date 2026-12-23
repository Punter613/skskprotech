'use strict';

// B22 (Brian's ruling, Dec 23 2026): an odometer entry may use thousands
// separators ("120,000") or spaces, and tenths ("123456.7") are rounded down.
// Blank or missing is unknown (never 0). Anything else is invalid and the
// caller rejects it with an error instead of guessing.
const MAX_MILES = 2_000_000;

function parseMileage(value) {
  if (value === undefined || value === null) return { valid: true, miles: undefined };
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return { valid: false };
    const miles = Math.floor(value);
    if (miles > MAX_MILES || Math.abs(value - miles) >= 1) return { valid: false };
    // Only tenths are accepted from a numeric input as well.
    if (Math.round((value - miles) * 10) / 10 !== Math.round((value - miles) * 1e9) / 1e9) return { valid: false };
    return { valid: true, miles };
  }
  if (typeof value !== 'string') return { valid: false };
  const text = value.trim();
  if (text === '') return { valid: true, miles: undefined };
  // Digits with optional comma/space thousands groups, then optional tenths.
  if (!/^(?:\d{1,3}(?:[, ]\d{3})+|\d{1,7})(?:\.\d)?$/.test(text)) return { valid: false };
  const miles = Math.floor(Number(text.replace(/[, ]/g, '')));
  if (!Number.isSafeInteger(miles) || miles > MAX_MILES) return { valid: false };
  return { valid: true, miles };
}

module.exports = { parseMileage, MAX_MILES };
