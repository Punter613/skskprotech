# SKSK ProTech — current project state

Snapshot: 2026-11-30. Verified source baseline: main `8ed02feb2bcabfecbf6f38a726f85eabb3224fb8` (#277). This is a living status index, not a claim of production readiness. Historical plans and audit records remain intact. Update this page after material merges, verification or scope changes.

## Mission and operating model

Automotive decision support: evidence, deterministic safety, AI-assisted hypotheses, mechanic confirmation, authorized estimate, completed work and invoice. A hypothesis or trouble code is not a verified failed component. Repair authorization is not permission to drive. The owner approves merges and production activation; Hammer implements and Muse independently reviews. No external production users reported; deployment state is not independently attested here.

## Where things live

| Area | Location | Current role |
|---|---|---|
| Backend | `api/server.js`, `src/routes/` | Node/Express API |
| Browser | `public/`, `public/js/diag-estimate-lifecycle.js` | Static HTML lifecycle, guest intake and shop screens |
| Diagnosis | `src/routes/diagnose.js`, `src/core/` | Evidence and AI-assisted diagnosis |
| Critical safety | `src/core/orchestrator/reported.safety.js`, `src/routes/safety.triage.js` | Deterministic restrictions |
| Offline assistance | `src/routes/offline.assistance.js`, [contract](OFFLINE_ASSISTANCE.md) | Limited deterministic guidance; no confirmed diagnosis |
| Reassessment | `src/services/diagnostic.reassessment.js`, `src/services/atomic.evidence.reassessment.js` | Revision-aware evidence and safety lock |
| Jobs and repair lifecycle | `src/routes/jobs.js`, `jobs.protected.js`, `estimate.authorized.js`, `work.order.js`, `customer.estimate.center.js`, `final.work.invoice.js` (under src/routes) | Verification, estimate, authorization, completion, invoice |
| Knowledge and evidence | `src/core/`, `src/routes/knowledge.builder.js`, `intelligence.routes.js` | Provenance, applicability, scoped learning |
| Other routes | `src/routes/fleet.js`, `vehicle.js`, `quick.ask.js`, `translate.js`, `oem.js`, `test.feedback.js`, `webhooks.js` | Supporting functions; not all audited end to end |
| Persistence | `db/`, `supabase/`, `src/services/` | Database schema, migrations and service boundaries |
| API specification | `openapi.yaml` | Partial coverage; route inventory is broader |
| Tests and CI | `tests/`, `scripts/`, `.github/workflows/`, `.github/actions/` | Regression and runtime gates |
| Governing principles | [Knowledge constitution](../KNOWLEDGE_CONSTITUTION.md), [intent](../INTENT.md) | Evidence and product rules |
| Historical architecture | [Architecture analysis](../ARCHITECTURE_ANALYSIS.md), [legacy](../LEGACY.md), [superseded master plan](../MASTER_PLAN.md) | Context, not current deployment proof |

## Current capabilities and limits

- Main supports deterministic fire, fuel leak, severe overheating, oil-pressure loss, steering loss, flashing-MIL and sinking-brake safety triage, including guest and shop endpoints, offline assistance, and safety-first diagnosis. #276 prevents reassessment candidates from clearing DO_NOT_DRIVE at sanitizer and atomic persistence boundaries. Critical reassessment returns safety-only guidance. Downstream visibility of the restriction and provider-failure behavior during new critical reassessment still need review.
- Offline assistance is not a full offline diagnostic engine. No fabricated component hypotheses, repair authorization or persisted job. See [offline assistance](OFFLINE_ASSISTANCE.md).
- Evidence provenance, component applicability, atomic reassessment, work orders, customer estimates, final invoices and knowledge builder have dedicated contracts in this directory. Passing tests do not eliminate the open audit findings below.
- Groq and Gemini remain the established provider path. Six-provider registry #259 is held, not activated. No paid provider decision made.
- Guest and shop authentication are separate; tenant scope is required. Historical credential rotation and database grants remain unresolved.
- Browser lifecycle exists; Estimate Center authentication and root navigation need remediation. Do not claim index.html has a functioning Verify control.

## Recent delivery ledger

| PR | State | Result |
|---|---|---|
| #258 | Earlier safety groundwork | Deterministic safety outage/quota proof; later safety work builds on this |
| #260 | Merged | Offline assistance, auth and quota independence |
| #262 | Merged | Safety-first diagnosis and deterministic fallback |
| #264 | Merged | Frontend persistent safety banner and diagnosis continuation |
| #268 | Merged | Knowledge builder auth boundary |
| #269 | Merged | Provider capacity classification and safety fallback |
| #231 | Merged | Lifecycle stale-response guards |
| #223, #272 | Merged | F-013 controlled and genuine service-originated revision-conflict regressions; owner approved exceptions to independent execution |
| #235 | Code landed on main | Stress harness; earlier PR metadata inconsistency, do not infer review state from this row |
| #273 | Merged | Benchmark auth and lifecycle isolation preflight |
| #274 | Merged | Network-isolated offline benchmark |
| #275 | Merged | Deterministic offline safety benchmark |
| #276 | Merged | Reassessment safety lock; Muse approved exact head 440bef2; 828/828 regression, 19/19 targeted, 271 syntax, 11/11 gates |
| [#277](https://github.com/Punter613/skskprotech/pull/277) | Merged | Expanded triage and corrected hazard negation; approved exact head 2d1bdce5ad39d9f6cb812a62e0a97130917d98f2; 829/829 regression, 27/27 targeted, 271 syntax, 11/11 gates; Muse approved and owner authorized |
| [#259](https://github.com/Punter613/skskprotech/pull/259) | Open, held | Six-provider registry, exact head 5d0ec75b4ef533f5a2b1b9561181da34cc006c41; provider qualification/owner decision outstanding |

## Verification and CI

Main #276: 828/828 reported test executions, 271 syntax files; independent Muse matched. Merged #277: 829/829 reported executions, not unique test count. The audit reported 79.8% line and 70.8% branch coverage at the earlier baseline; single-process aggregate run had 38 failures attributed to shared global state. These are historical measurements, not refreshed coverage.

Mandatory gates: Integration Pipeline, Provider Runtime, Exact-Head Runtime, Component Applicability, Knowledge Builder, Work Order Authorization, Source Resilience, Atomic Evidence Reassessment, Customer Estimate, Final Invoice, DTC Provenance. **Audit confirmed the CI runtime action overrides PREVIEW_URL to localhost. Green gates are not actual Render deployment attestation.** Repair this before claiming deployed exact-head verification.

Isolated benchmark #274: legacy and current AI diagnosis each 0/50 with no providers, expected failure; not a live AI comparison. #275: 30/30 offline assistance and 30/30 safety triage, mean 2.82 ms and 1.32 ms respectively on isolated loopback, no AI/database. Not production latency or full offline diagnosis.

## Verified audit and remediation queue

Muse reported 44 confirmed, 3 refuted, 1 unclear. This is a summary of the supplied audit, not a replacement for the complete independent findings.

| Priority | Finding | Status |
|---|---|---|
| 1 | Reassessment overrides safety | Closed by #276 for candidate overwrite |
| 2 | Critical triage wordings/categories | Closed by #277 for scoped wording; broader vocabulary and dedicated per-category Diagnose/reassessment tests remain |
| 3 | D-01 concurrent patchJob lost updates | Open, next implementation |
| 4 | Torque guard bypass: 44 ft-lbs, 89 in-lbs, 22 foot-pounds | Open; executed regex confirmed |
| 5 | Estimate Center missing auth script, 401 | Open |
| 6 | C-01 monetary rounding and verified-repair tax | Open |
| 7 | D-03 return-visit cross-shop query and cap | Open |
| 8 | D-02 outcome RPC revision integrity | Open |
| 9 | D-04 PUBLIC RPC execution grants | Open |
| 10 | SEC-03 historical credential exposure | Rotation verification required independently; never reproduce credential |
| 11 | CI-02 unpinned tooling/workflow permissions | Open |
| 12 | Actual Render deployment attestation | Open |
| 13 | CI concurrency and redundant label reruns | Open |

Additional backlog: LEMON raw reference title/URL prompt-side sanitization; unverified-diagnosis AI rate limiting; bulk AI limits; provider deadlines; feedback cache bounds; CSP; error redaction; confidence calibration; VIN interpretation; stale/unreachable code and suspect reference data; customer deletion and retention; fractional mileage; frontend blank mileage, dropped typed DTC, duplicate jobs, PII retention, mobile fleet and preview target; API schema coverage; shared test state; dependency audit recheck; downstream safety visibility; root navigation to lifecycle. Treat as audit follow-ups, not completed fixes.

Corrections: index.html has no Verify step (missing skskVerifyFault element); root lifecycle navigation remains useful. tests/batch makes no AI call; sibling unverified-diagnosis is the relevant rate-limit target. Two NHTSA tests stub fetch. Dependency vulnerability counts unclear because audit endpoint was blocked. Do not repeat as verified.

## Release and handoff rules

Keep exact candidate SHA, test evidence, independent review, owner authorization and merge readback distinct. Never weaken assertions to pass CI. No secrets, raw customer records or provider keys in repository documentation. Keep historical evidence unchanged. No production activation or paid provider changes without owner approval. Update this index when a pending item changes status.
