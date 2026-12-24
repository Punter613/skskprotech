const { FAILURE_KEYS, SOURCE_TIERS } = require('./constants');

const LABOR_REALITY_TABLE = {
  [FAILURE_KEYS.TRITON_PLUG]: {
    baseHours: 3.5,
    avgShopTime: 4.2,
    worstCaseNightmare: 8.0,
    rustBeltFactor: 1.4,
    operationLabel: 'Extract broken/fused 3V Triton spark plug sleeves',
    metadata: { sourceTier: SOURCE_TIERS.TECH_KB, lastUpdated: '2026-06' }
  },
  [FAILURE_KEYS.GM_LIFTER]: {
    baseHours: 8.0,
    avgShopTime: 9.5,
    worstCaseNightmare: 14.0,
    rustBeltFactor: 1.2,
    operationLabel: 'Remove cylinder heads and service collapsed AFM lifter banks',
    metadata: { sourceTier: SOURCE_TIERS.TECH_KB, lastUpdated: '2026-06' }
  }
};

// Labor money in integer cents: hours in tenths times the rate in cents,
// rounded half up once to whole cents. No float multiply of dollars.
function laborCostFromCents(hoursTenths, rate) {
  const rateCents = Math.round(Number(rate) * 100);
  if (!Number.isSafeInteger(hoursTenths) || hoursTenths < 0 || !Number.isSafeInteger(rateCents) || rateCents < 0) return 0;
  const cents = (BigInt(hoursTenths) * BigInt(rateCents) + 5n) / 10n;
  return Number(cents) / 100;
}

function calculateJobLabor(failureKey, shopRate, isRustBelt = false) {
  // PR-E: no invented shop rate. Without one, hours are returned and cost is null.
  const priced = typeof shopRate === 'number' && Number.isFinite(shopRate) && shopRate >= 0;
  const job = LABOR_REALITY_TABLE[failureKey];
  if (!job) {
    return {
      hours: 1.5,
      rate: priced ? shopRate : null,
      cost: priced ? laborCostFromCents(15, shopRate) : null,
      laborPriced: priced,
      metadata: { sourceTier: SOURCE_TIERS.HEURISTIC, lastUpdated: '2026-06' }
    };
  }

  let calculatedHours = job.baseHours;
  if (isRustBelt) {
    calculatedHours = Math.round(job.baseHours * job.rustBeltFactor * 10) / 10;
  }

  return {
    bookHours: job.baseHours,
    realWorldHours: calculatedHours,
    avgShopExecutionTime: job.avgShopTime,
    worstCaseNightmareDuration: job.worstCaseNightmare,
    laborCost: priced ? laborCostFromCents(Math.round(calculatedHours * 10), shopRate) : null,
    laborPriced: priced,
    label: job.operationLabel,
    metadata: job.metadata
  };
}

module.exports = { calculateJobLabor, laborCostFromCents };
