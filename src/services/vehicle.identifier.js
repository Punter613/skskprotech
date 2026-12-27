'use strict';

// Shop vehicle identifier (Brian's ruling, Dec 26 2026, Stride H1): a plate or
// unit number captured at intake so a safety hold can bind to a vehicle that
// has no VIN on file. Shop-scoped and sensitive: stored only on the shop's own
// job, never logged, never read across shops, never sent to the learning corpus.

const IDENTIFIER_MIN = 2;
const IDENTIFIER_MAX = 15;

// Returns { valid, value }. Blank is valid and means "no identifier".
function parseVehicleIdentifier(raw) {
  if (raw === undefined || raw === null) return { valid: true, value: '' };
  if (typeof raw !== 'string') return { valid: false, value: '' };
  const value = raw.toUpperCase().replace(/[\s.\-]+/g, '');
  if (!value) return { valid: true, value: '' };
  if (!/^[A-Z0-9]+$/.test(value) || value.length < IDENTIFIER_MIN || value.length > IDENTIFIER_MAX) {
    return { valid: false, value: '' };
  }
  return { valid: true, value };
}

function normalizeVehicleIdentifier(raw) {
  const parsed = parseVehicleIdentifier(raw);
  return parsed.valid ? parsed.value : '';
}

// Vehicle as the learning corpus may see it: the shop identifier is removed.
function vehicleWithoutIdentifier(vehicle) {
  if (!vehicle || typeof vehicle !== 'object') return vehicle ?? null;
  const { identifier, ...rest } = vehicle;
  return rest;
}

module.exports = { parseVehicleIdentifier, normalizeVehicleIdentifier, vehicleWithoutIdentifier, IDENTIFIER_MIN, IDENTIFIER_MAX };
