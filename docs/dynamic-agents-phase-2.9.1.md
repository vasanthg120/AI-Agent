# Dynamic delegation: Phase 2.9.1 pricing accuracy and staging safety

**No paid Claude call, preflight, deployment or commit was made, and no feature flag or credential was changed.**
Every test below fakes the model or the HTTP transport. They show how the code behaves, not what Claude does or
bills. This is not evidence of production readiness.

This replaces sections 3 (catch-all row), 4, 9 and limitations 2, 5 and 6 of
[the 2.9 document](dynamic-agents-phase-2.9.md).

## 1. Pricing

Checked on 2026-11-30 against
[Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing) (standard global API; the page
shows no "last updated" date). USD per million tokens.

| Model | Input | Output | 5-minute cache write | Cache read | Estimated before |
|---|---|---|---|---|---|
| claude-sonnet-4-6 | 3 | 15 | 3.75 | 0.30 | same |
| claude-haiku-4-5-20251001 | 1 | 5 | 1.25 | 0.10 | 0.80 / 4 (20% low) |

The app uses the default 5-minute cache. It doesn't use batch pricing (cheaper) or US-only inference (1.1x on Sonnet
4.6).

### Corrected

- `app/observability/cost.py` prices both models by exact id (the date suffix is ignored). It is the only place
  provider rates are defined.
- Other models fall back to their family, and unknown Claude models to Sonnet, as before. This is now logged once
  per model. The staging harness refuses to pay for a model without a verified price.
- The Haiku family default is now 1 / 5. `ANTHROPIC_<FAMILY>_*_COST_PER_MTOK` variables still override a family.

### Customer charges are unchanged

NestJS charges from a `ProviderPricing` row. With no matching row it charges from the cost python-agent stored, so
correcting that cost alone would have raised Haiku charges by 25% in that case. python-agent now stores:

- `costUsd`: the provider cost, now correct. Admin cost, usage and provider-finance views read it, so new Haiku
  rows show about 25% more cost than old ones. Old rows aren't rewritten.
- `settlementCostUsd`: the earlier Haiku figure, written only where it differs. Only settlement's no-row fallback
  reads it.

The earlier rate sits in one entry, `_UNAPPROVED_CHARGE_RATES`. Delete it once the new charge is approved.

### Found, not changed (each changes what customers pay, so needs approval)

1. **Catch-all row.** The backend creates an `anthropic` / `*` row at 3 / 15 on startup when none is active
   (`billing-seed.service.ts`). Without a Haiku row, Haiku is therefore **charged at Sonnet rates: 3 times its
   list price** before margin. This follows from the code; the development database wasn't queried here.
   Fix: in Admin provider pricing, add `claude-haiku-4-5-20251001` at 1 / 5, and optionally `claude-sonnet-4-6`
   at 3 / 15. The model id must match exactly. This lowers Haiku charges.
2. **Cached tokens aren't charged when a row matches.** `summarizeUsage` multiplies only input and output tokens.
   With the seeded row, cache writes and reads are free to the customer although the platform pays for them. The
   AI_USAGE transaction's `providerCostUsd` also omits them and uses the row's rates, so it is not the true
   provider cost. `agent_executions.costUsd` is the closer figure.
3. **No pricing row has cache rates**, so item 2 needs a schema and pricing decision.

### Effect on delegation holds

With only the catch-all row, the hold is now sized at 3 times (it was 3.75) for Haiku, which matches what settlement
can charge. A Haiku row removes the factor. Both cases are tested against a real local MongoDB.

## 2. Execution budget accounting

| Call | In the cost limit before | Now |
|---|---|---|
| Initial classification | Cost and part of its tokens, read back from the database; cache tokens and the model call missing; silently zero if the read failed | Taken from the provider's reply; cost, all tokens and one model call; listed as phase `classifier` |
| Planning, sub-agents, collaboration turns | Yes | Yes |
| Whole-agent retries, review reruns | Yes | Yes |
| Reviewer, synthesis, reflection and its corrective round, suggestions, continuations | Yes | Yes |
| Retries inside one call | See below | Every attempt |

**Hidden SDK retries.** SDK 0.120.2 retries twice by itself, and the streaming call also makes 3 attempts around
that. One delegated streaming call could send **9 requests while the ledger counted at most 3**; one-shot calls
could send 3 while it counted 1. A test with the real SDK over a mock transport reproduces the request counts.

- For calls under a ledger, SDK retries are now off and the app retries, at most 3 requests, each authorised and
  counted. It covers what the SDK covered (timeouts, connection errors, 408, 409, 429, 5xx) and waits for
  `retry-after` up to 10 seconds. The SDK would wait up to 60, so a long rate limit now fails sooner.
- A timed-out or dropped attempt may have been billed. Its whole hold now stays counted even when a later attempt
  succeeds (`unconfirmedAttempts`, `unconfirmedCostUsd`), and the retry needs room for a second hold.
