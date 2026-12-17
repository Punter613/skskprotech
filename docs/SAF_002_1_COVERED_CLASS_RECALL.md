# SAF-002.1 — covered-class symptom recall

Baseline: main 1808ae770b08942a339bd8bba76c7e6d3b719970 (#307).
Audit: Muse's December 1, 2026 master review and remediation register.

## Evidence boundary

The master review reports 44/76 expected-lock cases detected in the
historical 106-row matrix (58% recall), with 32 misses, six false positives
and 22/22 controls. It identifies the original C-saf002.md fixture and
additional mechanics probes, but their row-level data was not accessible
in the available project/library files or HP workspace. Consequently
this change does not reproduce the original 106 rows, claim a new result
on that matrix, or certify complete SAF-002.1 closure.

The new scoped regression in tests/reported.safety.matrix.test.js contains
75 single-observation cases (40 expected locks across seven existing
classes, 35 expected non-triggers), plus ten mixed-observation cases.
Rows explicitly distinguish audit quotations, audit-described shapes,
existing regression-floor examples, and newly written synthetic probes.
A non-trigger means no detected hazard in the current class set, NOT
that the vehicle is safe to drive. In particular, accelerator and clutch
pedal controls prevent new brake-class misclassification; they do not
assess those systems. Uncovered throttle, transmission and wheel hazards
remain separate SAF-002.2 work.

## Measured scoped results

The exact same final fixture was run against the unchanged baseline
reported.safety.js in a disposable directory, then against the candidate.

| Existing class | Baseline correct | Candidate correct |
| --- | ---: | ---: |
| Flashing MIL | 2/5 | 5/5 |
| Brake failure/sinking pedal | 3/7 | 7/7 |
| Fire/under-hood smoke | 2/5 | 5/5 |
| Fuel leak | 1/4 | 4/4 |
| Overheating | 2/7 | 7/7 |
| Oil pressure | 2/6 | 6/6 |
| Steering loss | 2/6 | 6/6 |
| Total expected locks | 14/40 | 40/40 |
| Expected non-triggers | 35/35 | 35/35 |

The baseline fixture exits nonzero; the candidate passes both matrix
tests, including all ten mixed-observation probes. Scoped exact-class
recall improves from 35% to 100% on these selected cases. This is a
targeted remediation fixture, not held-out evaluation or a population
recall estimate. The old reported-safety assertions remain unchanged.
Real Express safety-triage and offline HTTP tests include ten documented
audit phrasings. The canonical test inventory runs the new fixture once.

## Matcher and safety decisions

Expand existing class vocabulary, not the hazard taxonomy: flickering
and strobing MIL (adjacent lamp subject), explicit brake pedal drop and
loss of braking effectiveness, under-hood smoke, fuel spraying/gushing
and contextual gas-from-tank wording, engine overheating and temp gauge,
oil light on/pressure dropped, locked steering wheel and sudden heavy
steering. Retain established hazard matching independently from the
additional vocabulary, with scoped denials for the added shapes.
No broadened requirement can veto an established legacy hazard match.
No automatic clearance. Existing reported-only safety lock and closed
response policy remain in force; model output is not required to establish
these reported hazards. Warning wording covers brake failure and possible
under-hood smoke without asserting a confirmed cause. No TAG threshold
change or newly authorized driving/repair action.

Conservative classification of oil-light-on, overheating and under-hood
smoke is intentional and requires independent mechanic/owner review.
The legacy clause/history/negation logic still has known gaps; this slice
does not solve all compound or historical reports, typo normalization,
missing hazard classes, or downstream lock persistence. No claim that
the added rules cover every phrasing.

## Review requirements

Canonical regression and all 11 mandatory exact-head gates, independent
Muse review and explicit owner approval before merge. Obtain the original
106-row matrix and mechanics probes from Muse and independently run them
against the candidate before declaring the complete original audit finding
closed. Keep SAF-002.2/.3/.4, SAF-001C and UI-006 open. No production
activation or external tester handoff.
