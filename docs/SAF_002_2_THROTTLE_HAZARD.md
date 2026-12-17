# SAF-002.2 — stuck throttle / unintended acceleration (P0 slice)

Baseline: ac1f13f4c55b7a45a8c8d2cf0e62b0b02371f521 (#308), December 17, 2026.
The December 1 independent audit classifies the missing throttle hazard
as P0 and the transmission/wheel classes as P1. This slice implements
only throttle loss of control; the other two classes remain separate.

## Deterministic authority and warning

A new throttleLoss hazard uses the shared reported symptom detector.
Explicit sticking/jammed accelerator, throttle stuck open or not returning,
uncommanded acceleration and continued acceleration after pedal release
establish a deterministic DO_NOT_DRIVE restriction. The reported hazard
is not a confirmed mechanical cause. No threshold, model authority,
automatic clearance or existing class behavior changes.

The warning distinguishes an active uncontrolled-acceleration emergency
from a stationary vehicle: firm steady braking, neutral if possible,
controlled stop, shut down after stopping, emergency assistance if unable
to stop safely, towing and professional inspection rather than a road test.
The general emergency sequence is grounded in:
- Pennsylvania Driver and Vehicle Services, Emergency Driving Tactics:
  https://www.pa.gov/agencies/dmv/resources/driver-safety-and-vehicle-maintenance/emergency-driving-tactics
- Toyota Canada, Sticking Accelerator Pedal — What to do in the event
  of unwanted acceleration:
  https://media.toyota.ca/en/releases/2010/sticking-accelerator-pedal---what-to-do-in-the-event-of-unwanted-acceleration.html
- State Farm, Quick Steps To Take if Your Gas Pedal Sticks:
  https://www.statefarm.com/simple-insights/auto-and-vehicles/quick-steps-to-take-if-your-gas-pedal-sticks

This is a conservative general emergency message, not vehicle-specific
instructions or confirmation that the driver can safely perform every
step in a combined hazard. Independent mechanic/owner review required.

## Guard scope

Match explicit loss of control rather than ordinary acceleration, a
throttle sensor code, high idle or poor acceleration. Scoped lexical
denials, explicit ruled-out/check-for/hypothetical wording and resolved
historical reports suppress the new match. Explicitly renewed or
independent hazards are retained. No general natural-language
understanding or complete negation/history/typo handling claimed.
Non-trigger is NOT a driving clearance. The previously documented
SAF-002.1 misses and original 106-row audit fixture remain open.

## Evidence and verification

Same final synthetic matrix run against the untouched baseline detector
and candidate: 24 expected throttle hazard reports, 32 expected
non-triggers and eight mixed observations. Baseline 0/24 positives,
32/32 controls; candidate 24/24, 32/32 and eight mixed cases. The original
three audit throttle rows were not recovered, so these are new probes,
not a claim to reproduce the original audit matrix.

Shared-detector tests, real Express triage/offline endpoints, initial
Diagnose across all four observation fields with provider/evidence
dispatch bypass, and reassessment with new recorded throttle observation.
Existing seven-class 75-row matrix and prior assertions unchanged.
Targeted 77/77. Full canonical regression and syntax checks required
along with all 11 mandatory exact-head gates.

Scope expansion and the general emergency warning require independent
review and owner approval before merge. No live vehicle test, hosted
migration, production activation or external tester handoff. SAF-002.2
transmission/wheel, SAF-002.3/.4, SAF-001C and UI-006 remain open.
