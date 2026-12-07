# Customer 360° automation: audit, gap analysis and Phase 1 implementation

Branch `vasanthg`, 2026-12-07. Nothing committed. All changes are additive; existing user edits in
`customer-directory.service.ts`, `CustomerPanel.tsx` and `CustomersPage.tsx` were kept.

## 1. How the existing engine works (verified in code, not assumed)

The Customers page does not store a customer profile that has to be "synced". `CustomerDirectoryService.compute()`
rebuilds every customer of an organization from the raw collections (`crm_deals`, `crm_quotes`, `crm_contacts`,
`royalty_invoices`, `crm_quote_payments`, `square_payment_transactions`, mailbox collections, tasks). It
clusters them by normalized email and phone (`customer-matching.ts`) and caches the result for 60 seconds per
organization. So any record a sync, webhook or poller writes shows up on the next read without anyone acting.
The design is idempotent by construction, because figures are re-derived and never incremented.

| Path | Mechanism | Status |
|---|---|---|
| CRM (Hoops, ProspectConnect, …) → `crm_*` | python-agent APScheduler `crm_mongo_sync` every `crm_mongo_sync_interval_minutes` | Working (polling) |
| Square → `square_payment_transactions` | Signed webhook `/square/webhooks/:org` (HMAC check, `square_webhook_events` unique `eventId` = dedup) + 30-min reconciliation cron | Working (webhook + safety net) |
| Payment change → quotes | `PaymentEvents` in-process bus → `PaymentReconciliationService` (debounced 3 s, single run per org, signature-compare writes) + 30-min cron → socket `gateway-payment-updated` | Working |
| Outlook mail → `email_intelligence_items`, `email_sent_items` | Mailbox sync + 2-min reply-refresh cron | Working (polling) |
| Gmail | `gmail` module exists, but does not feed the mailbox collections the profile reads | Missing |
| Xero / MYOB / Zoho Books payments | OAuth connect only; no invoices or payments stored (`payment-sources.ts` says so) | Missing |

## 2. Feature matrix

| Feature | Already implemented | Partially | Missing | Action this phase |
|---|---|---|---|---|
| Auto customer detection from CRM | ✔ derived on read; 60 s cache | | | Customers list now refetches every 2 min while visible |
| Duplicate prevention / no cross-org merge | ✔ key clustering, per-org queries; look-alikes listed as `possibleDuplicates`, never merged | | | Covered by new isolation test |
| Payment calculation (partial, multiple, refund, failed, duplicate, currency) | ✔ `quote-payment-status.ts` (single calculation) | | | Reused as is |
| Paid % / outstanding % | | figures existed, no percentages | | **Added** `paymentProgress()` |
| Unmatched payments | ✔ `unmatchedGatewayPayments` + review modal | | | Unchanged |
| Overdue days in risk | | overdue amount only | | **Added** per-invoice overdue days |
| Email counts, unanswered, reply speed | ✔ | | | Reused |
| Follow-up counting per thread / per quotation | | | ✔ | **Added** `communicationIntelligence()` |
| Email delivery status / opens | | | ✔ provider sync doesn't report it | Shown honestly as "not tracked" |
| Quotation status (sent/accepted/rejected/expired) | ✔ CRM status + expiry calculation | | | Reused |
| Quotation ↔ email link | | | ✔ | **Added** (quote number in subject, marked *inferred*) |
| Follow-up schedule with suppression | | SLA-breach reminders for emails only | quotation/payment plan | **Added** `followUpPlan()` (plan only, never sends) |
| Follow-up policy (interval, max) | | | ✔ | **Added** to existing intelligence settings |
| Lifecycle journey, flexible paths | | stage chips (6 steps) | full journey | **Added** `lifecycle()` |
| Health score, 7 dimensions, weights | ✔ | | | Unchanged |
| Score history | ✔ daily snapshots | no "why it changed" | | **Added** `explainHealthChange()` |
| Next best actions with evidence | ✔ rules + AI | | | Shown in UI |
| Customer 360° UI | backend endpoint existed | **no frontend used it** | | **Added** 360° tab |
| Source / calculated / inferred labels | | | ✔ | **Added** on every section |
| Normalized event log (`customer.created`, …) | | `PaymentEvents` only | ✔ | Deferred, see §4 |
| Outbound auto-sending | n/a | drafts need approval | | Unchanged: nothing sends automatically |

