# Agent Instructions for SKSK ProTech

## Database Access
- Use `src/db.js` as the primary interface for Supabase.
- If you need the raw Supabase client, import it from `src/db.js` using the correct relative path and destructure `{ supabase }`.
- Do not create new Supabase client instances in other files.

## Testing
- Use `tests/testForemanPipeline.js` for AI structure validation. This test requires `GROQ_API_KEY` and is intentionally excluded from credential-free CI.

## Merge Gate — Runtime Verification Required
- Nothing merges to `main` based on diff review alone.
- Before merge, boot the exact PR/branch code in a real runtime environment.
- Exercise every route, worker, lifecycle hook, or background service materially affected by the change.
- For estimate/diagnostic changes, hit the real HTTP routes rather than only importing modules or checking syntax.
- For background services such as Supabase keep-awake or workers, confirm startup behavior and at least one real execution path when practical.
- Record the commands/routes exercised and the observed result in the PR description or a PR comment before merge.
- A clean boot plus green syntax/static checks is necessary but not sufficient; runtime behavior is the merge criterion.
- If the runtime environment or required credentials are unavailable, do not merge. Document what is blocked instead.
- Render currently uses `api/` as the backend service Root Directory. Any PR that changes backend/runtime files outside `api/` must also contain an `api/`-visible change so Render retains deployment visibility and production autodeploy. Run `npm run render:preview -- "reason"` and commit `api/.render-preview-trigger` when needed.
- Eligible same-repository PRs targeting main use the exact-head ephemeral GitHub Actions backend in .github/actions/ci-runtime/action.yml against the dedicated test Supabase project. Preserve exact-head identity, fresh scoped credentials, secret masking, database guards and every runtime assertion. Explicit historical isolated targets retain their existing checks. A missing or failed required runtime is a failed gate, not a waiver. Render deployment visibility remains mandatory; verify main deployment after merge.
- Historical narrow exception for PR #238: the runtime-only Render checks were explicitly **WAIVED, NOT VERIFIED** when labeled `no-preview` at head `e04a7f826a6eb5e83d846d0766380a668160959e`. This remains frozen and cannot apply to another head or PR.
- Separate narrow exception for PR #237: preview-dependent HTTP checks may be **WAIVED, NOT VERIFIED** only when PR #237 is labeled `no-preview` and its head is exactly `1b51331dfaa5f48626455ee81e9f930e63fa55aa`. The guard module was byte-identical to the previously reviewed head and verified live on an isolated Render service, approving the non-production URL and refusing the production URL with fabricated credentials and exit 1; see the recorded evidence in PR #237. This proves **startup guard behavior only**, not full application runtime, database tenancy, or write-capable canaries. Every deterministic test, lint, build, contract, and Render root-directory safety check remains mandatory. No 404, timeout, missing preview, or failed deploy grants a waiver. Its warning and step summary must say **STARTUP GUARD VERIFIED — FULL APPLICATION RUNTIME NOT VERIFIED**. Any other PR or changed head restores the normal gate. Details and retirement procedure: `.github/NO_PREVIEW_WAIVER.md`.

## Verification Evidence Boundary
- Meaningful evidence is not automatically confirmation evidence.
- Persisted test evidence has one explicit semantic role: `NEUTRAL`, `SUPPORTS`, `REFUTES`, or `CONFIRMS`.
- `NEUTRAL`, `SUPPORTS`, and `REFUTES` may change diagnostic ranking but must never unlock VERIFY or Estimate.
- A positive VERIFY requires at least one persisted `CONFIRMS` test, a non-empty `confirmedFault` on that test, an explicitly typed `confirmedCause`, and a mechanic conclusion explaining the physical basis.
- Every selected `CONFIRMS` test must bind to the same normalized fault as `confirmedCause`; do not infer or translate a different component into a match.
- AI hypotheses, model confidence, candidate weights, TSBs, known patterns, customer wording, and unverified diagnoses never become repair authorization by themselves.
- New evidence invalidates the prior unverified-diagnosis presentation until reassessment; preserve diagnosis revision lineage in verified truth.

## TAG Safety Invariants
- Missing does not mean safe. Missing does not mean unsafe. Missing means unknown.
- The Brain owns interpretation and uncertainty. TAG owns deterministic policy evaluation.
- Brain-owned normalization may emit a canonical scalar only after its evidence/confidence threshold is satisfied; otherwise it must omit the field.
- No low-confidence derived scalar may trigger a mandatory TAG action.
- The Brain → TAG contract is scalar-or-absent. TAG must not parse raw technician language, fabricate missing measurements, or infer a substitute value for absent data.
- Absence of a measurement must not itself create a measurement-based mandatory override. If missing data should require inspection or human review, implement that as a separate explicit rule.

## Manual Scraping
- The Rust scraper is located in `tools/lemon_scraper`.
- Integration logic is in `src/services/lemon.js`.

## Knowledge Injection
- Do not seed repair protocols, torque values, likelihoods or heuristics into source files. The old hand-written knowledge files (`repair.intelligence.library.js`, `procedure.data.js`) and `procedure_lookup.js` were removed in PR-F (2026-12-24) because nothing on the live path used them. Do not recreate them.
- Vehicle knowledge enters only as evidence, under `KNOWLEDGE_CONSTITUTION.md`: the NHTSA TSB corpus, confirmed repair outcomes recorded through the job lifecycle, and the common-vehicle knowledge builder (`src/services/common.vehicle.knowledge.builder.js`; see `docs/common-vehicle-knowledge-builder.md`).
- Owner-verified repair cases come from Brian's own work, in his words. Never promote unverified data to verified.
