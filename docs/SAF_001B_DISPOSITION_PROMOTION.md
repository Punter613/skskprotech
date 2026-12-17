# SAF-001B — safety disposition promotion

Baseline: e2a3e6c6b0dc3eb97a9cdbe5f46b9b1d1faadb24 (#306), December 17, 2026.
Audit: SAF-001B (P1), the TAG-critical and model safetyRisk branches.

## Reproduction

Two route regressions fail on the untouched base: a model safetyRisk=true
with an explicit OK_TO_DRIVE value and unsafe instructions escaped the
closed response; a true risk flag with no candidate was retried and lost
the driving restriction. Both original negative controls pass unchanged
with the new boundary.

## Proposed disposition policy

| Evidence / signal | Driving disposition | Authority |
| --- | --- | --- |
| Existing reported critical hazard | DO_NOT_DRIVE | Deterministic reported hold |
| Checked critical TAG or strict local safety finding | DO_NOT_DRIVE | Deterministic provisional hold |
| Parsed model safetyRisk=true, without deterministic hold | DO_NOT_DRIVE | Unverified model signal; precautionary hold |
| HIGH-only TAG, in-spec or no measurements, no positive safety signal | NOT_ASSESSED | No established hold; not clearance |
| Explicit malformed model safetyRisk (non-boolean) | No generated result; existing sanitized failure path | Invalid output |

An established deterministic hold outranks any model answer. An AI-only
risk signal is sufficient for the server to withhold untrusted instructions
and request professional assessment, NOT proof that a hazard or fault is
confirmed. This is a new conservative policy for owner/mechanic sign-off.
No false claim of deterministic evidence: the stored model-only packet
has PRECAUTIONARY triage and MODEL_SIGNAL_PRECAUTIONARY_HOLD authority;
the deterministic evidence flag remains false. The fixed warning describes
the uncertainty. The route handles a positive flag before candidate
validation, including on a second attempt after a candidate-only failure.
No further retry may erase a positive flag. Missing legacy safetyRisk
fields remain accepted by the existing candidate contract; no model-only
hold is inferred from absence. Provider outage or unparseable content
cannot establish a flag we have not received. This does not guarantee
that a model-only hazard is discovered.

The closed response established in #306 applies to the new precautionary
hold. Provider prose, generated cause, rankings and arbitrary trace
content are not returned. Existing structured TAG evidence and verified
DTC provenance are preserved. Unchecked TAG findings and raw TAG errors
are excluded from the closed packet. Request-body flags cannot establish
authority. Provider-supplied authority, triage, warning and driving
disposition fields do not control the unlocked response; its server
disposition is NOT_ASSESSED. This is not a general sanitizer for arbitrary
unlocked model prose.

## Explicit critical TAG inventory

The following 13 existing critical metrics retain the previously approved
conservative DO_NOT_DRIVE policy. These are existing rule identifiers, not
new thresholds or universal OEM service specifications.

| Component | Critical metrics |
| --- | --- |
| Brakes | padThickness, rotorRunout |
| Timing belt | mileage, age |
| Tires | treadDepth |
| Engine oil | level |
| Coolant | level |
| Transmission | slipDetected |
| Steering | play, leak |
| Electrical | alternatorOutput |
| Exhaust | leakBeforeCatalytic, carbonMonoxide |

All 13 are exercised with synthetic measurements through the real route.
The rule inventory test requires explicit mapping for every critical rule
and fails if the catalog and mapping drift. An unmapped critical rule
also fails closed at runtime. No per-component downgrade, automatic
clearance, changes to measurement thresholds, or permanent classification
as an immediate physical hazard. The existing conservative owner policy
from #305 remains in effect; differentiating maintenance thresholds and
specific physical hazards requires separate validated service criteria.

## Persistence and remaining scope

The explicit safety-only result can be persisted without a candidate.
Model-only risk stays distinct from the deterministic evidence packet,
and unverified diagnosis/VERIFY reject the empty candidate, even after
a confirming test. The internal route marker prevents configuration
enrichment of the closed result. No authenticated technician clearance
workflow is implemented; no automatic release on a later diagnosis or
claim of cross-revision/downstream safety enforcement. Those boundaries
remain SAF-001C/UI-006 work. SAF-002 recall, additional classes and
normalization remain open. Existing emergency-warning behavior remains
unchanged. No live model accuracy, physical threshold validation, hosted
database or external Render attestation claim.

This PR requires independent exact-head review, all 11 mandatory gates
and explicit owner agreement to the new model-signal policy before
merge. No production activation or external tester handoff.
