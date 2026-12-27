# SKSK ProTech — invitation testing key

This is an **opt-in, diagnose-only** access path for external testers, including
the Muse benchmark. It is **not** a shop key and must never be added to
`SKSK_API_KEYS`, `SKSK_API_KEY`, or `SKSK_SHOP_KEY_BINDINGS`.

## Tester instructions

1. Open `https://skskprotech.pages.dev/try.html` after the backend and Pages
   frontend have deployed this change.
2. Paste the invitation key supplied privately by SKSK's owner.
3. Enter a real or synthetic VIN (or year, make, and model), symptoms, optional
   mechanic observations, and optional OBD codes. Press **Run diagnosis**.

For API-based testers:

```bash
curl -sS -X POST 'https://skskprotech.pages.dev/api/test/diagnose' \
  -H 'Content-Type: application/json' \
  -H 'X-SKSK-API-Key: YOUR_INVITE_KEY' \
  -d '{
    "vehicle": {"year": 2017, "make": "Kia", "model": "Sorento"},
    "rawObservations": {"symptoms": "Engine stumbles at idle", "mechanicNotices": ""},
    "obdCodes": ["P0300"],
    "mileage": 85000
  }'
```

An HTTP 200 with `success:true` contains `result` and `traceLog`. An HTTP 401
means the invite key is missing or wrong; 503 means guest mode is off or not
configured; 429 means a rate/concurrency/daily limit was reached. A 500 may
indicate AI-provider exhaustion, unavailable evidence, or a diagnostic failure.
Do not treat a 200 as a confirmed mechanical repair.

### HK-03: full-text safety boundary

- The page sends the two original observation textareas (up to 960 characters
  each), preserving commas, whitespace, and all lines, to safety preflight and
  to diagnosis. It sends the same original text to offline assistance.
- `rawObservations` accepts only string keys `symptoms` and/or
  `mechanicNotices`; mixed raw/legacy array intakes and oversized input return
  400. Legacy callers may still send the original arrays (four items of up to
  240 characters each). They are safety-checked as submitted; the server
  cannot assess text that a legacy client never sends.
- The server matches the full validated raw observations before VIN resolution,
  diagnostic pipeline, or provider use. Only the **model** context is limited
  to the first four non-empty newline-delimited lines, 240 characters each;
  the page discloses that limit. Commas are not delimiters for observations.
- A deterministic guest diagnosis lock returns a server-authored
  `SAFETY_TRIAGE_ONLY` result with `diagnosisGenerated:false`,
  `repairAuthorized:false`, and `DO_NOT_DRIVE`, without a provider call.
  A preflight hit is terminal on the page, and a diagnosis-side lock also
  hides all hypotheses, prior cases, tests and feedback, even when a
  contradictory result claims a diagnosis was generated. A failed or malformed
  preflight does not proceed to diagnosis.
- A guest safety hold remains terminal for the lifetime of the tester page,
  including changed intake, duplicate submissions and offline-assistance holds.
  The guest has no authoritative persisted lifecycle identity: a fresh page is
  required for a genuinely separate test. This does not clear the previous
  vehicle for driving. No warning or vehicle identity is stored across page
  reloads, and the guest API remains stateless.
- This fixes transport and release of unsafe prose in the guest UI, not the
  breadth of the underlying safety detector (HK-02 remains open). Legacy
  cached Pages assets may still truncate input before making a request;
  deploy updated backend and Pages together and verify refreshed assets before
  inviting testers. No changes to shop diagnosis, quota settings, or guest
  activation are included.


## Owner setup (Render backend service)

Set these variables **only on the intended Render service** using its secret
environment configuration. Never put a real key into Pages assets, Git, public
issues, or browser URL parameters.

