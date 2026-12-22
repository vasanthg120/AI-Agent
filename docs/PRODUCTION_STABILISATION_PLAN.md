# HaiVE AI Agent: production stabilisation plan

Status as of 2026-12-18. This plan covers the production stabilisation brief (Phase 1, the ten P0 fixes, and Phases 2–6). It says what was found in the code, what was changed, and what is still open. The detailed record of each fix is in [BUG_FIX_TRACKER.md](BUG_FIX_TRACKER.md). Test results are in [TESTING_AND_QA_REPORT.md](TESTING_AND_QA_REPORT.md).

**Implemented** means the code was written and its own tests pass locally. **Verified** means the change was also checked against a real dependency (real MongoDB, a second process, or the Python AI service). Nothing here has been deployed or checked in production.

## How the work was done

- The brief's assessment was checked against the source before each fix. Where it was wrong or out of date, the existing code was kept. For example, the email audience and the call-context rules already existed in part, and the fixes built on them.
- Every P0 fix began with a test that reproduced the problem (real MongoDB where data is involved), then the fix, then the module's full suite.
- No module was rewritten. Shared rules were moved into one place each, and every caller now uses it:
  - Finance: [finance-calculations.ts](../backend/src/finance/finance-calculations.ts) and [quote-costing.ts](../backend/src/finance/quote-costing.ts).
  - Email statuses: [email-response-state.ts](../backend/src/email-intelligence/email-response-state.ts).
  - Knowledge audiences: [knowledge-access.ts](../backend/src/business-knowledge/knowledge-access.ts) in the backend, and `app/rag/knowledge_access.py` in Python.
  - Live call parts: [session-queue.ts](../backend/src/call-copilot/session-queue.ts).
- Work by other people was going on in the same tree at the same time (branding, admin, billing admin, assistant, notifications). None of it was changed or reverted.

## Phase 1: P0 fixes

| # | Issue | Status | Notes |
|---|---|---|---|
| 3.1 | Live call audio integrity | Implemented and verified (real Mongo, two-server tests) | Parts are numbered, saved once and processed in order. A call ends once. Reconnect picks up the same call. Calls left behind are finished from the saved audio. A new browser client resends unsaved parts. |
| 3.2 | Call context uses the exact customer | Implemented and verified | Only the picked deal or contact, checked against the business. A wrong or deleted one is said on the call, never swapped for another. |
| 3.3 | Business Knowledge audiences | Implemented and verified | Five audiences, filtered in the search query before anything reaches the model. The business profile is split into an internal half and a customer half. |
| 3.4 | Email action statuses and SLA | Implemented and verified | Seven statuses come from one function. Escalated outranks "draft available". There is a response-time clock, an overdue filter and a one-time escalation. |
| 3.5 | Email sync completeness | Implemented and verified (10,000-message test) | Oldest-first paging with a stored checkpoint, resumable and idempotent. There is no silent cap. Emails that could not be stored are kept visible with a retry. |
| 3.6 | Finance totals | Implemented and verified | Amounts are per currency and never added across currencies. Part payments, credit notes and repeat uploads are handled. Conversion uses only rates the organisation entered, and shows their source and date. |
| 3.7 | Overdue computed correctly | Implemented and verified | Worked out from the due date, what is still owed and the status, on the organisation's own calendar day. The same rule applies in the filter, list, dashboard and export. |
| 3.8 | Vendor profitability | Implemented and verified | One costing calculation. One counted quote per deal (the agreed revision). Incomplete costs show no profit and stay out of totals. Zero cost is never shown as a 100% margin. |
| 3.9 | Finance files served safely | Implemented and tested | The content type comes from the extension, never from the upload's claim. The file name is header-safe and the response ends on read errors. |
| 3.10 | Central AI credit metering | Implemented (audit and fixes); two decisions open | Every backend-to-AI call holds credits first and is charged once. Two exceptions are documented in [AI_USAGE_AND_CREDIT_ARCHITECTURE.md](AI_USAGE_AND_CREDIT_ARCHITECTURE.md). |

The frontends for 3.1, 3.4, 3.5, 3.6, 3.7 and 3.8 were updated to match. For example, a call shows when it is offline and which audio is missing. Finance shows amounts per currency, an Overdue figure and payment recording. Email has a "Show" filter for escalated and overdue mail.

## Phase 2: module improvements

The P0 work covered most of the module-level items for Call Copilot, Email, Finance, Vendor Profitability and Business Knowledge. No other Phase 2 module work was done in this pass.

## Phase 3: AI architecture

- **Already in place, and used without change:**
  - one Anthropic client;
  - model-tier routing (`python-agent/app/agent/router.py`);
  - the governance catalog (backend and Python are kept identical by contract tests);
  - the Action Center (`backend/src/intelligence/actions.service.ts`), where every action runs only after a person approves it.
