# Haive: application-wide automation, implementation

Branch `vasanthg`, 2026-12-07. Nothing committed, pushed or deployed. No production data was touched. Every change is
additive: no collection is renamed, no stored value is reinterpreted, and no existing endpoint changes its response
apart from new optional fields. The one deliberate behaviour change, refused edits on synced deals, is described in §2.

## 1. Hand-set customer stages give way when the connected systems change

**Problem.** A status set from the Customers board (StageMenu → `PATCH /customers/:id/status`) replaced the systems'
status for good. A refund, a new payment or a customer's reply did not show on the board until someone remembered to
hand the step back to "Automatic".

**Change.**
- `customer-workspace.service.ts` `setStatus()` now records `systemsSaid` with each choice: what the connected systems
  said for that step at that moment (`CustomerDirectoryService.automaticStatus()`, new, read-only).
- `customer-profile.builder.ts`: `overrideSuperseded()` (new, exported). When the systems now say something materially
  different from `systemsSaid`, the override is set aside. The step shows the systems' status and carries
  `superseded: { label, by, at, systemsSaid }`. A line is added to the customer's gaps ("Payment: your team's 'Paid' was
  set aside…"). Moves that only time causes are ignored: new↔open, sent↔expired, unpaid/part-paid↔overdue,
  emailed↔no-reply-yet. The Follow-up step is the team's own tasks and is never set aside.
- Overrides saved before this change have no `systemsSaid` and behave exactly as before.
- `Stage.manual.automaticStatus` (new, optional) gives the systems' value under an override.
- Frontend: `StageChip` tooltip explains a set-aside status, and `customersService.Stage` gained the optional fields.
  No layout change.

Audit: who set what and when was already kept (`customer_statuses.history`, AuditInterceptor). Only owner, admin and
manager can set a stage (unchanged).

## 2. CRM-synced deals: the sync's fields can't be edited in Haive

`crm/deals.service.ts`: `DEAL_SYNC_OWNED_FIELDS` (`name`, `dealStatus`, `monetaryValue`, `expectedClosingDate`,
`stageId`, `pipelineId`). `update()` returns 400 when one of them is sent for a deal with `externalId`. It checks scope
first, so another store's deal stays a 404. This mirrors the rule quotes already had. Native deals, `lostReason`, and
owner assignment (which has its own protected flow) are unchanged. No frontend page edits these fields. The API refused
nothing before, so a script that relied on editing a synced deal's status now gets a clear 400 instead of a change that
was lost silently at the next sync.

## 3. Job Board columns that keep themselves up to date

New: `customer-automation/job-automation.ts` (pure rules) and `job-automation.service.ts` (runner), registered in
`CustomerAutomationModule`.

| Column | Source | Rule |
|---|---|---|
| Active Clients (`progress`) | Hoops job on the job's transaction: `crm_deals.sourceData.jobs[]`, read exactly as `python-agent/hoops.transaction_fields` reads it | Completed → **Done** (replaces any value). In production → **In progress**, only into an empty column. Voided in Hoops → **a history note only**: voiding a Haive job also stops its POs and credits, so a person decides |
| Overall Status (`payment`) | Gateway/ledger transactions (Square, Xero, Zoho Books, MYOB) counted by the shared calculation for the job's quotation, same currency, each payment once | Full → **Payment Received**. Part → **Partially Paid**. Refunded → **Waiting Payment**. Only payment-type values are replaced (waiting payment / remittance, TBC remittance, part paid, 50%). Any other value (Ready for pickup, In production…) is kept and the payment is noted once. CRM-reported "paid" words and hand-recorded payments **never** move it: they still need proof attached by a person. "Part paid" is not applied when a verified remittance covers the rest |
| Purchasing (`purchasing`) | The job's own purchase orders | All received → Received. Some → Partially Received. All ordered → Ordered. Some → Partially Ordered. None yet → Need to Order (empty column only). On Hold, Some Backordered, BYO and Delivery Charges are never replaced |

