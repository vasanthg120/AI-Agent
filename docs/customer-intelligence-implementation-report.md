# Customer Intelligence: cross-platform implementation report

Companion to `customer-intelligence-cross-platform-audit.md`. Date: 2026-12-07. Branch `vasanthg`, uncommitted. **Nothing committed, pushed or deployed. No production data touched.** All tests ran against a throwaway local MongoDB (`127.0.0.1:27999`), which was dropped afterwards.

**Overall: not complete.** Every workflow is IMPLEMENTED and tested with stubbed provider HTTP. None is VERIFIED against a live provider.

## 1. Changes

### New backend module: `backend/src/customer-automation/`
It imports `CrmModule`, `CustomerIntelligenceModule`, `IntegrationsModule`, `GmailModule` and `AuditModule` in one direction, so no import cycle is added. It is registered in `app.module.ts`.

| File | Purpose |
|---|---|
| `accounting-payments.service.ts` | Hourly (`:15`) sync of Xero / Zoho Books / MYOB customer payments and invoices into `accounting_payment_transactions`, `accounting_invoices`, `accounting_sync_state`. Uses the existing OAuth refresh. Each organisation and provider is locked for 15 minutes while it runs. Writes are idempotent upserts. Statuses: `ok`, `not_connected`, `needs_reauth`, `incomplete_setup`, `busy`, `error`, `rate_limited`. |
| `remittance.ts`, `remittance.service.ts` | Remittance workflow in `customer_remittances`: hourly (`:35`) detection from the Sales Board, Hoops status and Job Board; evidence; verify / reject / confirm settlement / reopen; audit log `remittance.<action>`. |
| `gmail-customer-sync.service.ts` | Every 15 min: Gmail metadata (headers only) for known customer addresses, into `customer_mail_messages`. |
| `follow-up-automation.ts`, `follow-up-automation.service.ts` | Hourly (`:25`): the follow-up plan becomes `customer_tasks` inside working hours. A unique `cycleKey` index prevents duplicates. Tasks close automatically when they are no longer needed. Supports opt-out per customer. **Off by default. Sends nothing.** |
| `sync-status.service.ts` | How each source syncs, when it last succeeded, and its error or re-auth state. |
| `customer-automation.controller.ts` | `/customer-automation/*` routes. JWT, roles owner/admin/manager (settings and run: owner/admin), feature `inquiries`, permission `customers`. |

### New pure helpers in `customer-intelligence/`
- `accounting-payments.ts`: normalisers for Xero, Zoho Books and MYOB, and `dropLedgerDuplicates`.
- `customer-mail-messages.ts`: Gmail header parsing and reply detection.

### Additive edits to existing files (existing behaviour unchanged when the new data is absent)
| File | Change |
|---|---|
| `customer-intelligence/payment-sources.ts` | Registers a second adapter, `accountingPaymentAdapter`, next to Square |
| `customer-intelligence/customer-directory.service.ts` | Drops ledger duplicates; adds provider labels; `crmInvoiceStatedPaid`; new `automationIndex()` |
| `customer-intelligence/quote-payment-status.ts` | Optional `crmStatedPaid` input; labels for Xero, Zoho Books and MYOB |
| `customer-intelligence/customer-mail.service.ts` | Gmail messages included in summaries and the timeline (fails safe to empty) |
| `customer-intelligence/customer-360.service.ts` | Public `followUpPlanFor()` |
| `customer-intelligence/customer-intelligence.module.ts` | Exports `Customer360Service` and `CustomerWorkspaceService` |
| `gmail/gmail.service.ts`, `gmail/gmail.module.ts` | `accessTokenFor()` (refresh); exports `GmailService` |
| `customer-intelligence/quote-payment-status.spec.ts` | One existing test used `xero` as an example of an "unknown provider". Xero is now known, so the test uses `paypal` and a new test checks the "Xero" label. The test's intent is unchanged. |

