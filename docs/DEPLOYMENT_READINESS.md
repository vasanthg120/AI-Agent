# Deployment readiness: stabilisation release

**Status: not ready to deploy without the steps below.** Every check that can run locally has run and passes. Nothing has run in staging or production, and passing local tests do not show that production is safe.

## Checked locally (2026-12-18)

- **Backend:** typecheck clean; full jest suite 226 suites and 2,893 tests passed, 0 failed (43 skipped by design).
- **Frontend:** typecheck clean; vitest 39 files and 351 tests passed; production build (see [TESTING_AND_QA_REPORT.md](TESTING_AND_QA_REPORT.md)).
- **python-agent:** every test changed or added in this work passes. Some modules cannot be collected on this machine because of package versions; see the QA report.

## Before deploying

1. **Commit and review.** None of this work is committed. Other people's uncommitted work (branding, admin, billing admin, assistant, notifications) is in the same tree. Commit it separately and review it separately.
2. **Run CI on the pinned Python packages.** The Python failures seen locally are caused by package versions here (`mcp` 2.x instead of the pinned 1.9, the Anthropic SDK on httpx 2, `crewai` missing). CI installs the pinned versions. Confirm that the whole Python suite passes there.
3. **Staging with a copy of production data.** Check:
   - Finance totals per currency against a known month.
   - The Overdue figure against the organisation's timezone.
   - Vendor Profitability totals before and after; they will change wherever quotes were counted several times or revisions were counted.
   - A long-absent mailbox catching up across several 5-minute continuations.
   - A live call through a deliberate network drop, and a refresh in the middle of a call.
4. **Tell the customers what changes for them:**
   - Business Knowledge documents become **internal** until someone marks them customer-facing or public. Customer emails stop quoting them until then. This is required by the brief and it is visible.
   - Vendor Profitability and Finance totals can change. Correct figures replace inflated ones: no cross-currency sums, no quote counted twice, no 100% margins on quotes with no costs yet.
   - New Command Center findings appear for owners, admins and people given Finance or Vendor Profitability: margins under 5% and overdue vendor bills.
5. **Make the metering decisions** in [AI_USAGE_AND_CREDIT_ARCHITECTURE.md](AI_USAGE_AND_CREDIT_ARCHITECTURE.md): `CALL_COPILOT_USAGE_METERING`, and voice.
6. **Commit the example environment files.** `backend/.env.example` and `python-agent/.env.example` were deleted in commit 8c73a3d. They were then kept out of git by an ordering slip in `.gitignore`: `!.env.example` came before `.env.*`. Both files are written again, from the variables the code actually reads, with placeholders only, and `.gitignore` is fixed. Real `.env` files are still ignored.
7. **Watch after release:**
   - The `@ReportsJobFailures` reports for `call-recovery`, `email_sync_continue` and `business_profile_sync`.
   - The finance agent's run log (it reads Vendor Profitability for the last 90 days on every scan).
   - The settle errors logged as `CRITICAL: … finished but wasn't charged`.

## Rollback

The code can be rolled back with no data step (see [DATABASE_MIGRATIONS.md](DATABASE_MIGRATIONS.md)). After a rollback:

- Knowledge documents labelled since the release keep their labels, but the older code ignores them. Customer emails could then quote internal documents again. **This is the one rollback risk.** If a rollback is needed, it should be short.
- Recorded payments stay. The older code reads only `paymentStatus`, which stays in step with them.

## Not covered

- No load tests: 10,000-message sync was tested for correctness, not speed.
- No AI quality evaluation of drafts, reviews or extraction.
- No penetration test.
- Integrations that need third-party accounts (Xero, Zoho Books, Google Drive, OneDrive) were not tested.
