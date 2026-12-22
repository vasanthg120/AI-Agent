# Database changes: stabilisation work (2026-12)

Every change is **additive**. No field was removed or renamed, no document is rewritten by a migration, and no production data is deleted. Records written before these changes keep working: each new field has a meaning when it is missing. MongoDB needs no migration script; the indexes are created by Mongoose (`autoIndex`) or by the services' `onModuleInit`.

## New collections

| Collection | Purpose | Indexes |
|---|---|---|
| `email_sync_checkpoints` | Where each mailbox's sync has got to (a cursor, `moreToRead`, emails that could not be stored) | Unique `{userId, mailboxEmail}`; partial `{moreToRead, updatedAt}` where `moreToRead: true` |
| `finance_exchange_rates` | Exchange rates an organisation entered, with their date and source | Unique `{organizationId, fromCurrency, toCurrency, asOf}` |

## New fields

| Collection | Fields | When missing |
|---|---|---|
| `finance_documents` | `documentKind` (`invoice` / `credit_note`), `amountPaid`, `amountCredited`, `payments[]` (kind, amount, paidOn, method, reference, reversesPaymentId, idempotencyKey), `correctedFields[]`, `duplicateDismissed` | Treated as an invoice. What is paid comes from the stored status, as before. |
| `email_intelligence_items` | `slaDueAt`, `slaEscalatedAt` (plus the virtuals `actionStatus` and `overdue`, not stored) | No response-time clock until the item is next processed |
| `email_sync_jobs` | `heartbeatAt`, `pagesRead`, `coveredThrough` | An older job with no heartbeat is treated as crashed after the timeout |
| `call_sessions` | Per part `transcription`, `analyzed`; `contextRefs`, `contextError`, `lastPartAt`, `finalizingAt`, `missingParts[]`, `summaryError` | Older calls are complete and are never picked up by recovery (it only reads `status: 'active'` with an old `lastPartAt`) |
| `business_knowledge_documents` | `audience` (default `internal`), department for `department_restricted` | **Internal.** The safe default: existing documents are not quoted to customers until someone marks them. |
| `business_profiles` | `audienceSyncedAt` | Picked up by the hourly `business_profile_sync` job, which sends the split profile to the AI service |

`call_sessions` also has a new index: a partial index `{status, lastPartAt}` where `status: 'active'`.

## New scheduled jobs

| Job | Schedule | What it does |
|---|---|---|
| `call-recovery` | every 5 minutes | Finishes live calls whose browser stopped sending, from the audio that was saved |
| `email_sync_continue` | every 5 minutes | Continues mailboxes that still have mail to read |
| `business_profile_sync` | hourly at :20 | Sends profiles saved before the audience split, or while the AI service was down |

All three report failures through `@ReportsJobFailures`.

## Behaviour change worth announcing

Existing Business Knowledge documents become **internal** after deployment. Customer emails will not quote them until an owner or admin marks the documents as customer-facing or public. This is deliberate: the brief requires that internal knowledge never reach customers.

## Rollback

The code can be rolled back without touching data. The older code ignores the new fields and collections. Payments recorded after deployment are kept in `payments[]` and `amountPaid`; the older code reads only `paymentStatus`, which stays in step with them.
