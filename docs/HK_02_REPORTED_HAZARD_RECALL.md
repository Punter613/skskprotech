# HK-02 — deterministic reported hazard recall

Scope: additive recall, not a diagnostic classifier, safety certification,
repair authorization, or a change to model authority. The shared
reported-safety detector expands explicitly reported severe symptoms in
guest and shop triage, offline assistance, diagnosis, and reassessment.
A match produces the existing deterministic DO_NOT_DRIVE packet. New
classes have fixed server-authored messages. An unmatched report is not
proof that driving is safe. The shop flashing-MIL and sinking-brake
provider path is separately tracked as HK-05.

## Reproducible evidence

The originating Hark review documented ten named misses. All ten were
unmatched by main 815d00b; the permanent HK-02 matrix asserts the exact
expected class for each. It also includes 32 newly authored affirmative
probes, 52 negative controls, and 10 mixed/recurrence probes. This is a
reconstructed scoped fixture, not the original Hark 54-phrase probe or
Muse's original 106-row audit matrix, neither of which was available.
Do not infer population recall or claim that either original audit
matrix has been retested.

- Covered examples: fire, loss of braking, leaking gasoline, severe
  overheating, oil-pressure lamp flicker, uncontrolled throttle,
  loose wheel fasteners and transmission disengagement.
- New classes: cabin exhaust/possible CO, structural tire failure,
  steering/suspension separation, movement in Park, unexpected hood
  opening, and explicit electrical arcing.
- Paired controls include ordinary mechanical complaints, routine
  checks, direct denials, ruled-out reports and repaired historical
  examples. The rule confines exclusions to local matched context;
  it does not solve general negation, chronology, attribution, or
  arbitrary language. Existing legacy matcher semantics are unchanged.
- The HTTP suites cover the preflight and offline routes, direct
  guest raw intake and shop diagnosis (provider and pipeline stubs
  assert no call for the new mechanical hazards), and reassessment
  rejects attempts to downgrade the lock. No new provider or database
  dependency, no gate weakening, and no changes to guest intake limits.

The fixed messages use conservative stop/avoid further driving and
professional assistance guidance, not roadside repair. References for
the safety rationale: CDC carbon monoxide poisoning basics
(https://www.cdc.gov/carbon-monoxide/about/index.html); NHTSA TireWise
(https://www.nhtsa.gov/vehicle-safety/tires); tire-failure stopping
guidance from Michelin's owner manual archived by NHTSA
(https://static.nhtsa.gov/odi/tsbs/2020/MC-10186206-9999.pdf#page=70).