## 3. What was implemented

Backend:
- `customer-intelligence/customer-lifecycle.ts` (new, pure): `paymentProgress`, `paymentIntelligence`,
  `communicationIntelligence`, `followUpPlan`, `lifecycle`, `explainHealthChange`.
- `customer-360.service.ts`: `profile()` returns new fields `paymentIntelligence`, `communication`,
  `followUpPlan`, `lifecycle`, `healthChange`. It runs no new collection scan, makes no AI call and sends nothing.
- `customer-360.ts` + controller DTO: settings gain `followUpAfterDays` (3), `maxFollowUps` (3),
  `paymentReminderEveryDays` (7) and `maxPaymentReminders` (3), each range-limited.
- `customer-directory.service.ts`: `CustomerEmail.conversationId` (optional).

Frontend:
- `services/customer360Service.ts`, `features/customers/panel/Customer360Tab.tsx` + `customer360.module.css`.
- `CustomerPanel.tsx`: new "360°" tab. `IntelligenceTab.tsx` (Customer Growth) is untouched.
- `CustomersPage.tsx`: list refetches every 2 min while visible.

No database migration is needed. No new collections. The snapshots collection gains no new fields.

### Payment examples (from the tests, using the real `summarizeQuotePayment`)

| Payments on a $100 quotation | Paid | Outstanding | Paid % | Status |
|---|---:|---:|---:|---|
| $30 | 30 | 70 | 30 | Partially Paid |
| $30 + $20 | 50 | 50 | 50 | Partially Paid |
| $30 + $20 + $50 | 100 | 0 | 100 | Paid |
| $120 | 120 | 0 (overpaid by 20) | 120 | Overpaid |
| $50, $20 refunded | 30 | 70 | 30 | Partially Paid |
| failed / cancelled / pending | 0 | 100 | 0 | Unpaid |
| same webhook twice | 30 | 70 | 30 | counted once |
| + €50 | 30 | 70 | 30 | other currency not added |

## 4. Still incomplete: next phases

1. **Xero / Zoho Books / MYOB payments**: needs an invoice + payment sync into a collection, then one
   `PaymentSourceAdapter` in `payment-sources.ts`. Requires Xero app credentials and a connected tenant.
2. **Gmail mailbox sync** into `email_intelligence_items` / `email_sent_items`. Requires Gmail OAuth scopes.
3. **Delivery / bounce tracking**: Outlook/Gmail sync does not report delivery. Bounce (NDR) detection would need
   parsing of postmaster messages.
4. **Push for CRM sync completions**: python-agent writes directly to Mongo. A callback to the backend after
   `sync_source` would allow a socket push instead of the 2-min refetch.
5. **Normalized event log** (`customer_events` with unique `(organizationId, source, sourceEventId)`): only worth it
   once there are several webhook providers. Today's derived-state design already prevents double counting.
6. **Background health snapshots**: snapshots are written when a profile is opened, not for every customer daily.
7. **Persisting the follow-up plan as Tasks**: left off on purpose, so the Tasks tab isn't flooded. The plan is
   computed live. If wanted, add an org-level opt-in, idempotent on the plan `key`.
8. **Outbound automatic sending**: not built. It would need an org-level opt-in, approved templates, send limits and opt-out.

## 5. Verification

- Backend: `customer-lifecycle.spec.ts` 38/38. `customer-360.spec.ts` 19/19, including a new end-to-end
  profile test on Mongo covering org isolation and the health-change explanation.
- Backend regression: all customer-intelligence, customer-growth, square and email-intelligence suites pass:
  38 suites, 511 tests, run on a throwaway database that was dropped afterwards.
- Frontend: `customer360Tab.test.tsx` 6/6. Full suite: 203/203 tests. One file fails to parse:
  `growth/customerGrowth.test.tsx` has a stray `.` on line 7, a pre-existing uncommitted edit that was not touched.
- `tsc --noEmit` clean for the backend and for the frontend (apart from that same stray `.`). `vite build` passes.
- Not verified: real Square/Outlook traffic end to end. The tests use mocked records and a real local MongoDB.
