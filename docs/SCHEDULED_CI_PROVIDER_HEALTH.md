# Scheduled CI provider health

The separate **Scheduled CI Provider Health** workflow runs once daily at 12:43 UTC on trusted main, and supports a manual dispatch from main. It does not trigger from pull requests, alter mandatory PR gate contexts, or override their classifier.

It checks out the exact main commit, starts the existing isolated CI backend against the dedicated test Supabase project with a fresh scoped API key, verifies backend identity and database readiness, and submits exactly one synthetic customer-language Translate HTTP request. Existing provider-router fallback may use a second provider automatically; the monitor itself does not retry. No real customer records or production credentials are used.

Pass requires HTTP 200, nonempty translation and retrieval keywords, and completion within 65 seconds. Empty-keyword fallback, malformed response, non-200 (including quota/capacity), credential/startup failure, wrong identity and timeout all fail with fixed reason codes and a red workflow. The run summary and GitHub annotations never include raw response bodies or secrets. GitHub Actions failure notifications depend on repository/user notification settings; no issue-writing or external alert service is configured.

This proves a configured provider path answered a minimal synthetic request, not each individual provider, diagnostic correctness, or production deployment readiness. Use the normal 11 PR checks for affected changes. No automatic retries, new providers, paid quota or production changes are introduced. Manually dispatch after the merge if approved to obtain the first scheduled-lane live proof; scheduled execution and notifications are unverified until observed.
