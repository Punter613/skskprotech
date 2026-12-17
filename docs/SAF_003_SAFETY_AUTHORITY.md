# SAF-003 — establishment of deterministic safety authority

Base: a6788be2ad9c1aa1d1b588e4a9c6f3c3f29fa600 (#304), December 17, 2026.
Audit source: Muse's December 1 remediation register (SAF-003, prerequisite
to SAF-001A/B). The historical SAF-002 detector coverage is not reclassified
or retested by this PR.

## Reproduction and proposed authority contract

The current route established DO_NOT_DRIVE only for reported critical
symptoms. Checked CRITICAL TAG and local pipeline findings set risk/urgency
and persisted evidence but did not establish a driving disposition; a
provider error returned a generic 503/500 and discarded the safety packet.
Five added route regressions fail on the untouched base. The local pipeline
currently returns false for localSafetyTriggered: the true branch is tested
with a controlled stub, not claimed as live local hazard detection.

Authority order for this tranche:

1. Existing reported critical hazards retain their existing specific warning
   and DO_NOT_DRIVE. Reported-only success handling is unchanged.
2. Strict server pipeline true or CHECKED TAG with a CRITICAL override
   establishes a provisional DO_NOT_DRIVE hold. It cannot be cleared by a
   provider, a pattern, or lower urgency. Combined findings retain the
   reported warning and TAG/local evidence. The hold is conservative pending
   professional assessment, NOT a definitive mapping of every critical
   maintenance rule to an immediate physical hazard.
3. HIGH-only, absent or unchecked measurements do not establish this hold;
   they are NOT a finding that driving is safe. No new thresholds, symptom
   classes or automatic clearance rules are introduced.
4. Model-only risk/drive claims are not deterministic evidence. Their wider
   promotion and output authority are still SAF-001A/B work; this PR does not
   certify the normal/reported-only model result as safe.

For an established TAG/local hold, use a fixed safety-only packet even if
the existing one-attempt AI evidence dispatch succeeds. No provider prose
or candidate is released in the hold response. Keep structured TAG data
and completed deterministic notes, no invented diagnosis, no authorization
to repair. Provider capacity, invalid candidate, other failure and safety
deadline all return the same hold. No retry after establishment. Deadline
uses the existing 40-second budget from request entry when a hold becomes
known; unfinished VIN/TAG evaluation cannot be represented as a verified
finding. No claim that the provider is cancelled or the persistence bridge
meets this wall-clock bound.

The provisional hold has an explicit status/authority, empty primary cause
and probability, diagnosisGenerated=false and repairAuthorized=false.
The lifecycle bridge can persist this evidence without accepting it as a
diagnostic candidate. The existing candidate guard rejects unverified
diagnosis/VERIFY on that empty candidate, even with a confirming test.
This does not establish a complete durable lock across reassessment,
other downstream surfaces or future revisions; SAF-001C/UI-006 remain open.

## Review and rollout boundary

Provisional hold for ALL existing CRITICAL TAG rules is intentionally
conservative (including maintenance thresholds); Brian/mechanic and Muse
must review the policy before any production activation. No threshold
validation, per-metric disposition mapping, autonomous clearance,
road-test authorization, or complete launch-safety claim. The original
reported-only merge filter still has known SAF-001A gaps; enforcement,
promotion mapping, recall and downstream re-assertion remain separate
audit work. Keep external tester handoff blocked until Phase 01 exit.
Hosted DB-013 rollout and external Render attestation remain outstanding.