- No duplication: a logical call still writes one usage row with one reported usage. The customer isn't charged for
  unconfirmed attempts, so the ledger can exceed the billed rows by exactly that amount.
- Calls without a ledger keep the SDK client as before, **including up to 9 requests for a normal-chat call**.

**Atomic budget.** One lock covers check and hold, as before. Retries now use it too. A test runs 24 threads that
all retry and all incur their worst case. Budget events are now sent one at a time, so they can't arrive out of order.

**Other fixes.** The panel's "in" count now includes cache tokens, so in plus out matches the total. The soft
database check now counts cache tokens. A turn that classifies but never delegates is still released or settled as
before, and writes no execution record.

### What can't be known before a call

The provider's cost is unknown until it replies, so each call holds a worst case: input bounded by the request's size
in bytes plus overhead, at the cache-write rate, plus the full `max_tokens`. This over-holds, so a run can be refused
although the real call would have fitted. Also:

- **Classification can't be capped.** It runs first; it is counted afterwards and can already exceed a very low limit.
  The SDK may retry it unseen, and a failed attempt that was billed isn't counted.
- The figures are list-price estimates. The provider's invoice isn't read.
- A deadline or cancellation doesn't interrupt a request in flight. The SDK's read timeout is 600 seconds.
- The ledger lives in one process.

## 3. Normal chat: overdraft audit

Nothing in this section was changed.

| Path | Code | Effect |
|---|---|---|
| Settlement has no floor, by design | `wallet.service.ts` `settleUsage` | A charge above the hold takes the balance below zero |
| The hold is a fixed ceiling (25 credits) or whatever is left, down to 0.01 | `reservation.service.ts` `reserve`, `holdUpTo` | An almost empty wallet can start a turn of any cost |
| One hold covers every call of a turn: up to 8 tool rounds at 4096 output tokens, continuations, a corrective round, up to 5 specialists in parallel, SDK and app retries | `graph.py`, `orchestrator.py`, `anthropic_client.call` | Turn cost isn't bounded by the hold |
| The restricted fallback after a failed delegation is unmetered | `orchestrator.py` `run` | Can exceed the hold, enlarged or not |
| Other AI features use the same reserve and settle | business knowledge, call copilot, CRM activity, customer intelligence, reports, CRM mapping, deal brief, email intelligence, finance, EOD summary | Same exposure |

Related revenue leaks, which don't overdraw: `reserve` proceeds unmetered when billing is unreachable; the 10-minute
sweep can release a hold while its turn still runs, making the later settlement charge nothing; failed turns are
released uncharged; cancelled streams record zero tokens; cached tokens aren't charged when a row matches (section 1).

### Separate remediation plan (each step needs approval)

1. **Measure, read-only.** From `wallets`, `wallet_transactions` and `credit_reservations`: negative balances, and how
   often and by how much a settlement exceeded its hold, by feature.
2. **Decide the rules:** allowed overdraft (none, or a small grace), what a user sees when a turn is stopped, and
   whether failed, cancelled and cached usage is charged.
3. **Observe only:** run the spend ledger over normal chat behind a new flag, off by default, logging what it would
   have refused. No behaviour change. Add Haiku and Sonnet pricing rows first, so the figures mean something.
4. **Enforce:** size the hold from the wallet and stop before the next call that doesn't fit, with a clear partial
   answer. Roll out per organization.
5. **Extend** to the other AI features one at a time; fix the sweep by extending live holds (`touch`).

## 4. Staging harness

| Finding | Fix |
|---|---|
| **A "no tools" run could use tools.** In the single-agent comparison, reflection turned the empty list into "no limit" and offered the corrective round the **whole registry, including `send_email`**. The sub-agent policy would still have refused writes, but CRM, email and database reads would have run and their data gone to Claude. Reproduced by a test before the fix. | The restriction is passed to reflection, and a second guard where tools execute refuses any tool not named in `--tools` |
| An unset environment passed the production check | A positive proof of staging is required (below) |
| The organization id wasn't checked | Must be listed and exist in that database |
| `ANTHROPIC_BASE_URL` could send the platform key elsewhere | Refused |
| No upper bound on the cap | At most 5.00 USD; infinity and NaN refused |
| A mispriced model would weaken the cap | Paid runs need a verified price for each configured model |
| Langfuse, if configured, would receive prompts and replies; some provider errors would change routing status | Both blocked during a run |
| Reports had totals only, and nothing checked the stored usage | Per-call and per-model figures; each run is reconciled with `agent_executions`, and a mismatch stops the run |
| `--simulate` could read the database | Uses none (run with MongoDB unreachable) |

**Confirmed:** the harness calls no billing route, so no wallet is reserved or charged; it reads the credential from
platform settings and never prints or saves it.

**It does write** usage rows under `staging-` request ids. They appear in the staging organization's AI usage and in
platform provider-cost figures, including provider finance. With `--tools`, tool calls also write rows, send business
data to Claude, and can refresh stored OAuth tokens or fill caches. Use no tools for the first run.

