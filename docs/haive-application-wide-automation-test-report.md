# Haive: application-wide automation test report

Branch `vasanthg`, 2026-12-07. All runs used a throwaway local MongoDB (`haive_jest_auto_*`, dropped afterwards), with
SMTP blanked and `--runInBand`. No production or development data was read or changed.

**Real-provider verification: not done.** No change was made in a live Hoops, Square, Xero, Zoho Books, MYOB, Outlook
or Gmail account. The tests write exactly the records those syncs and webhooks write (`crm_deals.sourceData`,
`square_payment_transactions`, purchase orders on the job) and check what Haive does with them. No provider is claimed
as VERIFIED.

## 1. Results

| Run | Result |
|---|---|
| New: `customer-automation/application-wide-automation.unit.spec.ts` | 13 / 13 pass |
| New: `customer-automation/job-automation.integration.spec.ts` (real MongoDB, real directory and payment calculation) | 6 / 6 pass |
| New: `crm/deals-sync-owned.spec.ts` (real MongoDB) | 1 / 1 pass |
| Backend regression: `customer-intelligence`, `customer-automation`, `crm`, `square`, `customer-growth`, `email-intelligence` | **54 suites, 630 tests, all pass** |
| Backend `tsc --noEmit` | Clean |
| Frontend `tsc --noEmit` | Clean apart from `customerGrowth.test.tsx:7` (stray `.`, committed earlier, not touched) |
| Frontend `vitest run` | 211 / 211 tests pass. 1 file fails to parse: the same `customerGrowth.test.tsx` |
| Frontend `vite build` | Passes |

One existing expectation was updated: `customer-intelligence/customer-status.spec.ts:68` compares a stage's exact
shape. It now includes the new optional `manual.automaticStatus: 'overdue'`. The status, label, flags, reminders and
insight it checks are unchanged.

## 2. Business workflows checked

| Requirement | Test | Outcome |
|---|---|---|
| Job moves to production in Hoops → Job Board updates | integration: "Hoops job in production → completed" | Active Clients → In progress, history line by "Hoops (automatic)" |
| Job completed in Hoops → Job Board, customer pages | same | → Done; customer directory invalidated (same rule as a manual change) |
| Duplicate events / retries create nothing twice | same, second run | 0 changes, no new history line |
| A person's later change is not overruled by the same fact | same, "hold" | Hold kept until Hoops states something new |
| Square payment received → payment status | integration: "Square payments move Overall Status" | Part → Partially Paid; full → Payment Received ("Square confirmed AUD 500.00 of AUD 500.00") |
| Partial payments and refunds calculate correctly | same, refund of the second payment | Back to Partially Paid; unit tests: refunded-to-zero → Waiting Payment |
| Missing provider data doesn't overwrite valid information | same, before any payment; unit "never acts on…" | Nothing set without a provider payment. CRM-reported, hand-recorded, other-currency and uncounted payments ignored |
| Human verification stays | unit: remittance covering the rest → no "part paid"; manual "Payment Received" still requires proof (existing `customer-jobs.spec.ts`, passing) | Enforced |
| A non-payment status the team chose is kept | integration: "Ready for pickup" | Kept; payment noted once, not on every run |
| Status propagates from the job's own records | integration: purchase orders | Partially Ordered → Received; On Hold kept |
| Organisation isolation | integration: org A run vs org B job | B untouched by A's run |
| Disconnected / turned-off automation shows a warning | integration: disabled org | Run returns `disabled`; sync status shows "Off" (`status: disabled`) |
| Concurrent runs | integration: two at once | One `ok`, one `busy` (lease) |
| Hand-set customer status set aside when the provider changes | unit: refund after "Paid" set by hand | Shows Unpaid, `superseded` set, gap line explains it, `payment_pending` flag back |
| Time passing is not a provider change | unit: unpaid/part-paid → overdue, sent → expired, new → open | Override stands |
| Older overrides (no history of what the systems said) | unit: legacy | Behave exactly as before |
| CRM-synced deal status can't be entered twice | `deals-sync-owned.spec.ts` | 400 with "change it in the CRM"; unchanged in the DB; native deals and `lostReason` still editable; other org 404 |
| Tasks close when their purpose is complete | existing `customer-automation.integration.spec.ts` (workflow E, passing) | Follow-up tasks close on payment, reply or quote decision |

## 3. Not covered here (needs a real provider or a running server)

| Check | How to do it |
|---|---|
| Hoops change appears in Haive | In the Hoops sandbox, complete a job linked to a Haive job. After the nightly sync (or Data sources → Sync now), within 15 min the job shows Done with a "Hoops (automatic)" history line |
| Square payment appears | Square sandbox payment with the quote number as reference → within ~1 min Overall Status moves and the chip tooltip says "Set automatically from Square" |
| Xero / Zoho Books / MYOB payment | Ledger sandbox payment → Customer automation → Sync now for that ledger → the job updates on the next run |
| Token expiry / reconnection | Revoke the provider token → sync status shows "Reconnect needed"; reconnect → the next hourly run (checkpoint + 1-day overlap) recovers missed records |
| Browser pages agree | Open Job Board, Customers board, Customer 360° and Reporting after one provider change and compare |
| Load | Job automation reads every non-voided job of an organisation every 15 min (capped by the existing 5,000-job board limit). Check its timing on the largest real organisation before enabling everywhere |
