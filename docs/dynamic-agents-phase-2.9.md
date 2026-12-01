# Dynamic delegation: Phase 2.9 production readiness

> **Partly superseded by [Phase 2.9.1](dynamic-agents-phase-2.9.1.md):** pricing, retry and classification accounting,
> and the staging procedure.

The feature stays off unless `DYNAMIC_AGENTS_ENABLED` is set **and** the organization has opted in. Neither gate nor
its default changed.

**Real-model status:** the credential and model check passed against the real API. **No paid Claude run has been
made.** Planning quality, cost, latency and the comparison with a single agent are still unmeasured. Do not enable the
feature in production on the strength of this document.

## 1. Architecture

```
routes/chat.py        reserve (as before); gives the orchestrator a budget authorizer
orchestrator          _run_dynamic_delegation
  billing             POST /billing/credits/reserve-execution   enlarges the same hold
  spend_ledger        one per request_id, held until the final answer is written
    master_agent      planner, sub-agents, reviewer
    synthesis, reflection, suggestions
  execution_report    one delegated_executions document
routes/chat.py        settle or release (exactly one)
```

New modules: `spend_ledger.py` (limits) and `execution_report.py` (trace). There is no second billing system: wallet,
pricing, margins and settlement are the existing ones.

## 2. Budget allocation and enforcement

| Limit | Setting (platform ceiling / organization override) | Default |
|---|---|---|
| Cost per parent execution | `DYNAMIC_AGENTS_MAX_COST_USD` / `maxCostUsd` | 2.00 |
| Cost per child agent | `DYNAMIC_AGENTS_MAX_COST_PER_AGENT_USD` / `maxCostPerAgentUsd` (new) | 0 = none tighter than the parent's |
| Total tokens | `..._MAX_TOKENS` / `maxTokens` | 500000 |
| Model calls | `..._MAX_MODEL_CALLS` / `maxModelCalls` | 40 |
| Child agents | `..._MAX_PER_REQUEST` / `maxAgentsPerRequest` | 6 |
| Depth | `..._MAX_DEPTH` / `maxDepth` | 2 |
| Duration | `..._MAX_EXECUTION_SECONDS` / `maxExecutionSeconds` | 180 |
| Share kept for the final answer | `DYNAMIC_AGENTS_FINAL_ANSWER_RESERVE_PCT` (new, platform only) | 15 |

An organization can only tighten a limit.

**How a call is allowed.** Every delegated Anthropic call (planner, sub-agent rounds, reviewer, synthesis, reflection,
suggestions, continuations) passes `spend_ledger.metered()`:

1. Before sending, its worst case is held under one lock: input bounded by the request's size in bytes, plus the full
   `max_tokens`, with input at the cache-write rate.
2. If it can't fit even with nothing else in flight, it is refused and never sent. If only other in-flight holds are
   in the way, it waits for them to be reconciled.
3. After it returns, the hold is replaced by the provider's reported usage.

Spent plus held never exceeds a limit, so parallel sub-agents can't jointly pass one. Retries inside
`anthropic_client.call` are rechecked and counted as model calls. Whole-agent retries and review reruns are skipped
once the budget is gone. Spend recorded before delegation (classification) counts toward the limits.

**What "hard" depends on.** The cost cap uses the application's estimate (`app/observability/cost.py`), not the
provider's invoice. Duration stops new calls but doesn't interrupt one in flight. See section 14.

**When a limit is reached.** No new sub-agent work starts, including after a single refusal on the shared cost, token
or call limit. A per-child refusal stops only that child. Unfinished tasks are marked `budget_exhausted`, named in the
reply by code, and shown in the panel. The reserved share pays for the final answer; if even that doesn't fit, the
reply is assembled in code from the finished results, with no model call.

**Practical floor.** Measured with the real tool registry and `claude-sonnet-4-6`, one sub-agent call holds about
0.09 USD with no tools and 0.16 USD with every permitted tool. A configured `maxCostUsd` below roughly 0.40 USD will
often end as "limit reached". The holds are far above typical actual usage, so a run can be refused when less than one
worst case remains although the real call would have fitted.

## 3. Billing lifecycle

| Step | Behaviour |
|---|---|
| Reference | `request_id` (one per turn) is the reservation, usage-row, ledger and trace key. |
| Reserve | Unchanged: up to the reservation ceiling (25 credits by default). |
| Enlarge | Delegation only. `reserve-execution` holds more, up to what the cost limit would be charged, and returns the cost the hold covers. The ledger's cost limit is the lower of that and the configured limit. |
| Settle | Unchanged calculation over the request's `agent_executions` rows. No per-child charge. |
| Release | A failed turn releases, as before. |

