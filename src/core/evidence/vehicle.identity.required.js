'use strict';

// Vehicle-specific lanes require a usable year, make and model, either entered
// by the mechanic or returned by existing VIN resolution. This is completeness,
// not verification of identity or component fitment.
const UNKNOWN = /^(?:[-?]+|unknown|unspecified|unidentified|not available|not known|not sure|n\/?a|none|null|undefined|no vehicle loaded)$/i;
function identityText(value) {
  return typeof value === 'string' && value.trim().length>0 && !UNKNOWN.test(value.trim());
}
function hasEssentialVehicleIdentity(vehicle = {}) {
  if (!vehicle || typeof vehicle !== 'object' || Array.isArray(vehicle)) return false;
  const raw = vehicle.year;
  const year = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{4}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(year) && year >= 1886 && year <= new Date().getUTCFullYear()+2 &&
    identityText(vehicle.make) && identityText(vehicle.model);
}
const VEHICLE_IDENTITY_REQUIRED = 'Vehicle identity required: enter year, make and model, or a VIN that can be decoded to those fields. Use Ask Brain for vehicle-agnostic guidance.';
module.exports = { hasEssentialVehicleIdentity, VEHICLE_IDENTITY_REQUIRED };
