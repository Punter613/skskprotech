# SAF-001A — closed deterministic response under an established driving lock

Baseline: main 25f22093a20708ace9318718674fdb22df785b5f (#305).
Source: Muse's December 1 independent audit, SAF-001A (P0).
Two route-level negative controls reproduced on this base: paraphrased
driving advice and nested/unknown fields survived a sinking-brake lock;
a verified P0304 explanation carried driving instructions during flashing
MIL. Existing denylist filtering is structurally incapable of proving
arbitrary natural-language advice safe.

## Policy and boundary

For an already-established reported critical or TAG/local deterministic
hold, the Diagnose route returns only its server-authored safety packet.
Provider success, failure, invalid output and deadline share that path.
No model candidate, instructions, probabilities, nested fields, timing
advice, arbitrary evidence-source prose, or raw trace log are released.
The existing bounded one-attempt provider dispatch remains for compatibility;
its result is not released under the lock. No retry on established holds.
Emergency hazards retain their existing immediate-response path.

The server retains its hazard-specific warning, completed TAG and local
deterministic evidence, normalized DTC provenance, and fixed context for
verified cylinder-misfire codes. It does not instruct the user to operate
the engine, conduct a road test or carry out an unverified repair.
No new detector, thresholds, or disposition promotion/clearance rule.
The absence of a lock is not a finding that driving is safe.

For initial Diagnose, reported-only and provisional TAG/local holds have
distinct authority labels. Both are explicitly safety-only, with empty
primary cause/probability, diagnosisGenerated=false and
repairAuthorized=false. The lifecycle bridge can persist such evidence
but does not treat it as a valid candidate. It skips request-derived
configuration enrichment on the established hold, so no advice is
reintroduced in this response. Ordinary unlocked diagnosis is unchanged
apart from reserving the server's safetyAuthority marker.

The old merge helper no longer combines model output with the trusted
critical packet; the compatibility call used by reassessment still
returns its deterministic packet. This is NOT a full downstream lock
re-assertion or verification/clearance contract for other lifecycle
surfaces; SAF-001C/UI-006 remain separate. No expanded claim about the
frontend, existing persisted legacy records, actual hosted deployment,
or safety detection recall.

## Intentional contract supersession

PR #262 allowed free-form provider diagnosis and selected stationary
instructions beneath a reported-only lock. This tranche proposes
withholding all such text rather than trying to expand a denylist.
Prior positive assertions about releasing a cause, ranking, timing,
or provider-authored stationary tests are superseded by stronger
safety-only and exact deterministic-packet assertions; no safety,
dispatch, error, deadline, DTC provenance, or noncritical regression
requirement is waived. This is an explicit product behavior change
for Muse and Brian to review, not a hidden test relaxation.

## Verification

The two new audit reproductions fail against the unmodified base and
pass unchanged with the fix. Additional tests challenge the whole
response across hostile nested model values and malformed/invalid
answers, test the closed projection, and exercise memory-backed HTTP
lifecycle persistence and failed VERIFY with confirming evidence.
Full canonical tests and syntax checks required on candidate.
Separate independent review and owner authorization required.
No production activation; external tester handoff remains blocked.
