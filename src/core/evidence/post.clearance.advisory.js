'use strict';

// Stride J2 R2 (owner ruling Brian, Dec 26 2026, Option B): after an audited
// clearance, a model do-not-drive signal is shown as this advisory and never
// forms a hold. Only a real reported hazard re-holds.
const POST_CLEARANCE_MODEL_ADVISORY = 'AI flagged a possible safety concern after the hold was cleared. This is not a driving hold and is not verified: inspect before release.';

module.exports = { POST_CLEARANCE_MODEL_ADVISORY };