- **Fixed:** two Python tools (`business_insights`, `call_reviews`) had no governance classification, so a contract test failed. They are now classified as internal and read-only on both sides.
- **Not done in this pass:** versioned prompts and an evaluation harness for prompts.

## Phase 4: missing features

| Feature | Status |
|---|---|
| Margin alerts (agreed quotations under 5% or at a loss) | **Implemented.** A new finding for the finance agent. It reads Vendor Profitability's own calculation and is shown only to people who may open Vendor Profitability. |
| Overdue vendor bill alerts | **Implemented.** A new finding, using the Finance dashboard's own rules. It is shown only to people who may open Finance. |
| Invoice-to-quote matching | **Implemented as suggestions.** It matches the PO number, a quotation number the bill mentions, or the vendor's other bills. A person confirms each link; nothing is linked automatically. |
| Gmail / Zoho Mail | **Existing modules** (`backend/src/gmail`, `backend/src/zoho-mail`, Python `gmail_tool.py`, `zoho_mail_tool.py`). Not re-verified in this pass. |
| Xero / Zoho Books (and MYOB) | **Existing connection modules** (`backend/src/xero`, `zohobooks`, `myob`: OAuth connect and status). Not re-verified. No live credentials were available, so nothing about them was tested end to end. |
| Google Drive / OneDrive | **Existing** (`backend/src/cloud-files`). SharePoint as a separate source was not found. Not re-verified. |
| Unified timeline | **Existing** (`backend/src/timeline`). Not re-verified. |
| Customer health / churn signals | Partly existing (`customer_at_risk` finding, `customer-intelligence` module). Not extended. |
| Manager approvals for AI actions | Existing (Action Center). Not changed. |
| Daily summaries | Existing daily briefing and end-of-day reports (`assistant`, `work-automation`). |
| Unanswered customer questions | **Existing, for calls**: the call review flags questions left unanswered (`call-copilot/call-performance.ts`). Not built for email. |
| Speaker diarisation | **Existing for uploaded recordings** (speaker per turn, `call-copilot-upload.service.ts`). **Not for live calls.** |
| OCR of scanned bills | **Existing by design**: images are read by the vision model (`python-agent/app/routes/finance.py`); there is no separate OCR library. |
| Call-to-task | **Partly existing**: a weak call suggests a coaching task, which runs after approval in the Action Center. Tasks for what was promised to the customer on the call are **not built**. |
| Customer merge/split | **Partly existing**: customer records are merged by key during sync (`customer-intelligence/customer-directory.service.ts`). A person-driven merge or split was not found. |
| Shared inbox, email assignment, scheduled send, Ask Finance, bank reconciliation, vendor scorecards, knowledge expiry and conflicts, unified tasks, calendar, weekly summaries, blocker alerts | **Not found and not implemented.** A keyword search of the backend (2026-12-22) found no equivalent. |

## Phase 5: UI/UX

Changes were limited to the screens touched by the fixes, in the existing design system. No figure is invented: where a value is unknown, the screen says so (for example "no profit yet: vendor costs missing", "(no currency)", "N+ emails").

## Phase 6: enterprise readiness

- **Tenant isolation:** every new query is scoped to the organisation, and tests cover reads across organisations (knowledge, finance quote links and suggestions).
- **Access:**
  - Margin and vendor-bill findings are hidden from people who have only Revenue & Analytics access. This is enforced in the database query, in the chat context and in the Python chat tool.
  - Business Knowledge restrictions are enforced in the search query, not in the prompt.
- **CI:**
  - The frontend unit tests now run before the frontend build.
  - The knowledge-audience and mailbox-paging tests have joined the Python security job.
- **Migrations:** only additive changes; see [DATABASE_MIGRATIONS.md](DATABASE_MIGRATIONS.md).
- **Not done:**
  - load and performance testing;
  - an AI output evaluation suite;
  - a staging deployment;
  - a review of the duplicate or unused workflows the brief mentions. Only two workflows exist (`deploy.yml`, `security.yml`); both are in use and neither was removed.

## Decisions needed from the business

1. **Call Copilot metering.** Live and uploaded call analysis is charged only when `CALL_COPILOT_USAGE_METERING=true`. The flag existed before this work and is off by default. While it is off, call analysis is free to the customer and paid by HaiVE.
2. **Voice (speech-to-text and text-to-speech).** Usage is recorded but not charged.
3. **Business profile indexing (embeddings).** Not charged. The cost is small and there is no model call.
4. **Exchange rates.** Only rates the organisation enters are used. Should HaiVE offer a rate feed? This would need a provider and a contract.

See [DEPLOYMENT_READINESS.md](DEPLOYMENT_READINESS.md) for what must happen before release.
