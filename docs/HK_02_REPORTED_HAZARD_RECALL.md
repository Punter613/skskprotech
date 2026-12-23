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


## Front-door recall and owner rulings (#372, #373, Dec 22 2026)

#372 added plain-spoken holds that the e099226 probe found unmatched: brake
failure, brakes gave out, lost brakes, brakes don't work, no brake pressure,
can't stop, brake fluid or line leaks, fuel odor (a new `fuelOdor` class with
its own warning), steering failure, flames and sparks under the vehicle. A brake
failure warning light, and a fuel smell after filling up, are not matched.

#373 applies Brian's ruling (Dec 22 2026) on four borderline reports:

| Report | Disposition |
|---|---|
| Spongy, soft or mushy brake pedal | DO NOT DRIVE (`sinkingBrake`) |
| A single loose or missing lug nut | DO NOT DRIVE (`wheelLoss`) |
| Grinding brakes / metal on metal | Advisory `brakeGrinding`: safety assessment required |
| Airbag / SRS warning light | Advisory `restraintWarning`: restraint-system warning |

Advisories are a separate, non-hold tier (`detectSafetyAdvisories`). They never
set DO NOT DRIVE, and they are returned only when no hold applies, since a hold
already carries the stronger instruction. Safety triage returns them as
`advisories`. A shop diagnosis adds `safetyAdvisories`, leads its notes with the
message and floors urgency at `soon`. An empty list does not mean the vehicle is
safe. Offline assistance and the browser pages show the notes but don't render
advisories separately yet.


## Variant matrix (#374, Dec 22 2026)

`tests/reported.safety.variants.test.js` adds 107 single-class rows across 13
existing classes (plurals and counts, wheel studs, word order, colloquial forms),
including Muse's probe rows "two lug nuts missing" and "wheel stud broken". It
adds 50 negative, repaired and near-miss controls, and confirms that advisories
never override a mandatory hold. The new rules live in a marked #374 block in
`reported.safety.recall.js` and use the same exclusion framework.

These are deliberately **not** matched as ambiguous (owner review welcome):
"wheel wobbling" without a severity word, a bare "brakes stopped", "pedal to the
floor" (also an accelerator idiom), "brakes fade", a bare "fire", "burning smell
and smoke" with no location, and "pedal stuck to floor" (brake or gas unclear).
"Steering wheel came off" holds as `wheelLoss`. Repaired history still requires
"last year / years ago / previous vehicle", so "last summer and was repaired"
holds conservatively.


## Ambiguous-phrase ruling (#375, Dec 22 2026)

Brian's ruling (Hammer and Muse concurring on the holds) settles the #374
unmatched list:

| Report | Disposition |
|---|---|
| Brake fade ("brakes fade/fading", "brake fade") | DO NOT DRIVE (`sinkingBrake`) |
| "Brake pedal to the floor" | DO NOT DRIVE (`sinkingBrake`) |
| Burning smell together with smoke | DO NOT DRIVE (`fire`) |
| Wheel or tire wobble without a severity word | Advisory `wheelWobble` (a severe wobble already holds as `wheelLoss`) |
| A bare "fire" | Clarification prompt `clarifyFire` |
| A bare "brakes stopped" | Clarification prompt `clarifyBrakesStopped` |
| A bare "pedal to the floor" | Clarification prompt `clarifyPedalFloor` (a gas, accelerator or clutch pedal is excluded) |

Clarification prompts ride the advisory tier: they ask the reporter to tell us
more, give the stop-and-tow condition in plain words, never set DO NOT DRIVE,
are suppressed under a hold, and state that they are not a driving hold and do
not mean the vehicle is safe.

#376 (Muse's #375 probe): a severity word before the noun ("severe/bad/violent
wheel wobble", "bad front wheel shake") or a severe shake ("wheel shaking
badly") holds as `wheelLoss`. A plain "wheel shaking" or "shakes at 60" joins
the `wheelWobble` advisory. Per Brian's ruling (Dec 22 2026), a shaking, vibrating or shimmying
steering wheel, including a "death wobble", is a `steeringShake` advisory,
never a hold. The existing "no steering" hold no longer fires on denied
complaints such as "no steering wheel shake" or "no steering issues". A bare
"no steering" still holds.

## SAF-002 residual ruling (PR-A, Dec 23 2026)

A probe at fac5518 found six reports with no hold and no advisory. Brian ruled
all six DO NOT DRIVE (Dec 23 2026), the hood latch and battery cables included:

- "CO alarm in truck" (exhaustCabin)
- "tire cords showing" / "steel belts showing" (tireStructure)
- "parking brake does not hold" (new class parkingBrakeHold, own warning)
- "wires melting under dash" (fire, matching the existing "wiring is melting")
- "hood latch broken, hood pops up" (hoodObstruction)
- "battery cables sparking" (electricalArcing; singular was already covered)

Rows and negation, history and near-miss controls (serpentine or timing belt
"showing", a parking brake that will not release, popping the hood to check
oil, corroded or loose battery cables) are pinned in
tests/reported.safety.residual.test.js. Known overlap, unchanged: "parking
brake failed to hold" also matches the older sinkingBrake "brake failed" rule.