**No negative balance from a delegated run.** Its cap is derived from credits already held for it, using the existing
margin and pricing rules. Where a `ProviderPricing` row charges more than `cost.py` estimates, the dearer figure is
used; a cheaper row never raises the cap. This covers the delegated execution only (section 14, item 3).

**Failing closed.** If the larger hold can't be confirmed (backend unreachable, old backend, reservation missing), the
request is not delegated.

**Small wallets.** If the wallet, not a configured limit, is what caps the run, and it can't cover one sub-agent call
plus the final answer, the request is not delegated. It takes the restricted single-agent path, keeping the existing
rule that a wallet with credits can still be used.

**A catch-all pricing row enlarges holds.** An `anthropic` / `*` row priced at Sonnet rates also prices Haiku calls,
3.75 times what `cost.py` assumes for Haiku. The hold must cover a run billed entirely at that ratio, so delegation
holds up to 3.75 times more credits than a Sonnet-only run needs. The local development database has such a row.
Adding a `ProviderPricing` row for the routing model reduces this. While held, those credits are unavailable to others
sharing the wallet; the unused part returns at settlement.

### Billing risks from the audit

| Item | Finding | Now |
|---|---|---|
| A Consistency | `settle` could use a stale hold amount. | Uses the amount at the moment of its claim. |
| B Failed execution | Released even after paid model calls. | Delegated runs with model calls are settled. **Normal chat unchanged.** |
| C Cancelled | A cancelled stream records zero tokens. | Delegated runs record the usage the provider had reported (input; output is undercounted). **Normal chat unchanged.** |
| D Partial | Settles on recorded usage. | Unchanged; tested. |
| E Final response fails | Nothing is rerun (2.8). | Unchanged. The stream route no longer calls `release` once settlement has started. |
| F Duplicate settlement | Already prevented by the atomic claim. | Tested with 5 concurrent calls. |
| G Release failures | `release` and the sweeper weren't atomic, so a hold could be freed twice. | Both claim first; a failed wallet update returns the reservation to `pending`. |
| H Concurrency | A hold smaller than the real cost could overdraw. | Fixed for delegated runs (above). |
| I Retries | One usage row per logical call. | Unchanged; tested. |
| J Parent and child | No per-call reconciliation. | Ledger totals match the billed rows in tests. |
| New | Concurrent `reserve` for one id leaked a hold. | The loser frees its hold. |
| New | `settle` and `release` didn't check ownership. | Another tenant's `requestId` returns 404. |
| New | One dropped `settle` request left the turn uncharged. | Repeated up to twice, only when no response arrived. |
| New | An error before the agent ran left the hold until the sweep. | Released at once. |

The concurrency, ownership, retry and early-error fixes also apply to normal chat, on error and race paths only.
Credit pricing, margins, `settleUsage`, Auto Recharge and payment code are unchanged.

## 4. Cost calculation

Per call: `input × rate + output × rate + cache writes × 1.25 × input rate + cache reads × 0.10 × input rate`, from
`cost.py`. The customer charge is still computed by NestJS from `ProviderPricing` or that estimate, plus margin.

| Model (USD per million, input / output) | `cost.py` | Published list price* |
|---|---|---|
| claude-sonnet-4-6 | 3 / 15 | 3 / 15 |
| claude-haiku-4-5 | 0.80 / 4 | 1 / 5 |

\* As cached in Claude Code's API reference on 2026-11-03; confirm on Anthropic's pricing page.

If the list price is right, Haiku calls (planner, reviewer, reflection, suggestions) are estimated about 20% low.
`ANTHROPIC_HAIKU_INPUT_COST_PER_MTOK` and `..._OUTPUT_...` correct it, but also change charges wherever no pricing row
applies, so it was left as a business decision.

## 5. Failure recovery, permissions, retry and cancellation

- Delegation that fails before any sub-agent works, or can't confirm its budget, or returns no agents (fixed in this
  phase: it previously fell back **unrestricted**) answers with the sub-agent tool policy: no sends, no business
  writes, no `remember`, previews only where a tool needs confirmation.
- Those restrictions are applied only to that fallback. With the feature off or the organization not opted in, normal
  chat's tools are untouched.
- After work has started nothing is run again. NestJS calls the agent once per message and doesn't retry a timeout.
- Retries: transient failures only (2.7), never after the budget is exhausted. Sub-agents can only read or preview, so
  repeating one can't repeat a side effect.
- Cancellation: no new planner, sub-agent or reviewer call; a call waiting for budget is released; no synthesis.
- A model timeout keeps its whole hold counted against the limits, since the provider may have billed it, but nothing
  is charged to the customer without reported usage.