**Limits of the guarantee:** someone who deliberately adds the marker to production and lists its host defeats the
check. The cap applies to one invocation; running twice can spend twice. It is enforced at estimated prices.

## 5. Agent panel and streaming

Reviewed: budget percentage (the nearest of cost, token and call limits, capped at 100), agent states, failure
reasons, partial completion, the final report, verification counts and the gateway relay.

| Found | Fixed |
|---|---|
| After a server error, agents stayed "Running" because the message never left `streaming` | A delegated reply ends as an error; the panel says "Interrupted" |
| After a reconnect the reply could never arrive (the gateway keeps no connection state), the turn hung, and its listeners stayed attached to receive the next reply's events | A delegated reply ends on reconnect and asks the reader to reload |
| Budget events could arrive out of order | Fixed in python-agent |
| "In" tokens left out cache tokens | Fixed in python-agent |

Normal chat's handling is unchanged, so the same hang and stuck state **still exist for normal chat**.

Open: the panel hasn't been viewed in a browser; the verification line doesn't say whether the reviewer actually ran
or judged the objective met; events lost while disconnected aren't replayed.

## 6. Tests

Run on 2026-11-30 on Windows, against a throwaway local MongoDB (port 27099, deleted afterwards), SMTP blanked.

| Check | Before | After |
|---|---|---|
| Python | 490 passed | 544 passed (54 new); 5 further full runs also passed |
| NestJS | 1698 passed, 7 skipped | 1703 passed, 7 skipped (5 new) |
| Frontend | 64 passed | 72 passed (8 new) |
| Type checks, backend and frontend | | passed |
| Production builds | | backend passed (temporary directory); frontend `npm run build` passed twice from PowerShell (temporary directory) |
| Harness `--simulate`, database unreachable | | completed |

- The 7 skipped NestJS tests are the live-AI and live-email specs. Jest ran with `--runInBand --forceExit`.
- **Frontend build caveat:** from Git Bash after `cd /c/...`, the build fails to resolve `@/providers/AppProviders`;
  after `cd "c:/..."` or from PowerShell it passes. Neither that import nor the Vite config has uncommitted changes.
  The likely cause is path handling in the alias plugin; it wasn't traced further. Check the build on the CI or
  deployment machine.
- Changed existing tests: the fake SDK clients gained `with_options`, and the 2.9 timeout test now times out on all
  three attempts, since retries are now visible to the app.

## 7. Running the controlled staging test

Needs approval to spend. Prerequisites, none of which are in place or were checked here:

1. A staging database, with the platform Anthropic credential saved in it.
2. Once, by its owner, in the `agent` database. **Never in production:**
   `db.haive_environment.insertOne({ _id: "environment", name: "staging" })`
3. A staging organization.
4. On the staging machine: `HAIVE_ENVIRONMENT=staging`, `HAIVE_STAGING_MONGO_HOSTS=<host:port>` and
   `HAIVE_STAGING_ORGANIZATION_IDS=<id>`.
5. A spend limit on the staging Anthropic key in Anthropic's console, as a cap that doesn't depend on this code.

Then, from `python-agent`:

```
python scripts/staging_validation.py --simulate --max-total-usd 1 --out <dir>
python scripts/staging_validation.py --preflight
HAIVE_STAGING_VALIDATION=1 python scripts/staging_validation.py --organization-id <id> \
  --max-total-usd 1.00 --confirm-spend --save-replies --only simple-fact,independent-parts --out <dir>
```

Start with two cases. Compare the report's per-model tokens and cost with Anthropic's console for the same period
before running all cases. A one-dollar cap may stop before all cases finish. The harness skips classification, so its
delegated cost is slightly below a live turn's, and it measures no answer quality. Agree exit criteria first.

## 8. Deployment notes (when deployment is approved)

Deploy backend first. A new python-agent with an old backend would charge the corrected Haiku cost where no pricing
row matches. Roll back python-agent first. The new `settlementCostUsd` field needs no migration and may stay. The
2.9 deployment checklist otherwise applies.

## 9. Remaining risks

1. No real-model validation: planning quality, cost, latency, real token usage and prompt-cache behaviour are unmeasured.
2. Estimates have never been compared with an invoice.
3. Normal chat can still overdraw (section 3) and has the UI hang (section 5).
4. The catch-all row and uncharged cache tokens (section 1) need a business decision.
5. Classification isn't capped (section 2).
6. Provider rates are fixed in code and need review when Anthropic changes them. Opus and newer Haiku models aren't
   verified; their family rates may be wrong in either direction.
7. By code reading, long-term memory is probably inactive: `mem0_client.get_memory` reads
   `settings.anthropic_api_key`, which doesn't exist, and the error is caught. Not tested or changed. Fixing it would
   add model calls that aren't recorded or billed.
8. The other limitations in section 14 of the 2.9 document that aren't replaced above still apply.
