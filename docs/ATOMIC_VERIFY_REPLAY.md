# Atomic and replayable Verify

## Defect and contract

The old HTTP handler first committed VERIFIED and then built and persisted the
canonical VERIFIED_CASE in a second revision-checked write. Failure in the
second write left the lifecycle VERIFIED without the case necessary for
Estimate; another Verify was refused.

Positive verification now validates all selected persisted confirmation-grade
evidence and constructs the proposed canonical case *before* one revision-
checked service_jobs update. The verification record, original timestamp,
diagnosis revision, superseded unverified diagnosis, VERIFIED status and
canonical case commit together. A configured database failure is not converted
into a memory-only Verify success, even in development. Explicitly unconfigured
development retains the memory adapter and its revision guard.

While still VERIFIED:
- The normalized original request (confirmed cause, conclusion, notes, and set
  of evidence IDs) may be replayed without any mutation. The original response,
  including the timestamp and fingerprint, is returned; it is not regenerated.
- A different request fails. Read-only replay uses a fresh durable row if a
  database is configured, validates its original evidence and diagnosis
  lineage, checks the case fingerprint and compares the canonical truth.
- A concurrent identical CAS winner can be returned after a fresh read.
  A different/stale winner is not overwritten.
- A legacy partial VERIFIED row with a missing/null verifiedCase can recover
  only by replaying the matching original persisted verification, with valid
  diagnosis lineage, unique selected test IDs, meaningful results and exact
  CONFIRMS fault binding. The stored verification remains unchanged. A known
  selected test timestamp later than verification blocks recovery. A corrupt
  existing case is rejected rather than overwritten.
- A later lifecycle state is not reopened; negative Verify remains a TESTING
  action rather than a committed positive replay.

The retained protective HTTP boundary also uses a fresh scoped read, so a cached TESTING row cannot reject a legitimate committed replay. It does not grant Estimate authority.
Estimate remains fail-closed when the canonical case is missing or invalid.
Selected duplicate test IDs are rejected as ambiguous; making test saves
themselves idempotent is a separate remediation.

## Permanent evidence

The registered job revision guard suite uses a stateful PostgREST adapter
double that enforces actual revision predicates. It mounts the real Verify
handler, counts attempted updates, and proves the retired second-write failure
cannot occur, a failed only write stays TESTING, a case build failure makes
zero writes, retry convergence, conflict/no mutation, legacy recovery and
rejection, authoritative read failure/stale cache refusal, and a committed
write whose response was lost. It also verifies concurrent identical replay
and rejection across tenant boundaries. This is adapter fault injection, not
live Supabase failure injection. The existing protected lifecycle HTTP suite
includes revision delta, stable response replay, Estimate lockout before
legacy recovery, and normal Estimate after recovery. No gate assertions are
removed or weakened; the existing source-level tenant guard assertion now explicitly requires the fresh scoped read.
