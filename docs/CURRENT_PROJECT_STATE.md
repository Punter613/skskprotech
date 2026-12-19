# SKSK ProTech — current project state

Snapshot: 2026-12-19. Verified source baseline: main `62a1bec35cae5fe90faa22e5246e629aa0ff6d2b` (#334, merged 07:11:51 UTC). Post-#300 delivery is reconciled below. This is a living status index, not a claim of production readiness. Historical plans and audit records remain intact. Update this page after material merges, verification or scope changes.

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
| API specification | `openapi.yaml` | Router parity assertions (#330); 48 of 53 mounted operations documented, five static/preview exclusions |
| Tests and CI | `tests/`, `scripts/`, `.github/workflows/`, `.github/actions/` | Regression and runtime gates |
| Governing principles | [Knowledge constitution](../KNOWLEDGE_CONSTITUTION.md), [intent](../INTENT.md) | Evidence and product rules |
| Historical architecture | [Architecture analysis](../ARCHITECTURE_ANALYSIS.md), [legacy](../LEGACY.md), [superseded master plan](../MASTER_PLAN.md) | Context, not current deployment proof |

## Current capabilities and limits

- Main supports deterministic fire, fuel leak, severe overheating, oil-pressure loss, steering loss, flashing-MIL and sinking-brake safety triage, including guest and shop endpoints, offline assistance, and safety-first diagnosis. #276 prevents reassessment candidates from clearing DO_NOT_DRIVE at sanitizer and atomic persistence boundaries. Critical reassessment returns safety-only guidance. Later #305–307, #308–311 and #321–323/#327 add deterministic authority, reported-hazard coverage, complete guest observations and provider-independent shop reported-critical short circuit. Downstream lock reassertion and the original audit-matrix replay remain open.
- Offline assistance is not a full offline diagnostic engine. No fabricated component hypotheses, repair authorization or persisted job. See [offline assistance](OFFLINE_ASSISTANCE.md).
- Evidence provenance, component applicability, atomic reassessment, work orders, customer estimates, final invoices and knowledge builder have dedicated contracts in this directory. Passing tests do not eliminate the open audit findings below.
- Groq and Gemini remain the established provider path. Six-provider registry #259 is held, not activated. No paid provider decision made.
- Guest and shop authentication are separate; tenant scope is required. Historical credential rotation and database grants remain unresolved unless independently verified.
- Browser lifecycle exists. #281 adds the shared shop-auth bridge to Estimate Center; #285 aligns backend root navigation with the lifecycle page. #301 preserves unknown and zero mileage on new jobs; #302 displays revision-scoped changes. Later #328 adds shop-scoped Resume Job from server state, with cross-shop and stale-response tests; no customer data stored in the browser for resumption. These are scoped changes, not proof of deployed browser behavior or live database readback. Do not claim legacy index.html has a functioning Verify control.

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

### Delivery since #277

The following entries are verified merged commits from main's first-parent history and PR records. A merged implementation does not by itself establish complete audit closure or independent review.

| PR | Main commit | Scoped result / remaining limitation |
|---|---|---|
| [#279](https://github.com/Punter613/skskprotech/pull/279) | `0bcf043` | D-01 stale derived job updates rejected against original revision; simulated durable adapter evidence |
| [#280](https://github.com/Punter613/skskprotech/pull/280) | `830c78e` | Torque unit grammar and evidence allowlist; scoped to verified estimates, not all diagnostic advice |
| [#281](https://github.com/Punter613/skskprotech/pull/281) | `3f70822` | Estimate Center shared shop authentication bridge; browser deployment not independently attested |
| [#282](https://github.com/Punter613/skskprotech/pull/282) | `5e2c247` | Integer-cent and basis-point quote rounding; verified-repair tax and invoice numbering remain separate |
| [#283](https://github.com/Punter613/skskprotech/pull/283) | `9a6f1df` | D-03 scoped keyset pagination; adapter evidence is not independent live PostgREST verification |
| [#284](https://github.com/Punter613/skskprotech/pull/284) | `0ca6a05` | D-02 outcome revision advance; live PostgreSQL migration verification was explicitly outstanding |
| [#285](https://github.com/Punter613/skskprotech/pull/285) | `a0e24cd` | Backend root serves lifecycle; source-level route regression, browser E2E outstanding |
| [#286](https://github.com/Punter613/skskprotech/pull/286) | `52b300a` | Remove fabricated diagnostic candidates based on DTC count |
| [#287](https://github.com/Punter613/skskprotech/pull/287) | `9aab0e2` | Authoritative pipeline vehicle profile |
| [#288](https://github.com/Punter613/skskprotech/pull/288) | `3e5ee86` | Explicit unevaluated symptom-conflict state; no new classifier |
| [#289](https://github.com/Punter613/skskprotech/pull/289) | `66cef43` | Unknown confidence stays null/UNKNOWN; genuine zero preserved |
| [#290](https://github.com/Punter613/skskprotech/pull/290) | `5493312` | Strict tri-state symptom-conflict reconstruction; unit evidence, not live persistence |
| [#291](https://github.com/Punter613/skskprotech/pull/291) | `df8adaa` | Deterministic safety provenance separated from AI/response assertions |
| [#292](https://github.com/Punter613/skskprotech/pull/292) | `86f5547` | Unverified pattern hypotheses separated from confirmed patterns |
| [#293](https://github.com/Punter613/skskprotech/pull/293) | `878acc8` | Preserve server vehicle profile through lifecycle reconstruction |
| [#294](https://github.com/Punter613/skskprotech/pull/294) | `f75740e` | Critical checked TAG evidence contributes to deterministic safety provenance |
| [#295](https://github.com/Punter613/skskprotech/pull/295) | `098fa1f` | Preserve completed TAG and local safety evidence through deadline/provider fallback |
| [#296](https://github.com/Punter613/skskprotech/pull/296) | `8e08968` | Preserve completed profile/pattern/conflict evidence before TAG await; expired VIN guard |
| [#297](https://github.com/Punter613/skskprotech/pull/297) | `c9d131e` | Both VIN deadline windows regression-tested; test-only |
| [#299](https://github.com/Punter613/skskprotech/pull/299) | `65b920d` | DEP-001 lockfile-only patch bumps; historical audit reduction is not a current clean bill of health |
| [#298](https://github.com/Punter613/skskprotech/pull/298) | `def7e0c` | INF-001 immutable action references and exact tool versions; static guard is not a full shell analyzer |
| [#301](https://github.com/Punter613/skskprotech/pull/301) | `43fc46e` | Unknown/zero mileage preserved for new jobs; historical ambiguity not backfilled |
| [#302](https://github.com/Punter613/skskprotech/pull/302) | `f2abaff` | Display-only revision-scoped observations and hypothesis changes; production and phone UI not verified |
| [#300](https://github.com/Punter613/skskprotech/pull/300) | `ff77038` | INF-004 closed: explicit workflow permissions, mutable invocation guards, isolated runtime hygiene; external Render deployment attestation remains open |

### Delivery since #300 (December 19 reconciled)

The following commit IDs were checked against main's first-parent history. Status is limited to merged scope; the consolidated remediation register records detailed review evidence and remaining verification. The authoritative working queue is `SKSK-Consolidated-Remediation-Register-62a1bec.md` (owner-maintained register, outside this repository); the historical audit reports linked there remain intact.

| PR | Main commit | Scoped result / remaining limitation |
|---|---|---|
| #278 | `2967c3c` | Historical state and Ironclad V2 reconciliation |
| #303 | `385f836` | Outcome RPC tenant, revision and execution boundary; real PostgreSQL grants/transactions still unverified |
| #304 | `a6788be` | Canonical test inventory enforcement; native/live harness scope remains distinct |
| #305–307 | `25f2209`, `e2a3e6c`, `1808ae7` | Deterministic authority, closed safety-only response, bounded TAG/model-risk holds; remaining local pipeline/guest TAG and downstream lock checks |
| #308–311 | `ac1f13f`, `ce9deb8`, `066aa3b`, `c88a16c` | Reported-hazard recall, stuck throttle, severe transmission/wheel hazards, natural-language recall; original 106-row matrix unavailable |
| #312–315 | `21298b0`, `1e30d11`, `cdd0fed`, `7bca827` | Syntax-checker hardening and permanent regressions; syntax is not semantic static lint |
| #316–318 | `de6090c`, `e8aa37b`, `e6c8e79` | Work-order request-key scope, invoice integrity and lifecycle-derived invoice number; overlap/replay and legacy cases remain |
| #319 | `b3819ea` | Scoped sensitive telemetry scrub; other logging paths still require review |
| #321, #320 | `72ab54f`, `2a4fcef` | HK-01 diagnostic authority/persistence and minimal public liveness vs authenticated details; production monitor provisioning separate |
| #322, #323 | `815d00b`, `1347b6b` | Full guest safety observations and expanded HK-02 recall; reconstructed 42 affirmative, 52 negative, 10 mixed tests are not original audit replay |
| #324 | `3475d58` | WF-001 revision-checked single Verify commit and replay; adapter-double evidence, live DB proof open |
| #325 | `a3fbeae` | WF-002 stable-ID replay and conflict refusal; no-ID and legacy reconciliation limits |
| #326 | `83b447c` | WF-003 decision batch validation/history; scoped EVID-002 selected matching confirmation-grade evidence; live DB/actor proof open |
| #327 | `f05ff8b` | HK-05 shop reported-critical safety-only result before provider; deterministic measurement/TAG holds without reported critical symptom deliberately still dispatch |
| #328 | `8456179` | Server-authoritative Resume Job; live browser proof open |
| #329 | `939d9b8` | Snake-case model labels normalized for applicability matching only |
| #330 | `851eaad` | OpenAPI parity; retired generic invoice operation removed and scoped Final Invoice documented |
| #331–332 | `4783ab8`, `0371c47` | Node >=22 engine floor, Node 22 CI and frozen installs; hosted runtime unchanged |
| #335–336 | `f44668b`, `66c1b0a` | Fail-closed live-provider impact classifier and required-canary wiring, all 11 contexts preserved |
| #333 | `a29a7fc` | Unreachable semver lockfile-only patch; remaining Zod/dev-chain advisories open |
| #337 | `0a0ed28` | Classifier false test-directory self-reference fixed; required live checks passed unchanged head |
| #334 | `62a1bec` | Every workflow Node pin contract; corrected classifier's unaffected-test path proven in actual CI |

## Verification and CI

Latest merged candidate #334: `3a51e4729c8b5ea4f293e3015d76d83bea0ea0c1`, base `0a0ed28`, squash merge `62a1bec35cae5fe90faa22e5246e629aa0ff6d2b`, 2026-12-19 07:11:51 UTC. Muse reported 11/11 required checks green and NOT_APPLICABLE in real CI; Hammer independently checked head and required gates, and Brian authorized merge. The pre-rebase regression was 1035/1035 (Muse), not a fresh full-suite count at the replacement head; the test blob was unchanged, and the targeted Node contract was 7/7. #337's exact-head full regression was 1056/1056, syntax 290/290. Counts are test executions, not necessarily unique cases.

CI now keeps all 11 contexts and deterministic/exact-head checks; live provider invocations only skip when the fail-closed classifier proves NOT_APPLICABLE. Unknown classification, runtime/CI changes and reachable dependencies still require live checks. #333 and #334 established unaffected-path behavior in actual CI. PR #338 is open/held, not part of main: an independent scheduled provider-health monitor is proposed; live-canary failures (including provider-capacity responses) still block its merge. No scheduled monitor or notification delivery attested. No historical waiver expanded.

Recorded production gap: the consolidated register records Render p613-backend as last live at `303f491` (#258), manual November 29, auto-deploy off. This is historical read-only deployment evidence, not a fresh host inspection; GitHub merges and isolated CI do not establish production activation. Hosted backend/Pages identity, production monitor credential and guest safety readback remain pending owner-authorized deployment.

Historical verified merge #300 (2026-12-17 21:35:48 UTC): reviewed candidate `44ea9e5c10de498e925e1eff8eba8b5b4698ac00`, base `f2abaff677b41ea790299c2e152b3276ab24bc65`, squash merge `ff7703875e12cef5b8ff3f11690799dbb765b27e`. Hammer and Muse independently verified 856/856 regression executions and 273 JS syntax files; Muse independently verified five policy tests including negative control. Hammer separately ran 105 CI-policy executions (overlap possible). All 11 mandatory gates plus runtime hygiene passed on unchanged candidate, attempt 2; merge tree equals reviewed candidate tree. Owner authorized; Muse independently confirmed merge without check bypass. No separate production activation performed. The initial CI failures correlated with an upstream Supabase 526 incident; successful reruns prove recovery for these workloads, not platform-wide incident resolution. Dependency audit counts vary by run; builder's latest #300 report observed five moderate and one high advisory, not independently classified by Muse. No new audit-clean claim.

Historical main #276: 828/828 reported test executions, 271 syntax files; independent Muse matched. Merged #277: 829/829 reported executions, not unique test count. The audit reported 79.8% line and 70.8% branch coverage at the earlier baseline; single-process aggregate run had 38 failures attributed to shared global state. These are historical measurements, not refreshed coverage.

Mandatory gates: Integration Pipeline, Provider Runtime, Exact-Head Runtime, Component Applicability, Knowledge Builder, Work Order Authorization, Source Resilience, Atomic Evidence Reassessment, Customer Estimate, Final Invoice, DTC Provenance. The additional runtime-hygiene check was made green on the same candidate. **Audit confirmed the CI runtime action overrides PREVIEW_URL to localhost. Green gates are not actual Render deployment attestation.** Keep external Render identity/commit verification open; do not claim deployed exact-head verification.

Isolated benchmark #274: legacy and current AI diagnosis each 0/50 with no providers, expected failure; not a live AI comparison. #275: 30/30 offline assistance and 30/30 safety triage, mean 2.82 ms and 1.32 ms respectively on isolated loopback, no AI/database. Not production latency or full offline diagnosis.

## Verified audit and remediation queue

Earlier audit summary (44 confirmed, 3 refuted, 1 unclear), reconciled with subsequent merged PRs. This is not a replacement for the complete independent findings or the later A-to-Z audit. Status is scoped to the cited implementation and evidence; independently verify open findings against current main before changing their priority or claiming closure.

| Priority | Finding | Status |
|---|---|---|
| 1 | Reassessment overrides safety | Closed by #276 for candidate overwrite |
| 2 | Critical triage wordings/categories | Expanded by #277, #308–311, #322–323 and #327; original audit matrix, wider downstream checks and deployment proof remain |
| 3 | D-01 concurrent patchJob lost updates | Implementation merged #279; simulated durable-adapter evidence, independent live concurrency verification not established here |
| 4 | Torque guard bypass: 44 ft-lbs, 89 in-lbs, 22 foot-pounds | Scoped verified-estimate fix #280; broader advice-path validation remains separate |
| 5 | Estimate Center missing auth script, 401 | Implementation merged #281; live browser verification outstanding |
| 6 | C-01 monetary rounding and verified-repair tax | Quote rounding merged #282; verified-repair tax selection and invoice numbering open |
| 7 | D-03 return-visit cross-shop query and cap | Implementation merged #283; independent live PostgREST verification outstanding |
| 8 | D-02 outcome RPC revision integrity | Implementation merged #284; independently executed live migration/transaction verification not established here |
| 9 | D-04 PUBLIC RPC execution grants | #303 scoped implementation; actual ACL and upgrade verification outstanding |
| 10 | SEC-03 historical credential exposure | Rotation verification required independently; never reproduce credential |
| 11 | CI-02 unpinned tooling/workflow permissions | INF-001 #298 and INF-004 #300 closed for pinned action/tool and explicit permission scope; broader shell/CI policy remains reviewable |
| 12 | Actual Render deployment attestation | Open |
| 13 | CI concurrency and redundant label reruns | Open |

Prioritize unresolved safety enforcement and recall findings before discretionary features; reconcile the later A-to-Z audit against the latest main rather than treating this historical queue as exhaustive. Dedicated live lifecycle persistence readbacks for the #291–#296 evidence changes remain unproven by the recorded tests. #259 remains held pending provider qualification, current-base reconciliation and owner approval.

Additional backlog: LEMON raw reference title/URL prompt-side sanitization; unverified-diagnosis AI rate limiting; bulk AI limits; provider deadlines; feedback cache bounds; CSP; error redaction; confidence calibration; VIN interpretation; stale/unreachable code and suspect reference data; customer deletion and retention; fractional mileage; historical ambiguous mileage records (new input fixed by #301), dropped typed DTC, duplicate jobs, PII retention, mobile fleet and preview target; API response/error contract residuals after #330 parity; shared test state; dependency audit recheck; downstream safety visibility; deployed browser verification of root lifecycle navigation (#285). Treat as audit follow-ups, not completed fixes.

Corrections: index.html has no Verify step (missing skskVerifyFault element); root lifecycle navigation remains useful. tests/batch makes no AI call; sibling unverified-diagnosis is the relevant rate-limit target. Two NHTSA tests stub fetch. Dependency vulnerability counts unclear because audit endpoint was blocked. Do not repeat as verified.

## Operation Ironclad V2 — active remediation

Owner-approved direction, December 1, 2026 (approval date reported in Muse's December 17 review of #278). Source: Muse's independent `sksk-a-to-z-remediation-register-2026-12-01.md` and master review, audited main `c9d131e2eb77a2d388bc4a07c2f5941cd89376a8`. The later audit confirmed 55 findings at finding level, split into 61 tracked items (3 P0, 17 P1, 29 P2, 12 P3); these are historical audited counts, not a refreshed count of defects on current main. No external tester handoff while launch-blocking safety items remain uncontained.

| Sequence | Item | Current disposition |
|---|---|---|
| Immediate | FROZEN-SEC-03 (historical leaked credential rotation) | Open pending independent rotation/revocation verification; never reproduce the credential. Distinct from Ironclad SEC-003 exception redaction. |
| Phase 00 | INF-001 / INF-004 | Closed for #298 / #300 scope. |
| Phase 00 | DB-013 / FROZEN-D-04 | Scoped #284/#303 implementation merged. Actual ACL/tenant/revision and clean/upgrade proof remains open. Production inspection read-only; no migration authorization. |
| Phase 00 | ARCH-010 inventory slice | #304 merged inventory enforcement; native/live harness verification separate. |
| Phase 01 | SAF-003 (P1, design prerequisite) | Partial: #305/#307 authority landed, #327 shop reported-critical path short-circuits; local pipeline hard-coded false, guest TAG and urgency precautionary policy remain for review (register S2). |
| Phase 01 | SAF-001A (P0) | Scoped code merged #306, #321/#322; downstream SAF-001C and UI-006 exit still open. |
| Phase 01 | SAF-001B / SAF-001C (P1) | #307 scoped authority promotion, #276 reassessment; downstream reassertion and residual policy review remain open. |
| Phase 01 | SAF-002.1 (P0) | Partial: #308/#323 scoped recall improvements; historical 44/76 expected locks (58% of the 106-row audit matrix). Original matrix not replayed; no refreshed universal recall claim. |
| Phase 01 | SAF-002.2 throttle (P0); transmission/wheel (P1) | Scoped #309 throttle, #310 transmission/wheel, #323 additional classes merged; original audit cases and wider coverage require verification. |
| Phase 01 | SAF-002.3 / SAF-002.4 (P2) | Partial: #311/#323 natural-language and scoped normalization; broader historical/negation controls remain for exact audit-case review. |
| Phase 01 exit | UI-006 safety slice | Open: verify persistent lock across all relevant UI surfaces. |
| Phase 08 | External Render deployment attestation | Open, separate from green ephemeral CI runtime checks; exact deployed commit/service identity needs independent evidence. |

Muse's proposed order: remaining Phase 00 protections, SAF-003 authority design, SAF-001A enforcement, SAF-001B promotion, SAF-002 recall/classes/normalization, then SAF-001C and UI-006 safety exit. Later phases cover financial contracts, tenant ownership and database integrity, privacy, security, evidence/AI, UI, infrastructure and offline behavior, followed by an independent final audit. Keep the original 61-item register as the detailed source; this index does not silently retire unlisted findings. #259 remains held; no six-provider activation or spending authorization.

## Release and handoff rules

Keep exact candidate SHA, test evidence, independent review, owner authorization and merge readback distinct. Never weaken assertions to pass CI. No secrets, raw customer records or provider keys in repository documentation. Keep historical evidence unchanged. No production activation or paid provider changes without owner approval. Update this index when a pending item changes status; use the consolidated register for detailed active sequence and launch obligations. No external pilot while the safety, tenant, persistence, privacy and deployment launch gates are uncontained.
