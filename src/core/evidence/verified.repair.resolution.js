'use strict';

const { verifiedEstimateInput, fingerprint } = require('./verified.case');

const SCHEMA_VERSION = 1;
const MAX_PART_LINES = 40;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function clean(value, max = 500) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function hours(value) {
  const valid = typeof value === 'number' || (typeof value === 'string' && DECIMAL_INPUT.test(value.trim()));
  const n = valid ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > 40) return null;
  return Math.round(n * 4) / 4;
}

// Explicit mechanic values must never silently fall back to model pricing.
// Only omission selects advisory hours; retain the quarter-hour convention.
function normalizeMechanicHours(value) {
  if (value === undefined) return undefined;
  const normalized = hours(value);
  if (normalized === null) {
    invalidPricing('laborHours must be a finite nonnegative decimal no greater than 40.');
  }
  return normalized;
}

function canonicalOperationId(scope = {}, index = 0) {
  const component = clean(scope.component, 300);
  const cause = clean(scope.cause, 300);
  if (!component && !cause) throw new Error('Verified repair scope contains an invalid operation');

  // Fixed-length hash keeps IDs ASCII-safe, bounded, and stable for Unicode/long causes.
  const digest = fingerprint({ index, component, cause }).slice(0, 32);
  return `VERIFY_OP_${index + 1}_${digest}`;
}

function verifiedOperations(repairScope = []) {
  if (!Array.isArray(repairScope) || !repairScope.length) {
    throw new Error('Verified repair resolution requires persisted repair scope');
  }
  return repairScope.map((scope, index) => Object.freeze({
    operationId: canonicalOperationId(scope, index),
    component: clean(scope.component, 300),
    cause: clean(scope.cause, 300)
  }));
}

function assertOperationBinding(operationId, allowedIds, label) {
  const id = clean(operationId, 200);
  if (!id || !allowedIds.has(id)) throw new Error(`${label} must bind to a VERIFIED_CASE repair operation`);
  return id;
}

const DECIMAL_INPUT = /^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

function invalidPricing(message) {
  const error = new Error(message);
  error.code = 'INVALID_ESTIMATE_PRICING';
  throw error;
}

function partNumberInput(value, label) {
  const valid = typeof value === 'number' || (typeof value === 'string' && DECIMAL_INPUT.test(value.trim()));
  const n = valid ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) {
    invalidPricing(`${label} must be a finite nonnegative decimal within the supported range.`);
  }
  return n;
}

// Use the decimal representation of the accepted numeric value. Round positive
// half-cents up without binary multiplication or accumulating fractional cents.
function decimalRatio(n) {
  const [mantissa, exponent = '0'] = String(n).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = BigInt(whole + fraction);
  const shift = Number(exponent) - fraction.length;
  return shift >= 0 ? [digits * 10n ** BigInt(shift), 1n] : [digits, 10n ** BigInt(-shift)];
}
function roundRatio(numerator, denominator) {
  return (2n * numerator + denominator) / (2n * denominator);
}
function priceCents(n) {
  const [num, den] = decimalRatio(n);
  return roundRatio(num * 100n, den);
}
function safeMoney(cents, label) {
  if (cents > MAX_SAFE_CENTS) invalidPricing(`${label} exceeds the supported cent range.`);
  const amount = Number(cents) / 100;
  // Near the numeric precision limit certain cent values cannot round-trip.
  if (priceCents(amount) !== cents) invalidPricing(`${label} exceeds the supported cent precision.`);
  return amount;
}
function sumPartTotals(lines) {
  const cents = lines.reduce((sum, line) => sum + priceCents(line.total), 0n);
  return safeMoney(cents, 'Parts total');
}

// Normalize only new input; readback of previously fingerprinted snapshots
// remains unchanged. Omission takes the caller's established default.
function normalizeFlatPrice(value, fallback, label) {
  const n = partNumberInput(value === undefined ? fallback : value, label);
  return safeMoney(priceCents(n), label);
}

function calculateEstimateTotals({ estimatedHours, laborRate, partsCost, rustMultiplier = 1 }) {
  if (typeof estimatedHours !== 'number' || !Number.isFinite(estimatedHours) || estimatedHours < 0 || estimatedHours > 40 ||
      typeof rustMultiplier !== 'number' || !Number.isFinite(rustMultiplier) || rustMultiplier < 1) {
    invalidPricing('Estimate hours and rust multiplier must be within the supported finite range.');
  }
  const rateCents = priceCents(normalizeFlatPrice(laborRate, 0, 'laborRate'));
  const partsCents = priceCents(normalizeFlatPrice(partsCost, 0, 'partsCost'));
  const [hoursNum, hoursDen] = decimalRatio(estimatedHours);
  const [rustNum, rustDen] = decimalRatio(rustMultiplier);
  // Round only after the full labor product, then add the two integer-cent
  // components. Never emit Infinity/null or a cent that cannot round-trip.
  const laborCents = roundRatio(hoursNum * rateCents * rustNum, hoursDen * rustDen);
  return {
    laborCost: safeMoney(laborCents, 'Labor total'),
    partsCost: safeMoney(partsCents, 'Parts total'),
    total: safeMoney(laborCents + partsCents, 'Estimate total')
  };
}