## 6. Observability

`delegated_executions`, one document per delegated request that made a model call:

- Parent: `requestId`, `organizationId`, user, conversation, status (`completed`, `partial`, `failed`, `cancelled`,
  `budget_exceeded`), start, end, duration, limits, totals and per-phase totals.
- `calls[]`: phase, agent id, provider, model, tokens, estimated cost, whether that cost is an upper bound, retries,
  start, end, latency, budget remaining.
- `tasks[]`: task id, parent id, role, depth, dependencies, status, failure reason, retry count, evidence label, start,
  end, calls, tokens, cost.
- `verification`: whether reviewed, objective met, and counts.

No task text, results, tool input, prompts or credentials. It isn't exposed by any API; a future reader must filter on
`organizationId`. A log line `delegated execution: ...` carries the totals. The write is best effort.

Recommended index, created at deployment (the code doesn't create it):

```
db.delegated_executions.createIndex({ organizationId: 1, requestId: 1 }, { unique: true })
```

## 7. API, schema and streaming changes

| Change | Detail |
|---|---|
| New route | `POST /billing/credits/reserve-execution` `{requestId, maxProviderCostUsd, rates[]}` → `{affordableProviderCostUsd, heldCredits}`. 404 other tenant or unknown, 409 closed. |
| Changed routes | `settle` and `release` return 404 for another tenant's reservation. |
| `credit_reservations` | Optional `executionBudgetAuthorizedAt`. No migration. |
| Organization settings | Optional `maxCostPerAgentUsd`. No migration. |
| Collection | `delegated_executions`. |
| New frame `agent_budget` | `percent_used`, token and call counts with limits, `elapsed_ms`, `exceeded`. |
| New frame `agent_report` | Final state of each sub-agent, sent once, to repair missed events. |
| `agent_progress` | Failed events may carry `reason`: `budget_exceeded`, `timed_out`, `cancelled`, `dependency_failed`. |

Both new frames use the existing `agentActivity` socket event; older frontends ignore them. The earlier stream-contract
fixtures are unchanged. **No money is streamed:** provider cost and margin stay admin-only, so the budget is shown as
percent used of the nearest limit, with token and call counts.

## 8. Agent panel

Added to the existing panel: budget used and remaining, tokens in and out, model calls, duration, why a task failed,
a limit-reached notice, "Finished with incomplete tasks" instead of "Finished" when anything didn't complete, correction
from the final report, and a notice if the connection drops. Duration updates when a budget event arrives, not on a
timer. Planning, waiting, running, retrying and verification states are as in 2.8.

## 9. Staging validation procedure

`python-agent/scripts/staging_validation.py`; cases in `staging_cases.json`.

1. Point `.env` at a **staging** database and confirm the platform Anthropic credential there. The script refuses an
   environment variable that says production, but can't tell what a database is.
2. Free check: `python scripts/staging_validation.py --preflight`
3. Harness check, fake model: `python scripts/staging_validation.py --simulate --max-total-usd 1 --out <dir>`
4. Paid run:
   ```
   HAIVE_STAGING_VALIDATION=1 python scripts/staging_validation.py --organization-id <staging org> \
     --max-total-usd 1.00 --confirm-spend --save-replies --out <dir>
   ```
5. Compare replies by hand; the script measures no answer quality.

It calls the engine directly, so no feature flag changes. It runs without tools unless `--tools` names read-only ones,
reserves and charges no wallet, and writes usage rows under `staging-` request ids. Both sides of each comparison run
under a ledger limited to what remains of the total cap. A one-dollar cap may stop before all cases finish; the report
says so. It skips request classification, so planning accuracy measures the delegation planner only. Without tools,
cases that need business data can't be judged.

Suggested exit criteria, to agree before the run: no run over its cap; no unreported failed task; planning accuracy and
completion rate at an agreed level; delegated replies judged better often enough to justify the measured extra cost.

## 10. Real Claude results

| Check | Real API? | Result (2026-11-30, local development configuration) |
|---|---|---|
| Credential accepted | Yes | Passed |
| `claude-sonnet-4-6` available | Yes | Passed |
| `claude-haiku-4-5-20251001` available | Yes | Passed |
| Message generation, usage reporting, planning, cost, latency, comparison | **Not run** | Needs approval to spend and a confirmed staging organization |

## 11. Verified and mocked test results

All automated tests fake the model. They show how the code reacts to given responses and errors, not what Claude does.

| Suite | Before | After |
|---|---|---|
| Python | 438 passed | 490 passed (52 new) |
| NestJS | 1661 passed, 7 skipped | 1698 passed, 7 skipped (37 new) |
| Frontend | 49 passed | 64 passed (15 new) |
| Backend and frontend type checks | passed | passed |
| Production builds | not run | both passed, written to a temporary directory |

The 7 skipped NestJS tests are the live-AI and live-email specs. NestJS ran against a throwaway local database with
SMTP blanked. Without `--forceExit`, Jest did not exit after the baseline run.

- **Real MongoDB:** the 25 new billing tests, including the concurrency races.
- **Real Python client and real NestJS controller** (one-off, not kept): reserve, enlarge, another tenant's attempts
  refused, settle, no hold left. Authentication was stubbed and no model usage was settled.
- **Faked model:** limits, concurrency, rate limits, timeouts, cancellation, retries, reconciliation, fallback.
- **Simulated harness run:** shows the script works. Its figures are not results.
- **Flakiness:** the full Python suite ran 8 more times and the 2.9 plus hardening tests 15 times, all passing. The
  one-off 2.8 retry-backoff failure did not recur. The frontend and NestJS final suites weren't repeated.

Changed existing test: the 2.8 usage-accounting test now fakes the trace write, which otherwise reached the local
database.

## 12. Deployment checklist

1. Keep `DYNAMIC_AGENTS_ENABLED` as it is. Deploying doesn't require turning it on.
2. Deploy **backend first**, then python-agent, then frontend. A new python-agent with an old backend gets 404 from
   `reserve-execution` and does not delegate.
3. Create the index in section 6.
4. Review `ProviderPricing` for the main and routing models (section 3), and decide on the Haiku rate (section 4).
5. After deploying with the feature off, check: normal chat replies and settles; no reservation stays `pending` or
   `settling`; `wallets.reservedCredits` returns to zero when idle; no new 404s from `settle` or `release`.
6. Run section 9 on staging and review the results.
7. Enable one staging organization, then one pilot organization with a low `maxCostUsd` (not below section 2's floor).
8. Watch `budget_exceeded` and `failed` statuses, `Spending limit refused` and `CRITICAL:` logs, and negative balances.

## 13. Rollback

1. Stop delegation: unset `DYNAMIC_AGENTS_ENABLED` and restart python-agent, or set the organization's `enabled` to
   false (picked up within 60 seconds).
2. To remove the code, roll back **python-agent first**, then backend, then frontend.
3. New fields and `delegated_executions` can stay. No data migration to undo.
4. Disabling delegation doesn't undo the shared billing fixes; only a code rollback does, and that restores the
   double-release and ownership risks.

## 14. Known limitations

1. No paid real-model validation (section 10).
2. Cost limits are only as accurate as `cost.py` (section 4).
3. The no-overdraft guarantee covers delegated runs only. Normal chat, including the restricted fallback, can still
   cost more than its hold and take a balance below zero, as before. Changing that is a wallet-rule decision.
4. Normal chat still doesn't charge failed turns, or tokens of cancelled streams. These are billing-policy decisions.
5. The SDK's transport retries (2) happen inside one hold; a timed-out attempt could be billed by the provider and
   seen once.
6. The classification call happens before the ledger exists. It is counted afterwards, not capped.
7. Deadline and cancellation don't interrupt non-streaming calls in flight.
8. The ledger lives in one process. This matches the current design, where one process runs a whole request.
9. A process that dies between claiming a release and updating the wallet leaves the hold counted. Reservations stuck
   at `settling` still need manual repair. A `settle` answered with an error isn't retried and may be swept uncharged.
10. `reserve` still proceeds unmetered when the billing service is unreachable. Such a turn is not delegated.
11. Events lost while disconnected aren't replayed, and, as before, a final reply sent during a disconnect isn't
    redelivered. The panel says updates may be missing.
12. `delegated_executions` has no reader, UI or retention rule.
13. The panel hasn't been checked visually in a browser.
14. Section 13 limitations 2 to 6 of the 2.8 document still apply (attachments aren't delegated, no cross-branch
    dependencies, dependents aren't rerun, no fact checking, plan not shown in history).

## 15. Recommended Phase 3.0

1. Run the paid staging validation, then add read-only-tool cases with staging data and a human quality score.
2. Replace the byte bound with the provider's token-counting endpoint if refused-but-affordable calls show up.
3. Decide the wallet policies in limitations 3 and 4, and the Haiku rate and pricing rows.
4. Add an organization-scoped read API and Command Center view for `delegated_executions`, with retention.
5. Persist stream state so a reconnecting client can get the final reply and panel.
