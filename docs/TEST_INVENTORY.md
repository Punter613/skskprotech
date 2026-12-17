# ARCH-010 — canonical test inventory

Baseline: main 385f8367b577111b9812d7d5392b1780c2600f6f, December 17, 2026.

The canonical suite is `npm run test:ci` (also `npm test`). Its inventory
guard is invoked before the suite locally and independently by the existing
verify-and-build job. The guard checks tracked and nonignored untracked
repository files against the explicit command chain in package.json. New
test files must be scheduled exactly once or explicitly classified. Missing
files, repeated groups/files, unsupported commands and unexpected npm
lifecycle hooks fail the check. A source-level guard is not proof of semantic
coverage, assertion quality or execution of external infrastructure.

## Reconciliation

Before: 127 Node test files under tests/; 119 distinct files in the canonical
suite, 126 file executions. Eight omitted files consisted of six separately
executed CI policy files, the knowledge builder suite (also run by its own
runtime gate), and the frontend inline script parser. Seven redundant
executions came from lifecycle.http (five runs of 14 tests), verified.case.handoff
(three runs of four tests), and estimate.verified.truth (two runs of seven tests).

After: 128 distinct Node test files (including the new inventory guard tests),
each scheduled once in the canonical chain, plus six standalone assertion
scripts (previously one in the canonical chain). All eight omitted suites
are now included. Focused developer aliases are unchanged; the canonical
handoff group avoids their overlap. Existing independent CI policy and
runtime gate invocations are retained intentionally, so do not add their
counts to the canonical count as though they were additional unique tests.

Baseline 861 Node test executions less 71 repeated executions = 790.
Add 105 existing CI policy tests, 12 knowledge builder/frontend parse tests,
and eight new inventory checks = 915 Node test executions. The standalone
assertion scripts have separate pass/fail outcomes, not included in 915.
These are test runner counts, not distinct code paths or coverage percentages.
The inline script parser retains its existing limitations regarding modules.

## Separate verification

The exact exclusion list and reasons live in scripts/check-test-inventory.js:
live stress/smoke/provider harnesses, the native PostgreSQL/PostgREST lab
and its fixture, plus non-executable helpers and fixtures. Do not run live
or native harnesses implicitly as part of the credential-free suite.
The root legacy stress runner is explicitly excluded, not certified.
This inventory covers the root JavaScript regression and identified harnesses,
not the separate scraper toolchains, all possible test naming conventions,
or every live deployment workflow.

To check the inventory alone:
`node scripts/check-test-inventory.js`

To reproduce the canonical result:
`npm ci --ignore-scripts`, then `npm run test:ci` in a credential-free
environment, and `npm run lint`. Keep all 11 required checks and the separate
runtime assertions intact. No production or hosted database mutation is
part of this change.