function normalizeParts(parts = [], aggregatePartsCost = 0, operations = []) {
  const allowedIds = new Set(operations.map(operation => operation.operationId));
  const defaultOperationId = operations.length === 1 ? operations[0].operationId : '';
  if (!Array.isArray(parts)) invalidPricing('Parts must be an array of detailed part lines.');
  if (parts.length) {
    if (parts.length > MAX_PART_LINES) {
      invalidPricing(`Verified repair resolution supports at most ${MAX_PART_LINES} part lines`);
    }
    const lines = Array.from(parts, (part, index) => {
      const label = `Part line ${index + 1}`;
      if (!part || typeof part !== 'object' || Array.isArray(part)) {
        invalidPricing(`${label} must be an object.`);
      }
      const operationId = assertOperationBinding(part.operationId || defaultOperationId, allowedIds, 'Part line');
      const quantity = partNumberInput(part.quantity, `${label} quantity`);
      const unitCents = priceCents(partNumberInput(part.unitPrice, `${label} unitPrice`));
      const unitPrice = safeMoney(unitCents, `${label} unitPrice`);
      const [num, den] = decimalRatio(quantity);
      const total = safeMoney(roundRatio(num * unitCents, den), `${label} total`);
      return {
        line: index + 1,
        operationId,
        partNumber: clean(part.partNumber, 120),
        description: clean(part.description || part.name || `Part ${index + 1}`, 300),
        quantity,
        unitPrice,
        total,
        source: 'MECHANIC_INPUT'
      };
    });
    sumPartTotals(lines); // check aggregate overflow before any provider dispatch
    return lines;
  }

  const total = normalizeFlatPrice(aggregatePartsCost, 0, 'partsCost');
  return total > 0
    ? [{
        line: 1,
        operationId: assertOperationBinding(defaultOperationId, allowedIds, 'Aggregate parts line'),
        partNumber: '',
        description: 'Mechanic-entered aggregate parts cost',
        quantity: 1,
        unitPrice: total,
        total,
        source: 'MECHANIC_INPUT'
      }]
    : [];
}

function buildVerifiedRepairResolution({
  verifiedCase,
  laborRate,
  laborRateSource = 'MECHANIC_INPUT',
  laborHours,
  modelEstimatedHours,
  parts,
  partsCost,
  operationId
} = {}) {
  const canonical = verifiedEstimateInput(verifiedCase);
  const snapshot = canonical.verifiedCase;
  const repairScope = clone(snapshot.repairScope || []);
  const operations = verifiedOperations(repairScope);
  const allowedIds = new Set(operations.map(operation => operation.operationId));
  const defaultOperationId = operations.length === 1 ? operations[0].operationId : '';
  const laborOperationId = assertOperationBinding(operationId || defaultOperationId, allowedIds, 'Labor line');

  const explicitHours = normalizeMechanicHours(laborHours);
  // The model contract requires a number in [0, 40], not a coercible value.
  const advisoryHours = typeof modelEstimatedHours === 'number' ? hours(modelEstimatedHours) : null;
  if (explicitHours == null && advisoryHours == null) {
    throw new Error('Verified repair resolution requires explicit or valid advisory labor hours');
  }
  const resolvedHours = explicitHours ?? advisoryHours;
  const laborHoursSource = explicitHours != null ? 'MECHANIC_INPUT' : 'MODEL_ADVISORY';
  const rate = normalizeFlatPrice(laborRate, 0, 'laborRate');
  const partLines = normalizeParts(parts, partsCost, operations);
  const partsTotal = sumPartTotals(partLines);

  const resolution = {
    schemaVersion: SCHEMA_VERSION,
    stage: 'REPAIR_RESOLVED',
    verifiedCaseFingerprint: snapshot.fingerprint,
    repairScope,
    operations,
    labor: {
      operationId: laborOperationId,
      hours: resolvedHours,
      hourlyRate: rate,
      hoursSource: laborHoursSource,
      rateSource: clean(laborRateSource, 80) || 'UNKNOWN'
    },
    parts: partLines,
    partsTotal,
    pricingAuthority: 'MECHANIC',
    diagnosticAuthority: 'VERIFIED_CASE'
  };

  return Object.freeze({ ...resolution, fingerprint: fingerprint(resolution) });
}

function assertRepairResolutionIntegrity(resolution, verifiedCase) {
  if (!resolution || resolution.stage !== 'REPAIR_RESOLVED' || !resolution.fingerprint) {
    throw new Error('Estimate requires a canonical repair resolution');
  }
  const canonical = verifiedEstimateInput(verifiedCase).verifiedCase;
  if (resolution.verifiedCaseFingerprint !== canonical.fingerprint) {
    throw new Error('Repair resolution does not belong to VERIFIED_CASE');
  }
  const expectedOperations = verifiedOperations(canonical.repairScope || []);
  if (fingerprint(resolution.operations || []) !== fingerprint(expectedOperations)) {
    throw new Error('Repair resolution operation set does not match VERIFIED_CASE');
  }
  const allowedIds = new Set(expectedOperations.map(operation => operation.operationId));
  assertOperationBinding(resolution.labor?.operationId, allowedIds, 'Labor line');
  for (const part of resolution.parts || []) assertOperationBinding(part?.operationId, allowedIds, 'Part line');

  const snapshot = clone(resolution);
  const provided = snapshot.fingerprint;
  delete snapshot.fingerprint;
  if (fingerprint(snapshot) !== provided) throw new Error('Repair resolution integrity check failed');
  return clone(resolution);
}

module.exports = {
  SCHEMA_VERSION,
  MAX_PART_LINES,
  buildVerifiedRepairResolution,
  assertRepairResolutionIntegrity,
  normalizeParts,
  normalizeFlatPrice,
  sumPartTotals,
  calculateEstimateTotals,
  normalizeMechanicHours,
  hours,
  canonicalOperationId,
  verifiedOperations
};
