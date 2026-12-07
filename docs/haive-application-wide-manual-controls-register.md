# Haive: manual controls register

Every control in Haive that lets a person change a business status or trigger a sync, what it is for, whether a
connected source can state the same thing, and what happens to it now. Branch `vasanthg`, 2026-12-07.

Legend for **Decision**: *Automatic* = the source now drives it and the control is no longer needed for normal work.
*Override* = kept as a labelled, audited exception. *Kept* = no source can state it, so it is the source.
*Blocked* = the edit is refused because a provider owns the value. *Optional* = background sync already runs; the
button only asks for it sooner.

| # | Page / control | API | Why it exists | Automatic source? | Decision | Who can use it | Audit / label |
|---|---|---|---|---|---|---|---|
| 1 | Customers → stage chip menus (Inquiry, Quote, Order, Payment, Email) | `PATCH /customers/:id/status` | Record a fact no system has (paid in cash, discussed by phone) | Yes, for most cases (CRM, Square, ledgers, mail) | **Override.** Now set aside automatically when the systems change materially; "Automatic" hands it back | owner, admin, manager | `customer_statuses.history` (who, when, what the systems said), AuditInterceptor, pencil marker, tooltip |
| 2 | Customers → Follow-up "Not needed" | same | Quieten chasing | Follow-up tasks | **Override.** Ignored while a follow-up task is open (unchanged) | owner, admin, manager | same |
| 3 | Customers → "Sync now" | `POST /customers/sync` | Pull CRMs now | Scheduled CRM sync | **Optional.** List refetches every 2 min | customers:edit | Sync log per source |
| 4 | SalesBoard → deal status / value / stage / dates (API only; no page edits them) | `PATCH /crm/deals/:id` | Native deals | CRM sync for synced deals | **Blocked** for synced deals (400, "change it in the CRM"); kept for native deals | owner, admin, manager | CRM activity log |
| 5 | SalesBoard → quote status / approval / amount | `PATCH /crm/quotes/:id` | Native quotes | CRM sync | **Blocked** for synced quotes (already) | owner, admin, manager | — |
| 6 | Deal Assignment → owner | `PATCH /crm/deals/:id/assign`, bulk | Map CRM owners to Haive users | Owner mappings | **Override** (`ownerAssignedManually`, sync respects it) | admin | `deal_assignment_history` with reason |
| 7 | Job → Active Clients | `PATCH /customer-jobs/:jobId/status` (`progress`) | Track job progress | **Hoops job state** | **Automatic** (Done / In progress) + manual for non-Hoops jobs | owner, admin, manager (job_board permission) | Job history "Hoops (automatic)", chip tooltip |
| 8 | Job → Overall Status | same (`payment`) | Payment and fulfilment stage | **Provider-confirmed payments** | **Automatic** for payment values; **Kept** for fulfilment values (Ready for pickup, In production, C&C, Review request, Credit); manual "Payment Received" still needs a proof file | owner, admin, manager (job_board permission) | Job history "Square (automatic)" etc., chip tooltip, `statusProofs` |
| 9 | Job → Purchasing | same (`purchasing`) | Buying status | **Job's POs** | **Automatic** for PO-derived values; **Kept** for On Hold, Backordered, BYO, Delivery Charges | owner, admin, manager (job_board permission) | Job history "Purchase orders (automatic)" |
| 10 | Job → Production, Order type, Artwork, Order Status, Prod ready | same | Production decisions | None connected | **Kept** | owner, admin, manager (job_board permission) | Job history |
| 11 | Job → void | `PATCH /customer-jobs/:jobId/void` | Cancel a job | Hoops void (if Hoops) | **Kept**. Hoops void adds a review note; voiding also stops POs and credits | owner, admin (checked in the service) | Reason required, history |
| 12 | Job → PO / shipment / credit / proof statuses | job entry endpoints | Record supplier, shipping and approval steps | No supplier, carrier or proof integration | **Kept** | owner, admin, manager (job_board permission) | Job history |
| 13 | Job → Xero invoice link | `PATCH /customer-jobs/:jobId` | Link a job to a Xero invoice | — | **Kept** (the status is then read live from Xero) | owner, admin, manager (job_board permission) | Job history |
| 14 | Royalty invoice → status (draft / invoiced / paid) | `PATCH /royalty/invoices/:id` | Royalty ledger | Ledgers / verified payments | **Kept** pending the owner's decision (changes royalty owed) | owner, admin, manager | — |
| 15 | Quote → record payment / void payment | `POST /crm/quotes/:id/payments`, `…/void` | Cash, cheque, bank transfer | None for those methods | **Kept** (it is the source); deduplicated against gateway payments | owner, admin, manager | Payment record |
| 16 | Remittances → verify / reject / confirm settlement / reopen | `POST /customer-automation/remittances/:id/actions/:action` | Remittance advice is not money | Ledger payment can confirm it | **Kept: required human verification** | owner, admin, manager | Remittance history |
| 17 | Unmatched gateway payments → assign | review modal | Payment matched nobody | Exact reference or email only | **Kept: required human review** (no guessing) | owner, admin, manager | — |
| 18 | Ledger "Sync now" (Xero / Zoho Books / MYOB) | `POST /customer-automation/sync/accounting/:provider` | Read now | Hourly sync | **Optional** | customers:edit | `accounting_sync_state` |
| 19 | Gmail "Sync now" | `POST /customer-automation/sync/gmail` | Read now | 15-min sync | **Optional** | customers:edit | `gmail` sync state |
| 20 | Job automation "Run now" / on-off | `POST /customer-automation/job-automation/run`, `PUT …/settings` | Admin control | 15-min + payment signal | **Optional** | owner, admin | `job_automation_state` |
| 21 | Follow-up automation on/off, run, opt-out | `/customer-automation/follow-up-automation/*` | Admin control | Hourly | **Optional** (opt-in feature) | owner, admin | `customer_followup_log` |
| 22 | Email Inbox → Sync | `POST /email-intelligence/sync` | Read now (with an AI cost preview) | 30-min sweep | **Optional** | email:view | — |
| 23 | Email Inbox → Mark replied / Unmark | `POST /email-intelligence/:id/mark-replied` | Reply sent where Haive can't see it | Sent-items refresh every 2 min | **Override** for replies outside the mailbox | email:edit | Response source "Marked as replied" |
| 24 | Email Inbox → follow-up done / dismiss / approve / send | `/email-intelligence/follow-ups/*` | Act on follow-ups | Sent-items refresh closes answered ones | **Kept** (sending is a human action) | email:edit | — |
| 25 | Email SLA → resolve | `POST /email-sla/records/:id/resolve` | Close an SLA record | Reply detection | **Override** | per permission | SLA record |
| 26 | Customer Growth → sync | `POST /customer-growth/sync` | Recompute now | Hourly scheduler | **Optional** | per permission | — |
| 27 | Data sources → Sync now | `POST /data-sources/:id/sync`, `POST /crm-integrations/:provider/sync` | Pull a CRM now | Scheduled per source (Hoops nightly) | **Optional** | owner, admin | Sync log |
| 28 | Cloud files → Sync | `POST …/connections/:id/sync` | Read now | 5-min sync | **Optional** | per permission | — |
| 29 | Work → Sync me / run | `POST /work/sync/me`, `/work-automation/sync/run` | Read now | 30-min sync | **Optional** | per permission | — |
| 30 | Tasks → tick done | `PATCH /customers/:id/tasks/:taskId` | Team's own tasks | Follow-up automation closes its own tasks | **Kept** for tasks people create | owner, admin, manager | Task record |
| 31 | Billing / sub-account status | admin endpoints | Platform administration | — | **Kept** (not business data from a provider) | platform admin | Admin audit |

Nothing was removed from the interface: no control was found that both duplicates a provider and is safe to remove
outright. Each duplicate is now either blocked (4, 5), driven automatically (7, 8, 9), or kept as an override that the
provider's newer fact supersedes (1).