| Variable | Recommended value | Purpose |
|---|---|---|
| `SKSK_GUEST_DIAGNOSE_ENABLED` | `true` | Explicit activation switch; false by default |
| `SKSK_GUEST_DIAGNOSE_KEYS` | Random 32-byte opaque value, e.g. base64url | Guest-only keys, comma-separated for rotation |
| `SKSK_TEST_DIAGNOSE_DAILY_MAX` | `50` | Shared daily budget (UTC day, per process) |
| `SKSK_TEST_DIAGNOSE_PER_IP_MAX` | `8` | Requests per client IP per day |
| `SKSK_TEST_DIAGNOSE_MAX_IN_FLIGHT` | `3` | Simultaneous guest requests per instance |

The guest endpoint also enforces six requests per minute per guest key. These
budgets are process-local, **not a durable distributed limit**. Do not turn this
into an unrestricted public feature without central quota storage, stronger
abuse protection, and explicit spending controls. To immediately turn it off,
set `SKSK_GUEST_DIAGNOSE_ENABLED=false` and deploy the environment change.

### Security boundary

- Guest keys cannot authenticate `/api/diagnose`, `/api/jobs`, `/api/fleet`,
  `/api/estimateHeuristic`, verification, work orders, or billing routes.
- Guest requests deliberately bypass `diagnosisLifecycle` and do not create
  any persisted customer job or estimate. Learning-guard writes are also
  disabled in tester mode. Read-only evidence retrieval and in-memory caches
  still operate.
- Input is limited to VIN or basic vehicle identity, symptoms, mechanic
  observations, mileage, and unverified OBD codes. There are no customer names,
  phone numbers, existing job IDs, or ownership overrides.
- Test keys are entered into the page by testers and held in memory; they are
  not embedded in published frontend code or stored in local/session storage.
- Vehicle-specific diagnosis requires a usable year, make and model (entered
  or resolved by VIN). Incomplete identity returns HTTP 400 with
  `VEHICLE_IDENTITY_REQUIRED` and no model-generated diagnosis. Valid safety
  observations and measurement rules are still evaluated before that rejection;
  a critical hazard returns the existing safety-only hold. Non-hold advisories
  remain visible. Guest intake shape, authorization and quotas are unchanged.
- A generated diagnostic hypothesis is unverified. Physical confirmation remains
  necessary before authorizing a repair.

### Verification before deployment

Run `npm run test:guest` and the access/diagnostic contract suites. Boot the
exact PR commit on a Render preview with a preview-specific guest key. Verify
`GET /health`, authenticated POST `/api/test/diagnose`, missing/bad key 401,
unauthorized access to `/api/jobs`, invalid input 400, and shared quota 429.
Record those exact HTTP results and the deployed commit in the PR before
merging to `main`.

## Duplicate provider dispatch (B1)

Guest diagnosis persists no lifecycle, so there is nothing to make idempotent.
What a retry can duplicate is the provider call and its cost. The tester quota
middleware (`src/middleware/test.diagnose.js`) now bounds that:

- An in-flight slot is released when the diagnosis handler ends its response
  (`res.end`), not when the client disconnects. Before, a client abort freed
  the slot while the provider call kept running, so an abandoned request plus a
  retry could run past the in-flight cap.
- One diagnosis runs per client address at a time
  (`SKSK_TEST_DIAGNOSE_MAX_IN_FLIGHT_PER_IP`, default 1). A second request while
  one is running returns 429 `TESTER_DIAGNOSIS_IN_PROGRESS` and no provider call.
- A slot whose handler never ends is released after
  `SKSK_TEST_DIAGNOSE_MAX_HOLD_MS` (default 15 minutes), so a stuck request
  cannot pin the lane.
- `try.html` explains its 90-second client timeout: the diagnosis may still be
  running, and a new attempt is refused until it finishes.

Daily, per-address and per-minute counts are unchanged, and every accepted
attempt still counts. Safety is unchanged: preflight triage and a
DO_NOT_DRIVE result stay terminal on the page. These quotas are process-local,
so multiple instances or a restart reset them. A public beta still needs a
durable distributed quota, as noted above.
