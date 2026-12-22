# Customer Estimate Center

The Estimate Center is the commercial-document lane for pricing work before, during, or after a diagnostic lifecycle. It is intentionally separate from SKSK diagnostic truth.

## Lifecycle number is the parent key

Every quick estimate is attached to an SKSK lifecycle number. Ordinary creation uses `SKSK-YYYYMMDD-XXXXXX`; estimate-only API clients opting into idempotent creation receive an opaque `SKSK-Q-<32 hex characters>` number, stable across retries and dates. Entering that lifecycle number returns the customer, vehicle, all quick-estimate revisions, the canonical verified repair estimate if one exists, and the final invoice if one exists.

An estimate-only lifecycle can be created when the customer only wants pricing. Creating it does **not** create a diagnosis, `VERIFIED_CASE`, verified repair estimate, or invoice authorization.

For POST /api/jobs/estimate-center/job, an optional opaque requestId (or idempotencyKey alias) binds the first successful creation to its normalized intake and server-authoritative shop. Use a random per-intent key (up to 160 ASCII letters, digits, periods, underscores, colons or hyphens) and retain it if a response is lost. Identical retries return the existing lifecycle read-only (200); conflicting intake returns 409. No key creates a new ordinary lifecycle (201). The raw key is not stored and client-supplied jobId/shopId do not select identity. The estimate-only marker and creation binding share the first durable insert; no second write or configured-storage fallback.

## Estimate types

### Quick / Preliminary Estimate

A quick estimate can be based on:

- `CUSTOMER_REQUEST`
- `PRELIMINARY_INSPECTION`

It is a customer-facing price document only. It never becomes diagnostic evidence and is never ingested as a confirmed repair outcome.

### Verified Repair Estimate

The existing verified Estimate lane remains unchanged. It is created only after persisted confirmation-grade evidence produces `VERIFIED_CASE`. The Estimate Center can display its summary alongside preliminary documents, but preliminary documents cannot create or alter it.

## Work items and customer decisions

Each quick-estimate work item carries its own price, priority, and customer decision:

- `PROPOSED`
- `AUTHORIZED`
- `DEFERRED`
- `DECLINED`

This allows a customer to approve only part of an estimate. Example: if three identified work items total $1,490 and the customer authorizes a $480 brake repair while deferring the other $1,010, the original $1,490 document remains intact. `authorizedToday` is $480 and `deferred` remains $1,010.

`DEFERRED` is distinct from `DECLINED`; deferred work remains visible for future follow-up.

## Revisions

Quick estimates use stable estimate IDs plus immutable revisions:

- `QE-001-R1`
- `QE-001-R2`

Creating a revision marks the previous revision `SUPERSEDED` but does not delete it. Customer authorization from the previous price does **not** carry to the new revision; every work item in the new revision resets to `PROPOSED` and requires fresh authorization.

## Printing

`public/estimate-center.html` provides a printable customer document containing:

- lifecycle number
- estimate revision number
- customer and vehicle
- work items and priority
- per-line customer decision
- total work identified
- total authorized today
- deferred amount
- preliminary-estimate disclaimer
- signature and date lines

Authorization applies only to work items marked `AUTHORIZED`. Authorization of a preliminary quote does not convert it into a verified diagnosis.

## API

The Estimate Center is mounted below `/api/jobs/estimate-center`:

- `POST /job` — create a fresh estimate-only lifecycle; optional shop-scoped `requestId` returns 201 for creation or 200 for identical replay
- `GET /:id` — retrieve estimate history by lifecycle number
- `POST /:id/quick` — create a quick estimate
- `POST /:id/quick/:estimateId/revise` — create a new revision
- `POST /:id/quick/:estimateId/:revision/present` — mark a revision presented
- `POST /:id/quick/:estimateId/:revision/decisions` — record line-item customer decisions

The existing verified `/api/estimateHeuristic` and `/api/invoice` lanes remain the source of verified repair estimates and locked invoices.

## Estimate-only creation retry boundary

The Estimate Center uses a cryptographically random browser UUID as the request
ID for each deliberate new estimate-only creation. While a creation is unresolved,
it keeps the exact original intake and UUID only in the current page's memory.
A network failure, malformed response, or selection change cannot silently
replace that request. Restore the original fields to retry, or explicitly confirm
starting another creation after reconciling the previous one. A validated keyed
response (including a replay) retires the intention even if the subsequent read
fails. A successful response with a legacy lifecycle ID is not evidence of keyed
creation and blocks retry until the operator reconciles it.

This is same-page, same-shop retry protection with the compatible keyed backend
deployed. It does not persist customer details or request IDs to browser storage,
guarantee recovery across reloads/tabs/account changes, or make diagnosis or
return-visit creation idempotent. Verify frontend/backend deployment alignment
before enabling this workflow in a hosted environment.

## Return-visit creation retry boundary (server)

`POST /:id/return-visit` accepts an optional shop-scoped `requestId` (alias
`idempotencyKey`, which must agree when both are sent). A keyed request gets a
deterministic `SKSK-R-` lifecycle in the caller's shop. The existing unique
`job_id` constraint arbitrates competing inserts. The first durable insert
carries the parent relationship, any restriction inherited from the scoped
lineage or raised by new critical intake, and a fingerprint of what the caller
submitted (parent, odometer, customer states, mechanic notices, codes). Values
copied from the parent are not bound, so a later edit to the parent does not
break an honest retry. No raw key is stored.

The first creation returns 201 (`created: true`). An identical replay, including
after a lost insert acknowledgement or a concurrent duplicate, returns the same
lifecycle with 200 (`created: false`) and writes nothing to the child or the
parent. Replay reports `DO_NOT_DRIVE` when the child is held or the lineage
holds a restriction now, even one recorded after the child was created, without
writing it; `NO_RECORDED_HOLD` is never clearance. A reused key with another
parent or intake returns 409 `RETURN_VISIT_KEY_REUSED` without a lifecycle
identity; a malformed or contradictory key returns 400
`INVALID_RETURN_VISIT_REQUEST_KEY` before any read. With configured storage, a
read or write failure is 503 and never a memory-only success. A parent outside
the caller's shop is 404.

Unkeyed callers keep the existing behavior. Guest diagnose and hosted
multi-process validation remain separate.

## Return-visit browser retry boundary (Estimate Center)

Create Return Visit sends a `crypto.randomUUID()` request ID, with no insecure
fallback. One return-visit intention lives only in page memory: its parent
lifecycle and the exact original body. Until a validated keyed response
arrives, the button reads Retry Same Return Visit. For the same parent it
resends that exact body, even after the parent has been reloaded with different
data, so the server returns the existing `SKSK-R-` visit instead of creating
another. While it is unresolved, a return visit for a different parent is
blocked until the operator confirms Start another return visit.

A response with an `SKSK-R-` identity and a boolean `created` retires the
intention (Created or Recovered existing). Create Return Visit then stays
disabled until Start another return visit, which needs no confirmation after a
confirmed outcome. A legacy identity is not evidence of keyed creation and
blocks another attempt until reconciled. Any disposition other than an
explicit `NO_RECORDED_HOLD` is shown as DO NOT DRIVE, and `NO_RECORDED_HOLD`
never removes a known parent hold. Same-page, same-shop only, with the #368
backend deployed; nothing is written to browser storage.
