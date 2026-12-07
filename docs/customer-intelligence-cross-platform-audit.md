# Customer Intelligence: cross-platform audit

Scope: how customer interactions and transactions from Hoops CRM (Sales Board, Job Board, Payment Invoice / Remittance), Square, Gmail, Outlook, Xero, Zoho Books and MYOB reach one customer profile in Haive.
Date: 2026-12-07. Branch: `vasanthg` (uncommitted working tree; nothing committed, pushed or deployed).

## Status key

| Status | Meaning |
|---|---|
| VERIFIED | Proven end to end against the real provider. **Nothing in this audit is VERIFIED**: no live provider credentials were used. |
| IMPLEMENTED | Code exists and passes automated tests against a real MongoDB, with the provider's HTTP stubbed. Still needs production verification. |
| PARTIAL | Some of the workflow exists; the gaps are listed. |
| MISSING | Not built. |
| BLOCKED | Cannot be built or verified without something outside the code: credentials, a provider feature, or an admin decision. |

## 1. What existed before this task

| Area | Existing implementation | State found |
|---|---|---|
| Unified customer | `CustomerDirectoryService` builds customers when they are read, from `crm_deals`, `crm_quotes`, `crm_contacts`, `royalty_invoices`, `crm_quote_payments`, `square_payment_transactions` and the mailbox collections. It clusters records by normalised email and phone, scoped to one organisation, and never merges ambiguous identities. | Working, with tests |
| Search | Name, email, phone, quotation number and invoice number (haystack / `searchIdentities`) | Working |
| Payment calculation | One shared function, `summarizeQuotePayment` (verified vs recorded vs CRM-reported; de-duplicates by reference, or by amount within 2 days) | Working |
| Square | Webhooks (signature verified) plus 30-minute polling and reconciliation; exact-reference linking; unmatched queue | Working, with tests |
| Hoops | Nightly polling within the Hoops API rules (one request at a time, 429 retries). Hoops has no webhooks. `deal.sourceData.invoice {totalAmount, balance}` was stored but **not used** | PARTIAL |
| Sales Board / Job Board | Haive's own Hoops-parity boards: `quote.paymentInvoiceStatus`; Job Board `statuses.payment` with `tbc_remittance_received` / `waiting_remittance` and a required proof file | Working as statuses only. No remittance verification workflow. |
| Outlook | Mailbox polling into the email-intelligence collections; feeds customer summaries and the timeline | Working |
| Gmail | OAuth connection and send per user; the python-agent reads mail for the AI. Customer mail was **not** fed into the customer profile. | PARTIAL |
| Xero / Zoho Books / MYOB | OAuth connections with token refresh (`IntegrationsService.refreshOAuthToken`, marks `needs_reauth`); per-provider services | Connections only. **No payments or invoices reached the customer profile.** |
| Follow-up plan | `Customer360Service` computes a plan from the mail actually sent and received | Shown only; **not turned into Tasks** |
| Sync visibility | None per source | MISSING |

## 2. Gaps found and what was done

| # | Gap | Outcome | Status |
|---|---|---|---|
| G1 | Xero / Zoho Books / MYOB customer payments and invoices not synced | New hourly ledger sync (`accounting-payments.service.ts`) and a new payment-source adapter | IMPLEMENTED |
| G2 | The same payment recorded in Square and in a ledger would be counted twice | `dropLedgerDuplicates`: the gateway (Square) copy wins; the ledger copy is dropped; the invoice reference is carried over | IMPLEMENTED |
| G3 | Hoops invoice balance ignored | `crmInvoiceStatedPaid` (total − balance) is passed as CRM-reported money: shown, never counted as verified | IMPLEMENTED |
| G4 | No remittance workflow | Detection, evidence, verification, rejection, settlement (`remittance.service.ts`) | IMPLEMENTED |
| G5 | Gmail customer mail not in the profile | Metadata-only Gmail sync (`gmail-customer-sync.service.ts`) feeding summaries and the timeline | IMPLEMENTED |
| G6 | Follow-up plan not acted on | Plan → Tasks automation, **off by default**, never sends anything | IMPLEMENTED |
| G7 | No view of how fresh each source is | `GET /customer-automation/sync-status` plus a "Connected sources" table | IMPLEMENTED |
| G8 | Hoops real-time updates | Hoops offers no webhooks; nightly polling stays | BLOCKED (provider) |
| G9 | Hoops remittance attachments via API | No documented Hoops endpoint; staff can attach the file or a provider reference by hand | BLOCKED (provider) |
| G10 | Live verification of every provider | Needs sandbox or production credentials and an admin | BLOCKED (credentials) |

## 3. Provider-by-provider

| Provider | How data reaches Haive | Webhook verification | Polling / reconciliation | Status |
|---|---|---|---|---|
| Hoops CRM | Nightly polling (existing) | n/a: Hoops has no webhooks | Nightly window; invoice balance now used as CRM-reported | IMPLEMENTED (balance); polling pre-existing |
| Sales Board | Haive's own records (written directly) | n/a | Remittance detection every hour at :35 | IMPLEMENTED |
| Job Board | Haive's own records | n/a | `tbc_remittance_received` plus the proof file become a remittance with evidence | IMPLEMENTED |
| Square | Webhook plus re-check | Signature verified (existing) | Every 30 min (existing) | Pre-existing; not re-verified live |
| Xero | Polling, hourly at :15 | n/a (Xero webhooks not used) | `If-Modified-Since`, 1-day overlap, first run 180 days | IMPLEMENTED |
| Zoho Books | Polling, hourly | n/a | Date window ≥ 45 days, base-currency amounts | IMPLEMENTED |
| MYOB | Polling, hourly | n/a | OData `LastModified` filter | IMPLEMENTED |
| Outlook | Polling (existing) | n/a | Existing schedule | Pre-existing |
| Gmail | Polling every 15 min, headers only | n/a (Gmail push not used) | `after:` checkpoint, 1-hour overlap, first run 60 days, max 300 messages per run | IMPLEMENTED |

No source is described as real time unless it actually uses a webhook (Square only). Delivery and open tracking is not claimed for any provider.

## 4. Matching rules (unchanged principles)

- Every query and write is scoped by `organizationId`. Customers are never merged across organisations.
- Ledger payments join a customer through the contact's email (normalised by the same `emailKey` the directory uses) or through an exact invoice or quote number. Ambiguous matches are left unmatched and are not guessed.
- Gmail messages are stored only when the counterpart address is already a known customer key in that organisation.

## 5. Payment and remittance correctness

- A remittance advice, screenshot or Job Board status **does not count as payment**. It is counted only when:
  1. an owner, admin or manager verifies it, and all required details are present (quotation link, amount, date, reference, evidence, matching currency). Verifying records the payment through the existing `QuotePaymentsService.recordPayment`; or
  2. a connected source (Square, Xero, Zoho Books, MYOB) shows a matching payment. The remittance is then marked paid with no new record, so nothing is double counted.
- Rejecting a verified remittance voids the payment it recorded.
- Ledger-vs-gateway duplicates are dropped by shared reference or by the same currency and amount within 2 days. Ledger-vs-ledger records are never compared, and a gateway payment is never dropped.
- Known risk: two genuinely separate payments with the same amount within 2 days (one in Square, one only in the ledger) would be collapsed into one. This is the same rule the existing recorded-vs-gateway de-duplication already uses.

## 6. Outbound communication

Nothing new sends email, SMS or WhatsApp. The follow-up automation creates internal Tasks only, and stays off until an owner or admin turns it on.