How it behaves:
- **Edge-triggered.** `job.automation.<column> = { fact, applied, source, at }` remembers the provider fact last acted
  on. The same fact is never acted on twice, so a person who changes the column afterwards keeps their value until the
  source states something new. A new fact may replace the value the automation itself wrote (for example a refund
  after "Payment Received").
- **Never overwrites a concurrent edit.** Each write is filtered on the column's value as read.
- **Idempotent.** Re-runs, retries, two servers: a per-organisation lease in `job_automation_state`, and identical
  facts are skipped. Running twice adds no history line.
- **When it runs.** Every 15 minutes, and 15 s after any `PaymentEvents` signal (Square webhook, ledger sync, recorded
  payment), so card payments show on the board within seconds of the reconciliation.
- **Visible.** Every change is a job-history line by "Hoops (automatic)", "Square (automatic)" or
  "Purchase orders (automatic)". While the value is still the automatic one, the chip's tooltip says "Set automatically
  from Hoops on 2026-12-07" (`annotateAutomated` in `job-statuses.ts`, a new optional `sourceNote` on the chip).
- **Customer pages follow.** When Active Clients changes, the customer directory cache is invalidated, the same rule a
  manual change follows. The Customers board, 360° and reports then show it on the next read.
- **Organisation isolation.** Every query is scoped by `organizationId`, and the spec checks that a run for A never
  touches B.
- **Switch.** On by default. `PUT /customer-automation/job-automation/settings { enabled }` (owner/admin),
  `POST /customer-automation/job-automation/run` (owner/admin, throttled), `GET /customer-automation/job-automation`.
- **Sync status.** `GET /customer-automation/sync-status` lists "Job board automation" with mechanism, last success,
  last error and jobs looked at. The existing Customers sync-status panel renders it with no frontend change.

## 4. Already automated before this task (kept as is)

Square webhook + reconciliation, payment reconciliation bus, ledger sync (hourly, checkpointed), Gmail metadata sync,
Outlook sync and reply refresh, follow-up → Tasks (creates and closes tasks; opt-in), work-task sync and EOD, CRM sync
with draft invoices for newly approved quotes, and the derived-on-read customer directory. Details in the audit §1.

## 5. Human approval that stays, and why

| Step | Why a person is needed | Smallest workflow |
|---|---|---|
| Remittance → settled payment | Remittance advice is the customer's claim, not money received | Remittance list: verify (owner/admin/manager) → confirm settlement. Already in place |
| Unmatched gateway payment → customer | Assigning by a guess could credit the wrong customer | Review modal, exact match only. Already in place |
| Overall Status "Payment Received" set by hand | No provider proves it | Proof file required server-side. Unchanged; provider-confirmed payments now set it without proof |
| Voiding a job Hoops voided | Stops POs and credits | One history note per job; a person voids |
| Royalty invoice "paid" | Changes royalty owed | Unchanged, pending the owner's decision |
| Sending email / follow-ups | External communication | Draft → approve → send. Unchanged |

## 6. Files

Backend: `crm/deals.service.ts`, `customer-intelligence/customer-profile.builder.ts`,
`customer-intelligence/customer-directory.service.ts` (one method, one field passed through),
`customer-intelligence/customer-workspace.service.ts`, `customer-intelligence/job-statuses.ts`,
`customer-intelligence/customer-jobs.service.ts` (one line), `customer-automation/job-automation.ts` (new),
`customer-automation/job-automation.service.ts` (new), `customer-automation/customer-automation.module.ts`,
`customer-automation/customer-automation.controller.ts`, `customer-automation/sync-status.service.ts`.
Frontend: `services/customersService.ts`, `services/customerJobsService.ts`, `features/customers/StageChip.tsx`.
Tests: `customer-automation/application-wide-automation.unit.spec.ts`, `customer-automation/job-automation.integration.spec.ts`,
`crm/deals-sync-owned.spec.ts` (new); `customer-intelligence/customer-status.spec.ts` (one exact-shape expectation gains
the new optional field).

No migration. New collection: `job_automation_state` (one document per organisation). New optional fields:
`customer_jobs.automation`, `customer_statuses.stages.<step>.systemsSaid`.
