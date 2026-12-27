# SEC-03 credential cutover runbook

Status: repo-side preparation (Stride G1). This document performs nothing.
Every credential step is Brian's, on the provider dashboards, with his
separate exact authorization. No credential value is ever written here, in
chat, in a commit, in a PR body or in a log.

## What leaked

- A production Supabase service-role credential (legacy JWT format) for the
  production project, committed in a tracked `.env` on 2025-11-05 22:38 EST
  and removed from the tree on 2025-11-07 14:18 EST. It is not in the current
  tree but remains in public git history.
- Treat it as live until the old-key refusal proof below passes.

## Facts the cutover relies on

- Production is pinned to commit `303f491`. Its `src/db.js` already classifies
  `sb_secret_` keys as service credentials, so the cutover needs no code
  deploy. Deploying any newer commit is a separate decision.
- The backend reads only `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`
  (`SUPABASE_KEY` is a legacy alias that must be unset or equal). It never
  uses `SUPABASE_ANON_KEY` server-side.
- Where persistence is required, the server refuses to start on an invalid
  database configuration, and the feedback lane answers 503
  `FEEDBACK_STORE_UNAVAILABLE` rather than falling back to memory.
- Logs redact JWTs and `sb_secret_` / `sb_publishable_` keys.

## Dependents (inventory before touching anything)

1. Render production backend environment (`SUPABASE_SERVICE_ROLE_KEY`, any
   `SUPABASE_KEY` alias, `SUPABASE_URL`), including any linked environment group.
2. GitHub Actions secrets used by ingestion (`SUPABASE_URL`,
   `SUPABASE_SERVICE_ROLE_KEY`). CI secrets
   (`SKSK_CI_SUPABASE_SERVICE_ROLE_KEY`) must point at the test project only.
3. Any Render isolated or preview service (the preview database guard refuses
   the production URL there).
4. Local `.env` files on Brian's machines.
5. Frontend hosting environment, if it holds any Supabase key.

## Exact-commit restart sequence

1. Record the deployed commit on the production service: it must read `303f491`.
2. Create the replacement secret key in Supabase (done; recorded outside the repo).
3. On Render, replace `SUPABASE_SERVICE_ROLE_KEY` using the option that saves
   without building or deploying. Remove or match any `SUPABASE_KEY` alias.
4. Restart the service (restart, not deploy).
5. Confirm the running commit still reads `303f491`, and that `/health`
   answers OK.
6. Update the GitHub ingestion secrets, then run the SEC-03 manual
   diagnostics on main: project classification and the zero-row
   authentication check. Expected: production classification, HTTP 200, pass.
7. Update local `.env` files.

## Rollback window

- Until the old key is revoked, rollback is: restore the previous value on the
  affected dependent, restart (not deploy), and re-check `/health`.
- The window closes at revocation. After revocation the old key is dead
  everywhere and rollback means issuing another new key.
- Never revoke while any dependent still fails its proof.

## Proof list (Muse reviews before SEC-03 closes)

- Running commit on production reads `303f491` before and after restart.
- `/health` OK after restart.
- New key: HTTP 200 on a read-only, zero-row request.
- Ingestion: SEC-03 classification and zero-row authentication diagnostics
  pass on main.
- After revocation: the old key gets HTTP 401 on a read-only request.
- Rotation and revocation timestamps in America/New_York.
- No key value in any log, record, PR or chat. Reported results are only
  classification, HTTP status and pass/fail.

## Out of scope

Workflow changes, history rewrite, JWT signing-key migration, and any deploy
beyond the restart above.