### Frontend
- `services/customerAutomationService.ts`: API client.
- `features/customers/panel/CustomerAutomationSections.tsx` and `customerAutomation.module.css`: the **Remittances**, **Follow-up automation** and **Connected sources** sections.
- `Customer360Tab.tsx`: renders those three sections for owner/admin/manager only. No other change.
- `customerAutomationSections.test.tsx`: 8 tests.

## 2. Bugs found by the integration tests and fixed during the work
1. Remittance detection read a directory cache up to 60 s old, so a new remittance had no customer. Fix: invalidate the cache first, and skip quotes the directory does not know.
2. Dropping a ledger duplicate also lost its invoice link. Fix: the surviving gateway payment takes over the ledger's reference.
3. A remittance status change overwrote its own history entry when evidence was pushed in the same update. Fix: merge the two `$push` operations.

## 3. Test results

| Run | Result |
|---|---|
| Backend `tsc --noEmit` and `tsconfig.build.json` | Clean |
| New backend tests (`customer-automation.unit.spec.ts`, `customer-automation.integration.spec.ts`; workflows A–E on real Mongo, provider HTTP stubbed) | 23 / 23 pass |
| Backend regression: 60 suites (customer-intelligence, customer-growth, customer-automation, crm, square, email-intelligence, gmail, integrations, xero, zohobooks, myob, reporting, notifications) | 746 / 746 pass, after the one test update above |
| Frontend `tsc -p tsconfig.app.json` | Clean except a **pre-existing** error in `growth/customerGrowth.test.tsx` (stray `.` on line 7), not touched |
| Frontend vitest | 211 / 211 tests pass. 1 file (the same pre-existing `customerGrowth.test.tsx`) fails to parse. |
| `vite build` | Succeeds (chunk-size warning only, pre-existing). `npm run build` (`tsc -b`) would stop on the pre-existing test-file error. |

Integration workflows tested with stubs: A) a Xero payment reaching the profile and counted once alongside Square; B) a Job Board remittance → verify → counted; C) a ledger duplicate of a Square payment dropped while keeping the invoice link; D) Gmail mail making the customer "awaiting reply"; E) follow-up Tasks created, de-duplicated, and closed when the customer replies.

## 4. Known limitations
- Hoops: no webhooks (nightly only) and no known API for remittance attachments.
- Zoho Books refunds and deleted payments are not detected. Xero credit-note refunds are not mapped. MYOB currency falls back to the organisation currency when the record does not state one.
- Gmail: headers only. Attachments (for example emailed remittances) are not read.
- Automatically closed Tasks show as "done", with the reason in `automation.closedReason`.
- Duplicate risk: two genuinely different equal-amount payments within 2 days, one in Square and one only in a ledger (see the audit, §5).
- First runs read history (180 days for ledgers, 60 days for Gmail) and pause 1.1 s between pages, so the first sync of a large ledger can take several runs (10 pages per run).

## 5. Credentials and manual setup needed
- A Xero, Zoho Books or MYOB connection per organisation, with the tenant / organisation ID captured (Xero `tenantId`, Zoho `booksOrganizationId`, MYOB company file and `cftoken`). Without these the status shows **Setup incomplete**.
- Gmail: platform Google OAuth client credentials (already used for refresh); each user's mailbox connected.
- Follow-up automation: an owner or admin turns it on and sets working hours, holidays and suppressed emails.

## 6. Production verification still pending
For each of Xero, Zoho Books, MYOB, Gmail, Square and Hoops: connect a sandbox or real account, run **Sync now**, confirm the records appear on the right customer, the paid / outstanding figures are counted once, and re-auth and rate-limit states are shown correctly. Then run one remittance through verify and through provider confirmation. Only after that can each row be marked VERIFIED.

## 7. Safety confirmations
- No commits, pushes or deploys.
- No production database touched. Tests used `ci_automation` / `ci_regression` on a local throwaway `mongod`, dropped afterwards.
- No external email or message is sent by any new code.
- Unrelated uncommitted work on the branch was not modified (see the file list in §1).
