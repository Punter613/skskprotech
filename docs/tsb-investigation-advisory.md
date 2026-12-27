# Reviewed TSB investigation advisory (disabled)

This is a fresh Diagnose-response advisory, not model evidence, a stored test,
a diagnosis, a confidence change or authority to drive, verify, estimate or
repair. The canonical primary cause, probability weights/order, recommended
tests, and model prompt are unchanged. The separate ordering uses the existing
bounded TSB engine on existing probability candidates only; a zero boost has
no SUPPORTS label. Do not treat a TSB as CONFIRMS. Ask Brain remains retrieval
only.

The server-only switch SKSK_TSB_INVESTIGATION_ENABLED defaults to false. Only
the exact string true enables the code path. No request flag, UI switch, live
data import or configuration change is included. Do not activate without
Brian's separate decision, mechanic-facing acceptance, and review of actual
production corpus coverage and data custody.

## Corpus review admission (initial narrow slice)

Ordinary NHTSA bulk rows remain advisory source references. They may omit
equipment, VIN, production-date or regional restrictions. A positive SUPPORTS
advisory requires a server-curated extracted_facts.tsb_support_v1 record
reviewed against the original official PDF, bound to the exact bulletin/date
and exact vehicle row. The first slice admits only bulletins applicable across
all configurations for the specific year/make/model; omit review metadata for
anything requiring unresolved conditions, VIN ranges, equipment, region,
calibration, production date, etc. These records are not automatically
generated from text or from requests. This PR does not write any live record.

Review record exact keys (fixture example is tests/fixtures/mazda-01-005-19.json):
scope = ALL_CONFIGURATIONS_FOR_EXACT_YMM, year (number), make, model,
bulletinNumber, bulletinDate (YYYY-MM-DD), documentUrl (NHTSA official
communication PDF), requiredScanDtcs (all required, explicit bulletin codes), candidatePhrases
(complete source-grounded phrases; not generic tokens). Source row must be
NHTSA_BULK with matching source locator. The original PDF must support the
scope and the phrases; the code validates bindings, not the document's truth.
The reviewer/custody process remains an activation prerequisite. Only verified
scan-tool DTCs already admitted by Diagnose are eligible. The current
hypothesis must exactly match a reviewed phrase after normalization. No
typed/manual DTC or unreviewed row can grant this ordering.

The optional reviewed lookup bypasses the evidence cache when enabled: removal
must not leave a stale SUPPORTS label. Private review metadata/wrappers are not
serialized or passed into the model. The browser lists only existing candidate
names and genuine source bulletin IDs/links, not weights. No positive match
means no advisory. A safety hold, unresolved component/vehicle applicability,
or insufficient diagnosis suppresses the advisory. New evidence, a new
diagnosis, changed intake/DTC context, vehicle identity change, resume, and reassessment clear it; it is
intentionally ephemeral and is not written to the job result.
