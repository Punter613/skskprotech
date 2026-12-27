# DB-013 / FROZEN-D-04 — outcome RPC boundary

## Scope and observed database state (December 17, 2026)

Read-only catalog inspection of the production and dedicated CI projects found the
old 13-argument `public.record_job_outcome_event` executable by PUBLIC, anon,
authenticated and service_role. It was SECURITY INVOKER in both projects.
Production's table grants denied anon/authenticated SELECT, INSERT and UPDATE
on both outcome tables; RLS was enabled. This confirms an unnecessary RPC grant,
not a demonstrated anonymous production write. The CI project's outcome-event
table grants differed, while RLS remained enabled.

Both deployed definitions were the legacy implementation without the revision
increment added by repository migration 012. Production had no `service_jobs.shop_id`
column. At observation time, aggregate-only inspection counted 1,080 production
jobs, all missing persisted revision, 938 without a nonblank payload shop ID.
No customer rows, identifiers or credentials were exported. These counts are
historical observations, not live guarantees.

## Boundary

Migration `db/migrations/013_outcome_rpc_boundary.sql` installs a distinct
`public.record_job_outcome_event_v2` signature with required shop and expected
revision parameters. It runs in one transaction, is SECURITY INVOKER, uses an
empty search path and schema-qualified relations, revokes old RPC execution from
PUBLIC, anon, authenticated and the backend service role, and grants the new
RPC to service_role while denying PUBLIC and browser roles. Effective ACL
assertions abort the transaction if the expected role contract is not met.
Database owners/administrators retain their administrative privileges.

The backend supplies the authenticated server-side shop and the revision of
the snapshot used to construct the outcome, never a caller body field. The
function locks a matching job before checking its revision and transition,
checks referenced outcome events belong to that same job, then atomically
appends the event and updates both status projections and the revision. The
current application's ownership authority is the exact nonblank
`payload.shopId`; if the optional relational shop_id exists and is non-NULL,
it must agree. This accommodates the observed schemas without silently
assigning ownership. DB-006 relational ownership reconciliation remains
separate. Missing/NULL legacy revisions initialize from zero; invalid values
and stale revisions fail closed. No old-RPC or durable-to-memory write fallback.

The new API can return 404 for unknown/foreign jobs, 409 for stale revision or
invalid transition/lineage, and 503 for an unavailable durable write path
(including schema not yet installed). On RPC failure the cached job is
invalidated; raw RPC error details are not returned. Read-only history routes
and broader job/tenant query redesign are outside this change.

## Reproducible verification

- `npm run test:ci` includes the targeted HTTP/adapter and in-memory regression
  tests. These tests are not a substitute for a real database.
- `bash scripts/test-outcome-rpc-postgres.sh` runs real PostgreSQL in a freshly
  initialized private, Unix-socket-only cluster using synthetic rows and roles.
  It applies both the legacy and current repository schema shapes, including
  repeat application of 013, tests effective ACLs and real role denial,
  missing/foreign tenant, revision/lineage checks, atomic rollback and two
  concurrent writers at one revision. It deletes only its own temporary lab.
- Optional `POSTGREST_BIN=/absolute/path/to/postgrest` also runs the real
  authenticated HTTP jobs router through the actual Supabase SDK and PostgREST
  to the disposable PostgreSQL database. It uses private sockets, a loopback
  HTTP bridge and generated fixture-only credentials, not a hosted project.
  PostgreSQL 17.12 and PostgREST 16.8 were used for the local native verification.
  Set `PG_BIN`, `PG_SHARE` and (if needed) `PG_LAB_LIBRARY_PATH` for relocated
  PostgreSQL installations. Install the locked Node dependencies first.
- The usual 11 mandatory CI gates remain required on the exact candidate.
  Existing CI gates do not by themselves prove hosted RPC migration or ACLs.

## Controlled rollout — not performed by this PR

This is a repository migration in the existing numbered db/migrations track;
it has not been applied to the shared test or production project. The hosted
schema migration and server cutover need a separate authorized operation.
The old client and new SQL intentionally do not provide an unsafe compatibility
fallback: coordinate an outcome-write maintenance window, take the usual
backup/rollback precautions, test the migration and new server together in a
non-production environment, then obtain explicit owner approval before any
production mutation or activation. Do not apply a migration sequence out of
order or re-enable the unscoped legacy function as a rollback workaround.

Before closure: independently inspect hosted ACLs and function signature/body,
exercise authorized test-project RPC and negative role/scope/revision cases,
confirm exact deployed server identity and read back the committed revision
and event. For production, use read-only catalog verification after an approved
cutover; do not create or mutate customer jobs merely to test. Unscoped legacy
jobs remain blocked from durable outcome writes until separately reconciled
with verified ownership. No blanket historical credential or tenant-integrity
closure is claimed.

## D27-03 — outcome-ledger grant alignment (repository only)

The December 27 read-only audit found that service_role retained UPDATE,
DELETE and TRUNCATE on job_outcome_events. The existing row-level append-only
triggers reject UPDATE and DELETE, but do not fire for TRUNCATE. This is an
authorization gap, not evidence that any production history was truncated.

Migration 020 (mirrored as
`supabase/migrations/20261227040000_outcome_ledger_grant_alignment.sql`)
aligns this one table to the existing invoker RPC's required SELECT/INSERT
privileges. It revokes mutations, REFERENCES, TRIGGER, grant options, and
MAINTAIN on PostgreSQL 17+, verifies effective table/column access and the
required v2 RPC execute privilege in the same transaction, and rolls back
if access is inconsistent. It does not grant missing access, alter role
membership/default privileges, modify history, change RPCs, or remove row
triggers. Database owners/administrators retain their administrative access;
this is least privilege, not immutability. Future append-only tables need
their own explicit service-role ACL review.

The required verify-and-build native outcome lab reproduces the original
TRUNCATE on synthetic data inside a rolled-back transaction, tests clean
installation and a populated upgrade (including retry/idempotence and
inherited privilege rollback), compares pre/post ledger and job digests,
and verifies SQLSTATE 42501 for UPDATE/DELETE/TRUNCATE alongside successful
v2 completion, outcome and correction reads/writes. It retains the original
RPC scope/revision/lineage/rollback/concurrency suite. It never connects to
a hosted database. The optional PostgREST lab is not required by this change.

Before any hosted application, verify the exact project and 013 RPC and
existing SELECT/INSERT grants using read-only catalogs; apply only after
owner approval and in the established migration order (018/019 remain
separate authorization decisions). An inherited access or required-access
failure means HOLD for review, not a broader REVOKE or re-grant workaround.
After approved application verify effective table/column and RPC grants via
read-only catalogs; destructive denial checks belong only in a disposable
synthetic lab, never production.
