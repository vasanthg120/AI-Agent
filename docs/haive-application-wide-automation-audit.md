# Haive: application-wide automation audit

Branch `vasanthg`, 2026-12-07. Audited from the code on this branch (backend NestJS, python-agent, frontend). Nothing is
committed. "Verified with a real provider" means a change made in the live provider was seen in Haive. **None of the
providers below has been verified that way in this task.** Every test used records shaped exactly as the sync or the
webhook writes them, on a local MongoDB.

## 1. How data reaches Haive today

Haive mostly does not store "statuses" that must be kept in step. The Customers board, Customer 360°, dashboards and
reports are rebuilt from the raw provider collections on read: `CustomerDirectoryService.compute()` uses a 60-second
cache per organisation. So any record a sync or webhook writes shows up on every page without anyone acting. The real
consistency risks are the places where a person can type a status that a provider also holds.

| Source | What it writes | Mechanism | Freshness | Files |
|---|---|---|---|---|
| CRMs (Hoops, ProspectConnect, Gorilla Dash, Zoho CRM, Salesforce, Zapier/custom) | `crm_deals`, `crm_quotes`, `crm_contacts`, `crm_accounts`, CRM activity | python-agent APScheduler polling (`crm_mongo_sync.sync_all_due`); Zapier/custom push | Per-source interval; **Hoops: once a night** (Hoops' own API rule) | `python-agent/app/integrations/crm_mongo_sync.py`, `hoops.py` |
| Square | `square_payment_transactions` | Signed webhook (HMAC, `square_webhook_events.eventId` unique = dedup) + 30-min reconciliation | Seconds; 30 min worst case | `backend/src/square/*` |
| Payment reconciliation | quote payment summaries | `PaymentEvents` bus (debounced) + 30-min cron | Seconds | `customer-intelligence/payment-reconciliation.service.ts` |
| Xero / Zoho Books / MYOB | `accounting_payment_transactions`, `accounting_invoices` | Hourly incremental polling (modified-since checkpoint, overlap, page caps, lease, 429 handling) | ≤ 1 h | `customer-automation/accounting-payments.service.ts` |
| Outlook | `email_intelligence_items`, `email_sent_items` | 30-min mailbox sweep + 2-min reply refresh | 2–30 min | `email-intelligence/email-intelligence-sync.service.ts` |
| Gmail | customer mail metadata | 15-min polling, headers only | ≤ 15 min | `customer-automation/gmail-customer-sync.service.ts` |
| Cloud files | customer documents | 5-min sync | ≤ 5 min | `customer-intelligence/customer-cloud-sync.service.ts` |
| Work tasks (To-Do / EOD) | `work_tasks` | 30-min sync, idempotent by source record id; never overwrites a status a person set | ≤ 30 min | `work-automation/task-sync.service.ts` |
| Follow-up → Tasks | `customer_tasks` | Hourly, opt-in; closes tasks when the reason disappears | ≤ 1 h | `customer-automation/follow-up-automation.service.ts` |
| Remittance detection | `customer_remittances` | Hourly scan; **human verification required** | ≤ 1 h | `customer-automation/remittance.service.ts` |

## 2. Module by module

"Real provider verification": **No** in every row. See §1.

| Module (route) | Manual controls found | Automatic sources available | Already automated | Needed implementation | Cannot be automated, and why |
|---|---|---|---|---|---|
| Dashboard / Analytics (`/dashboard`) | Date/store filters only | `crm_deals`, quotes, payments | All figures derived on read | None | n/a |
| Customers + Customer 360° (`/customers`) | Six stage dropdowns (StageMenu → `PATCH /customers/:id/status`); "Sync now"; archive; edit contact | CRM, Square, ledgers, mail, tasks | Every stage derived on read; 360° tab; list refetch every 2 min | **Hand-set stages kept hiding newer provider facts forever.** Fixed (Implementation §1) | A team-only fact (paid in cash, spoken to by phone) has no provider. The dropdown stays as a labelled, audited override |
| Inquiries (`/inquiries` → Customers) | Same as Customers | CRM enquiries (Gorilla Dash, ProspectConnect) | Derived | None | n/a |
| SalesBoard (Customers tab) | Filters only in the UI. API: `PATCH /crm/deals/:id`, `PATCH /crm/quotes/:id` | CRM sync | Lists read synced records; quotes already refuse edits to sync-owned fields | **Deals accepted `dealStatus`/value/stage edits on CRM-synced deals, which the next sync silently overwrote.** Fixed (Implementation §2) | Native (Haive-created) deals have no provider. They stay editable |
| Job Board / Orders (Customers → Jobs) | 8 status dropdowns per job; void; POs, shipments, credits, proofs | Hoops job state on the transaction (`crm_deals.sourceData.jobs[]`); provider payments; the job's own POs | Nothing. Every column was by hand | **Active Clients ← Hoops, Overall Status ← provider-confirmed payments, Purchasing ← POs.** Implemented (Implementation §3) | Production method, order type, artwork, order status, prod-ready: no connected system states them. "Delivered": Hoops reports *completed*, not delivered, and no carrier integration exists. Voiding: also stops POs/credits, so it stays a human decision (Hoops voids are flagged in the job history) |
| Invoices (royalty invoices) | `PATCH /royalty/invoices/:id` incl. `invoiceStatus`; void | Draft invoices created by the CRM sync when a quote is approved; ledgers | Draft creation automatic; customer balances use verified payments | Not changed (see last column) | `invoiceStatus` drives the franchise royalty ledger (`Quote.paidAmount`). Flipping it automatically changes royalty owed. That needs the owner's sign-off first, so it is listed as a candidate, not done |
| Payments (quote payments) | `POST /crm/quotes/:id/payments`, void | Square, ledgers | Gateway payments matched and counted once; refunds and currency handled | None | Cash, cheque and bank transfers have no provider feed. Recording them by hand is the source |
| Remittances (Customer panel) | Create, attach evidence, verify, reject, confirm settlement | Remittance emails (detected), ledgers | Detection, matching suggestions | None | Remittance advice is not proof of money received. **Human verification stays** (Implementation §5) |
| Unmatched gateway payments | Review modal (assign) | Square | Matched by exact reference or email only | None | Assigning by a guess is forbidden. Human review stays |
| Purchase Orders (Customers tab + job POs) | PO status per entry | None external (no supplier integration) | n/a | Job **Purchasing** column now follows the POs (no double entry) | PO statuses themselves: no supplier system connected |
| Stock / Catalog | Product and decoration CRUD | None | n/a | None | Haive-native catalog |
| Schedule (Customers tab) | View | Job due / in-hands dates | Derived | None | n/a |
| Tasks & Follow-ups | Tick done; follow-up opt-out; growth "sync" | Follow-up plan, work-task adapters | Follow-up tasks created and closed automatically (opt-in); work tasks idempotent | None | Tasks a person creates are theirs to tick |
| Email Inbox (`/email-intelligence`) | "Sync", "Mark replied / unmark", follow-up done / dismiss, approve / send | Outlook, Gmail | 30-min sweep + 2-min reply refresh; Sync button is optional | None | "Mark replied" covers replies Haive cannot see (phone, another mailbox). Sending stays human-approved |
| Gmail / Outlook integrations (Settings) | Connect, reconnect, handler | OAuth | Token refresh; `needs_reauth` surfaced | None | Reconnecting needs the person's consent |
| Finance AI (`/finance`) | AI questions | Ledgers, payments | Reads synced data | None | n/a |
| Reporting (`/reporting`) | Filters, exports | Derived | All derived | None | n/a |
| EOD Report / Team Work (`/eod`, `/team-work`) | Run now, hierarchy | Work tasks | 10-min EOD tick, 30-min task sync | None | n/a |
| Integrations / Data sources (Settings) | Per-source "Sync now", mapping | Providers | Scheduled syncs; status per source | Job automation added to the Customers sync-status view | n/a |

## 3. Findings fixed in this task

1. **Hand-set customer stages never expired.** For example, Payment set to *Paid* by hand stayed *Paid* after a
   Square refund. Overrides now record what the systems said when they were set. When the systems later say something
   materially different, the newer fact is shown and the override is marked "set aside". Changes caused only by time
   passing (unpaid → overdue, new → open, sent → expired) don't count.
2. **CRM-synced deals were editable on fields the sync owns.** The edit was silently lost on the next sync, so the
   status was entered twice and then disagreed between pages. The edit is now refused with a message saying where to
   change it.
3. **The Job Board was 100% manual** although Hoops states the job's state, Square and the ledgers state the payment, and
   the job's own POs state its purchasing. These three columns now update themselves.

## 4. Source precedence (who wins)

| Field | Authoritative source | Then | Conflict rule |
|---|---|---|---|
| Deal status / value / stage (synced deal) | CRM | — | Haive refuses edits; change it in the CRM |
| Quote status / approval / amount (synced quote) | CRM | — | Already refused |
| Money received on a quotation | Gateway / ledger transactions (verified) | Verified remittance or recorded payment | CRM "paid" words are shown as *reported*, never proof (`quote-payment-status.ts`) |
| Customer stage chips | Derived from the above | Team override | Override stands until the systems change materially, then is set aside and explained |
| Job Active Clients | Hoops job (completed) | Team | Completed in Hoops wins over anything. "In production" only fills an empty column. A later human change is kept until Hoops states something new |
| Job Overall Status (payment part) | Provider-confirmed payments | Team with proof | Only payment-type values are replaced. "Ready for pickup", "In production" etc. are kept and the payment is noted once |
| Job Purchasing | The job's POs | Team | On Hold, Backordered, BYO, Delivery Charges are kept |

## 5. Gaps that remain (not implemented, with reason)

| Gap | Why it's not done | What it would need |
|---|---|---|
| Hoops changes take up to a night | Hoops allows one API read a night | Hoops webhooks, if Hoops offers them for this account |
| CRM sync completion doesn't push to the browser | python-agent writes Mongo directly | A callback to the backend after `sync_source`, then a socket event |
| Xero / Zoho Books / MYOB webhooks | Not wired; polling is hourly | Webhook endpoints + signature keys per provider |
| Delivery status | Hoops reports completion only; no carrier integration | A carrier/shipping integration |
| Royalty invoice auto-"paid" | Changes royalty owed | Owner sign-off, then a rule on verified payments |
| Real-provider verification | No sandbox credentials were used in this task | Run the checklist in the test report against each provider's sandbox |
