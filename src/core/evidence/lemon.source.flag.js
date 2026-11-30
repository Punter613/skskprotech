'use strict';

/**
 * Single switch for the LEMON (lemon-manuals.*) / CHARM manual-mirror source.
 *
 * lemon-manuals.la is an unlicensed repair-manual mirror. For a commercial
 * product, scraping it and surfacing its pages is copyright/licensing exposure,
 * so the source is OFF unless an operator explicitly opts in with
 *
 *   SKSK_LEMON_SOURCE_ENABLED=true
 *
 * When off, no runtime path (live scrape, stored-navigation probe, TSB harvest,
 * manual path resolution, targeted worker) issues a request to the mirror, and
 * stored LEMON evidence is not reused. Callers receive empty manual evidence and
 * the diagnostic pipeline continues on the remaining sources (NHTSA bulk TSB
 * corpus, NHTSA ODI recalls/complaints, confirmed repairs).
 *
 * The legacy LEMON_EVIDENCE_ENABLED=false kill switch still forces the source
 * off even when SKSK_LEMON_SOURCE_ENABLED=true.
 */

const LEMON_SOURCE_FLAG = 'SKSK_LEMON_SOURCE_ENABLED';
const LEGACY_KILL_SWITCH = 'LEMON_EVIDENCE_ENABLED';
const LEMON_SOURCE_DISABLED_REASON =
  `LEMON manual source disabled (${LEMON_SOURCE_FLAG} is not "true")`;

function envTrue(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === null) return false;
  return /^(?:1|true|on|yes|enabled)$/i.test(String(raw).trim());
}

function envExplicitlyFalse(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return false;
  return /^(?:0|false|off|no|disabled)$/i.test(String(raw).trim());
}

function isLemonSourceEnabled() {
  if (envExplicitlyFalse(LEGACY_KILL_SWITCH)) return false;
  return envTrue(LEMON_SOURCE_FLAG);
}

class LemonSourceDisabledError extends Error {
  constructor(message = LEMON_SOURCE_DISABLED_REASON) {
    super(message);
    this.name = 'LemonSourceDisabledError';
    this.code = 'LEMON_SOURCE_DISABLED';
  }
}

/** Throws before any network I/O when the source is disabled. */
function assertLemonSourceEnabled(context = 'LEMON request') {
  if (!isLemonSourceEnabled()) {
    throw new LemonSourceDisabledError(`${LEMON_SOURCE_DISABLED_REASON}; blocked ${context}`);
  }
}

module.exports = {
  LEMON_SOURCE_FLAG,
  LEGACY_KILL_SWITCH,
  LEMON_SOURCE_DISABLED_REASON,
  LemonSourceDisabledError,
  isLemonSourceEnabled,
  assertLemonSourceEnabled
};
