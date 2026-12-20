'use strict';

const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

function createExactCentCodec(invalidMoney) {
  // Authorized snapshots are already denominated in cents. Never round, coerce,
  // or default them during billing: that would create a new unauthorized price.
  function toCents(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw invalidMoney();
    const [mantissa, exponent = '0'] = String(value).split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    const digits = BigInt(whole + fraction);
    const shift = Number(exponent) + 2 - fraction.length;
    let cents;
    if (shift >= 0) {
      cents = digits * 10n ** BigInt(shift);
    } else {
      const divisor = 10n ** BigInt(-shift);
      if (digits % divisor !== 0n) throw invalidMoney();
      cents = digits / divisor;
    }
    if (cents > MAX_SAFE_CENTS) throw invalidMoney();
    return cents;
  }

  function fromCents(cents) {
    if (cents > MAX_SAFE_CENTS) throw invalidMoney();
    const amount = Number(cents) / 100;
    if (toCents(amount) !== cents) throw invalidMoney();
    return amount;
  }
  return { toCents, fromCents };
}

module.exports = { createExactCentCodec };
