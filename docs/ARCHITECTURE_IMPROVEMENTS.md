# Architecture improvements (2026-12)

The stabilisation work did not add a second implementation of anything. Where the same rule was worked out in several places, it was moved into one module, and every caller now reads that module.

## One rule, one place

| Rule | Module | Read by |
|---|---|---|
| What a vendor document is worth, what is paid and owed, whether it is overdue (on the organisation's own day) | [finance-calculations.ts](../backend/src/finance/finance-calculations.ts) (`balanceOf`, `effectiveStatus`, and the same rule as a Mongo expression in `effectiveStatusExpr`) | Finance dashboard, list filters, export, AI summary, Vendor Profitability, the finance agent's overdue-bill finding |
| Whether two uploads are the same bill | `findDuplicates` and [finance-duplicates.ts](../backend/src/finance/finance-duplicates.ts) | Dashboard, list, payments, findings |
| What a customer quotation cost and earned | [quote-costing.ts](../backend/src/finance/quote-costing.ts) (`computeQuoteCosting`, `selectCountedQuotes`) | Quote costing in Finance AI, Vendor Profitability, the margin finding |
| What an email needs next | [email-response-state.ts](../backend/src/email-intelligence/email-response-state.ts) (`deriveActionStatus`, `isOverdue`) | Item virtuals, list filters, counts, the SLA job, badges |
| Who may read which knowledge | [knowledge-access.ts](../backend/src/business-knowledge/knowledge-access.ts) and `python-agent/app/rag/knowledge_access.py` (tested against each other) | Knowledge pages, the brief, RAG search |
| The order of one call's audio parts | [session-queue.ts](../backend/src/call-copilot/session-queue.ts) | Socket gateway, end of call, recovery |
| Who sees which finding | [insight-access.ts](../backend/src/intelligence/insight-access.ts) and `python-agent/app/tools/insights_tool.py` | Command Center, briefing, chat context, chat tool |
| How an AI operation is paid for | `ReservationService.metered` | Every new AI operation ([AI_USAGE_AND_CREDIT_ARCHITECTURE.md](AI_USAGE_AND_CREDIT_ARCHITECTURE.md)) |

## Reliability patterns introduced

- **Idempotency keys.** Payments carry a key kept across retries in the browser. Audio parts are keyed by call and sequence number. Email items are keyed by message id.
- **Claim before work.** Ending a call sets `finalizingAt` atomically, so two servers cannot summarise or charge the same call. Sync jobs keep a heartbeat, so a crashed run frees the mailbox and a live one keeps it.
- **Checkpoints, not caps.** Email sync stores its cursor and position. A run that stops resumes where it stopped, and an expired cursor restarts the window instead of skipping mail.
- **Say what is missing.** Missing audio parts, unstored emails, excluded finance documents, incomplete costs and missing exchange rates are returned to the screen, never hidden. A total never includes what it cannot count.
- **Failures leave findings as they were.** An agent that cannot read its records does not close its findings (an existing behaviour, kept for the new finance findings).

## Module boundaries

`IntelligenceModule` now imports `BusinessIntelligenceModule`, so the finance agent uses Vendor Profitability's calculation instead of a copy. Only `AppModule` imports `IntelligenceModule`, so this adds no cycle.

## Not changed, and worth doing next

- **Prompts.** Prompts are not versioned. Recording a prompt version with each AI result would make regressions traceable.
- **AI output evaluation.** There is no evaluation suite (golden sets for email drafts, call reviews and finance extraction).
- **Background continuation.** Live call recovery and sync continuation use MongoDB claims checked every 5 minutes, not a queue. This is correct, but a dropped call or an unfinished mailbox can wait up to 5 minutes. Redis is already used for caching (`backend/src/common/redis`, `python-agent/app/cache`) and could carry a queue if that delay matters.
