# Atomic evidence save + diagnostic reassessment

## Invariant

When a mechanic requests an unverified diagnosis while new test evidence is still unsaved, SKSK treats the operation as one serialized lifecycle mutation:

`validate entire evidence batch -> persist evidence -> mark prior diagnosis stale -> reassess from persisted case -> persist new diagnosis revision -> present UNVERIFIED_DIAGNOSIS`

The prior diagnosis is never re-issued as current after new evidence has been accepted.

## Fail-closed behavior

If evidence persistence fails, reassessment does not run.

If evidence persistence succeeds but reassessment fails:

- the evidence stays persisted;
- the previous diagnosis remains `stale: true`;
- any prior unverified diagnosis remains stale/superseded;
- no replacement unverified diagnosis is emitted;
- Estimate remains locked;
- the client receives `REASSESSMENT_FAILED_AFTER_EVIDENCE_SAVE` and can safely retry.

## Retry / double-tap safety

Atomic evidence items require a stable evidence id. Replaying the exact same id + content reuses the already-persisted evidence instead of appending a duplicate. Reusing an id with different content fails closed.

Per-job mutation serialization prevents concurrent mobile requests from creating duplicate evidence or multiple diagnosis revisions. After a successful reassessment, replaying the same evidence does not create another diagnosis revision because that evidence is no longer newer than the current diagnosis.

## Existing truth boundaries

This flow does not change verification semantics:

- NEUTRAL / SUPPORTS / REFUTES evidence may rerank a diagnosis but never unlock Estimate.
- Only mechanic-classified `CONFIRMS` evidence tied to a named fault can support explicit VERIFY.
- An unverified diagnosis remains non-authoritative and does not authorize repair.
- Verified scan-tool DTC provenance and component-applicability guards remain in force during reassessment.

## API

### Save a test batch without reassessing

`POST /api/jobs/:id/tests/batch`

```json
{
  "evidence": [
    {
      "id": "client-stable-id",
      "name": "Controlled road test",
      "result": "Clunk reproduced on throttle release",
      "evidenceRole": "NEUTRAL",
      "confirmedFault": ""
    }
  ]
}
```

### Save pending evidence and request an unverified diagnosis atomically

`POST /api/jobs/:id/unverified-diagnosis`

The same optional `evidence` array may be supplied. Existing callers sending `{}` remain compatible.


## Initial Diagnose creation recovery (separate from reassessment)

Authenticated shop callers may supply an optional high-entropy requestId (alias
idempotencyKey, agreeing when both appear) on POST /api/diagnose. Unlike ordinary
unkeyed Diagnose, a keyed attempt reserves a single stable shop-scoped SKSK-D-
lifecycle through the existing unique job_id constraint. The first insert binds
the canonical submitted intake fingerprint, sanitized DTC provenance, and any
deterministic reported-symptom safety restriction in revision one. Client jobId
and shopId cannot set identity. No raw key is stored. With configured storage,
read or write failure is 503; no memory-only acknowledgement.

Only the request that receives a successful initial insert acknowledgement may
enter the initial Diagnose route. Exact replay returns HTTP 409 with
DIAGNOSIS_CREATION_ALREADY_EXISTS, scoped jobId, current status and recorded
safety disposition, **not** a prior diagnosis candidate. Use Resume Job/readback
to inspect current persisted state. A reused key with different intake returns
409 DIAGNOSIS_CREATION_KEY_REUSED without a job identity; invalid keys return
400. Object key ordering is ignored; JSON types, array order and other submitted
fields are bound. NO_RECORDED_HOLD never means safe to drive.

This is creation idempotency, not a guarantee of completed diagnosis or
exactly-once external provider execution. A lost initial insert acknowledgement
or interrupted provider can leave a DIAGNOSING lifecycle requiring operator
reconciliation rather than automatically spending another provider call.
A recorded failed diagnosis remains DIAG_FAILED on replay. Diagnosis completion
is a single revision-guarded write (see B7 below).
Guest, existing unkeyed clients, return-visit creation and browser adoption
remain separate; hosted multi-process validation is outstanding.

## Browser Diagnose retry and recovery (lifecycle page)

The default lifecycle page (`public/lifecycle.html`) now opts every Run Diagnosis
into keyed initial creation. Each deliberate diagnosis gets a
`crypto.randomUUID()` requestId; there is no insecure fallback, and a browser
without secure UUID generation cannot run keyed diagnosis. The exact submitted
intake and its key live only in the current page's memory, never in browser
storage.

An ambiguous outcome (no response, the 12-minute timeout, 429, or a 5xx that
does not identify a lifecycle such as a persistence failure) keeps the intention.
The button becomes Retry Same Diagnosis and resends the identical body and key,
so a committed insert returns the existing lifecycle instead of a second
diagnosis. Edited intake cannot silently replace an unresolved request: restore
the original details, reconcile with Resume Job, or tap Clear / New Job twice to
discard it (the first tap warns that a job may already exist).

Any response that identifies a lifecycle (success, `PROVIDER_CAPACITY` with its
recorded failed lifecycle, or 409), or a definite 4xx rejection, retires the
intention. HTTP 409 `DIAGNOSIS_CREATION_ALREADY_EXISTS` with a keyed `SKSK-D-`
identity is recovery, not a diagnosis: the page fills Resume Job with that
lifecycle and makes no provider, offline or resume request. A recorded
`DO_NOT_DRIVE`, or any disposition other than an explicit `NO_RECORDED_HOLD`,
locks the page to safety only. `NO_RECORDED_HOLD` never clears an existing hold
and never means safe to drive. Resume Job then reads the persisted state.

Scope: same page, same shop, with the keyed backend from #365 deployed. Guest
diagnose, return-visit creation, cross-reload/tab recovery and hosted
multi-process validation remain separate.

## Browser Diagnose retry and recovery (Command Center)

The Command Center (`public/index.html`) runs Diagnose through
`public/js/diag-estimate-lifecycle.js`, whose capture-phase handler shadows the
older inline listener. It follows the same rules as the lifecycle page: one
`crypto.randomUUID()` requestId per diagnosis intention, held only in page
memory; the same retirement rules; edited intake blocked while a request is
unresolved; and HTTP 409 `DIAGNOSIS_CREATION_ALREADY_EXISTS` shown as recovery
with no provider, offline or automatic resume request. Anything other than an
explicit `NO_RECORDED_HOLD`, or a safety-triage hold already shown, locks the
page to DO NOT DRIVE with Estimate locked. The Command Center has no Resume Job,
so it names the lifecycle for Resume Job on the Lifecycle page.

Diagnose there now allows 12 minutes, matching the lifecycle page, instead of
the shared 45-second request budget, so a normal slow diagnosis is not turned
into an ambiguous retry. After an ambiguous failure, pressing Diagnose again
with the same details resends the same key. A safety hold still disables
Diagnose on this page. Clear Job warns first when an unresolved request exists,
and only a confirmed Clear Job discards it.


## Atomic diagnosis completion (B7)

Initial Diagnose used to complete in two writes: `recordDiagnosis` stored the
result and moved the job to TESTING, then a second write added the evidence
packet and re-applied the sanitized DTC intake. An interruption between them
left a TESTING job with a diagnosis result and no evidence packet, and VERIFY,
reassessment and the verified-case packet all read that packet.

The middleware now builds the evidence packet first and passes it, with the
sanitized intake, to `recordDiagnosis`, which stores result, packet and intake
in one write under the same expected-revision guard (and `requireDurable` on
the keyed path). An interruption leaves the whole completion or none of it. With
none, the job stays DIAGNOSING with no candidate, and the request is not
acknowledged as a success. The revision guard still refuses to overwrite
evidence, including a hold, that arrived while the provider call was in flight.
Callers that pass no packet behave as before. Reassessment writes, hosted
multi-process and fault-injection proof remain separate.
