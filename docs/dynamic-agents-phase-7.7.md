# Dynamic agents, Phase 7.7: final hardening

Call Copilot billing, CRM tenant isolation, AI usage coverage, analytics performance and Langfuse staging readiness.

Nothing here was committed, pushed or deployed. No model or speech provider was called. No production flag was
enabled.

## 1. Summary

**Not production-ready.** The critical billing and CRM isolation tests pass locally. Charging for Call Copilot needs a
business decision, and real Langfuse and staging checks haven't happened.

| # | Item | Status |
|---|---|---|
| 1 | Call Copilot billing: root cause and fix | **PARTIALLY COMPLETED**: fix built and tested, switched off. Charging needs approval |
| 2 | Credit reservation-to-settlement trace | **COMPLETED** |
| 3 | Billing regression tests | **COMPLETED** |
| 4 | CRM organization isolation | **COMPLETED** locally. Not staging-validated |
| 5 | AI usage coverage matrix | **COMPLETED** |
| 6 | Unmetered usage list | **COMPLETED** |
| 7 | Analytics performance | **PARTIALLY COMPLETED**: see section 7 for what is still slow |
| 8 | Database index changes | **COMPLETED**: no index change was justified (one new collection index) |
| 9 | Langfuse staging readiness | Preparation **COMPLETED**. Real-server validation **BLOCKED** |

## 2. Call Copilot: root cause

**Confirmed**, first by reading the code and now by running both services together.

`CallCopilotService` reserves credits under `session.creditRequestId`. None of its calls to python-agent carried that
id, and `routes/call_copilot.py` passed none to the model helper. So every Call Copilot usage row had
`requestId: ""`. `ReservationService.settle()` charges the sum of the rows whose `requestId` matches, which was none:
every call settled for **0 credits**.

Two more things would have kept it at 0 even with the id passed through:

* **Live calls over 10 minutes.** The live path never extended its hold. The 5-minute sweep releases it 10 minutes
  after it was made, and settling a released hold charges nothing. Only the upload path called `touch()`.
* **Coaching and voice scripts run after settlement.** Rows added then are never charged.

### The fix

The id travels as a claim, `callCopilotUsage: { executionId, billable }`, inside the bridge token the backend signs.
python-agent reads it from the verified token only (`app/billing/attribution.py`), never from a request body. A login
token has no such claim.

* `billable: true` → the usage row gets `requestId`, which settlement charges.
* otherwise → the row gets `executionRef` only: visible, never charged.

`billable` is true only for live analysis and the call summary, and only when **`CALL_COPILOT_USAGE_METERING=true`**
in the backend. The default is off. With it off, charges and holds behave as before; the only difference is the extra
`executionRef` field on usage rows.

With it on, the hold is also extended on each audio segment and before the summary. A dropped call stops sending, so
its hold still expires. A repeated `call:end` on the same connection is now ignored, whether metering is on or off,
so one call isn't summarized twice.

### Approval needed before turning metering on

**The change:** customers start paying for Call Copilot's live analysis and end-of-call summary. Today they pay 0.

| Question | What the code does with metering on |
|---|---|
| Price | Existing rules only: `ProviderPricing` rows and margin, else the stored estimate. No price or margin changed |
| Hold | Existing 25-credit ceiling. A long call can cost more than its hold; `settleUsage` debits the full amount, so a balance can go below zero |
| Call with no hold (live reserve failed, for example no credits) | Still proceeds, and is not charged (unchanged "best effort" start) |
| Errored or abandoned call | Hold released, nothing charged, even though the provider was paid |
| Failed attempt that reported tokens | Charged, as for every other billed feature: settlement doesn't filter on success |
| Failed summary | The analysis that ran is still charged |
| Analysis still running when `call:end` settles | Its usage arrives late and is not charged |
| Coaching, voice script | **Not charged.** They run after settlement. Charging them needs a second hold, or settling later: a separate decision |
| Speech to text (Sarvam) | **Not charged.** There is no price for it in the system |

Also decide: whether to tell customers, and the date it starts. Calls made before then stay uncharged; nothing is
back-billed.

## 3. Reservation-to-settlement trace

| Step | Where | Id |
|---|---|---|
| Request | `call:start` (live), or upload / retry (recorded) | none yet |
| Id created | `startSession`, `storeRecording`, `retryProcessing` (a new id for each retry) | `creditRequestId` (server UUID) |
| Hold | `ReservationService.reserve` on `resolveTenantKey(session org, session user)` | `requestId` = `creditRequestId` |
| Propagation | `usageToken()` signs the claim | `executionId` |
| Execution | `/call-copilot/analyze`, `summarize`, `coach`, `voice-script` | from the verified token |
| Provider call | `_run_forced_tool_extraction`, at most 2 attempts, each traced | |
| Usage | `agent_executions`, one row per attempt | `requestId` (billable) or `executionRef` |
| Aggregation | `summarizeUsage(requestId)` by provider and model | `requestId` |
| Settlement | `settle()`: atomic `pending → settling` claim, so one winner | `requestId` |
| Failure | `endSession` settles even if the summary failed | |
| Cancellation / error | `errorSession` → `release()`; a later settle charges 0 | |
| Expiry | sweep releases a hold not extended | |
| History | one `AI_USAGE` ledger row, `reservationId` = `requestId`; monitoring reads the same records | |

**Isolation:** the wallet is the one the session's own user reserved on, the rows carry the token's user and
organization, and no request body field can name a hold.

## 4. Billing tests

`backend/src/call-copilot/call-copilot-billing.cross-service.spec.ts`: the real application and real python-agent
Call Copilot routes over HTTP, on a throwaway MongoDB, with a fake Anthropic client. **10 of 10 pass.**

Covered: metering off costs 0 and keeps usage visible; metering on settles once against the caller's wallet; repeated
and concurrent settle, repeated end and later release change nothing; coaching never billed; retry; failed summary
(partial usage); provider down; errored call released; hold extended only when metered; two organizations at once; a
forged body and a forged token can't file usage under another hold.

It needs `GOVERNANCE_CROSS_MONGO_URI` and `GOVERNANCE_PYTHON`, and is skipped without them.

## 5. CRM organization isolation

### What was actually wrong

The Phase 7.6 report said `todo_agent` and `eod_agent` reach the shared `.env` CRM. That is true of
`resolve_credentials(None)` called on its own, but **every CRM tool refused to run without an organization before
reaching it**. So those agents got no CRM at all: a missing feature, not a leak.

The real leak was one layer down. `integration_store.get_api_key`, `get_base_url` and `get_credentials` **dropped the
organization filter when given none**, returning whichever organization's credential was stored first.
`resolve_credentials(None)` called them that way, and the scheduled search-index job (`rag/business_sync.sync_crm`)
called it with no organization. With `CRM_RAG_ORGANIZATION_ID` set, that job could have fetched **another
organization's CRM and indexed it as the configured organization's**, searchable by its users. Whether this happened
on a live deployment depends on its stored credentials. **Check it** (section 12).

### Changes

* All three lookups return nothing, without querying, when there is no organization. This also covers Zapier, Gorilla
  Dash, Hoops and the CRM adapters.
* `resolve_credentials` has no `.env` tier. No organization means no CRM.
* New `deployment_crm_credentials`: only for the organization named by `CRM_RAG_ORGANIZATION_ID`, its own connection
  first, else `CRM_BASE_URL`/`CRM_API_KEY`. Only the index job uses it.
* `todo_agent` and `eod_agent` now pass the organization from the caller's signed token, so they read that
  organization's CRM. Because this gives unattended runs organization-scoped tools for the first time, their research
  is **read-only**: the same rules as a delegated sub-agent. This also blocks `send_email`, which the Outlook step
  held before although it was only asked to read.
* `/sync/crm-deals/run` ran every organization's due sync and returned all results to any signed-in user. It now runs
  and returns only the caller's.

`CRM_BASE_URL` and `CRM_API_KEY` no longer need to be empty to protect organizations from each other. Setting them
only affects the index job of the one configured organization.

**If a deployment relied on the old behaviour:** a legacy `crm` credential stored under a *different* organization
than `CRM_RAG_ORGANIZATION_ID` is no longer indexed for it. Set the id to the organization that owns the connection.

### Tests

`python-agent/tests/test_phase77_crm_isolation.py`: two organizations with their own CRMs plus a deployment CRM; every
outgoing request recorded. Covers all 7 CRM tools, both background workflows through the real workflow engine and
agent graph, the index job, the data-source adapter and the manual sync route. All pass. Run against the previous
resolver and credential store, 5 of them fail.

## 6. AI usage coverage

From the code and a static check that every Anthropic and Groq call site is traced. Not compared with provider
invoices.

"Metered" = the backend holds credits and settlement finds the usage. Provider **actual** cost is not available per
call for any provider; the only provider-reported figure is Provider Finance's monthly total where its sync works.

| Call path (provider) | Org / user | Execution id | Model | Input / output tokens | Estimated provider cost | Credits charged | Budgets | Coverage |
|---|---|---|---|---|---|---|---|---|
| Chat, delegation, review, follow-ups (Anthropic) | Yes | `requestId` | Yes | Yes | Yes | Yes | Yes | **Complete** |
| Autonomous workflow planning and steps (Anthropic) | Yes | `requestId` | Yes | Yes | Yes | Yes | Yes | **Complete** |
| Chat fast lane (Groq) | Yes | `requestId` | Yes | When Groq reports them | Yes | Yes | Not at admission | **Partial** |
| Scheduled report crew (Anthropic via CrewAI) | Yes | `requestId` | Yes | One combined total | Yes | Yes | Yes | **Partial** |
| Business knowledge, email analysis and follow-up drafts, finance summary, customer activity, customer and deal analysis, CRM field mapping | Yes | `requestId` | Yes | Yes | Yes | Yes | Org, user, provider | **Complete** |
| Call Copilot analysis, summary (metering off) | Yes | `executionRef` (**new**) | Yes | Yes | Yes | **0** | Hold only | **Partial** |
| Call Copilot analysis, summary (metering on) | Yes | `requestId` | Yes | Yes | Yes | Yes | Hold only | **Complete** |
| Call Copilot coaching, voice script | Yes | `executionRef` (**new**) | Yes | Yes | Yes | No | No | **Partial** |
| Report structuring | Yes (**new**) | No | Yes | Yes (**new**) | Yes (**new**) | No | No | **Partial** |
| EOD summary | Yes (**new**) | No | Yes | Yes (**new**) | Yes (**new**) | **0**, see below | Hold only | **Partial** |
| Gmail To-Do classification | Yes (**new**) | No | Yes | Yes (**new**) | Yes (**new**) | No | No | **Partial** |
| To-Do / EOD agents | Yes (**new**) | No | Yes | Yes | Yes | No | Policy only | **Partial** |
| Follow-up priorities, vendor pricing comparison, finance document extraction, role generation, chat attachment reading | Yes | No | Yes | Yes | Yes | No | No | **Partial** |
| Speech to text: voice and Call Copilot (Sarvam) | Yes (**new**) | Call Copilot only | Yes | No tokens: audio bytes, characters | No price known | No | No | **Partial** |
| Text to speech (Sarvam, ElevenLabs) | Yes (**new**) | No | Yes | No tokens: characters, audio bytes | No price known | No | No | **Partial** |
| Embeddings | Not recorded | | Local model | | No provider charge | No | No | Not needed (runs locally) |
| Mem0 memory | Not recorded | | | | | No | No | **Missing**: makes no calls, see below |
| Provider checks in Admin (a short Sarvam synthesis, provider pings) | Not recorded | | | | | No | No | **Missing** |

New speech records go to their own collection, `ai_service_usage` (sizes only; never audio or text; cost and token
fields empty). No dashboard reads it yet.

**Visibility side effect:** the newly recorded Anthropic rows raise the figures on AI Usage, Agent Monitoring costs,
Provider Finance estimates (and so its low-balance alerts) and the `ai_usage` entitlement meter. That meter is shown
by `GET /billing/entitlements`; no backend code was found enforcing it. No customer charge reads rows without a
`requestId`.

### Unmetered usage (provider cost with no customer charge)

1. Call Copilot analysis and summary, while metering is off.
2. Call Copilot coaching and voice scripts, always.
3. **EOD summary. A second instance of the same defect:** `work-automation/eod-ai.client.ts` reserves and settles, but
   sends no request id to `/work/eod-summary`, so it settles for 0. **Not fixed**: fixing it starts a new charge.
   The fix, if approved, is to send the id and pass it to the tracer.
4. Report structuring (also inside billed scheduled reports).
5. Gmail To-Do classification; To-Do and EOD agents.
6. Follow-up priorities, vendor pricing comparison, finance document extraction, role generation, chat attachment
   reading.
7. All Sarvam and ElevenLabs speech. The Call Copilot upload hold covers none of it.
8. Admin provider checks.

**Mem0 is broken, and was before this work.** `memory/mem0_client.py` reads `settings.anthropic_api_key`, which
doesn't exist. Building the memory client raises, so automatic memory extraction and search do nothing (errors are
logged and swallowed) and the `remember` tool fails. **Not fixed:** fixing it starts new model spend and changes what
chat remembers.

## 7. Analytics performance

One Windows machine (16 logical processors), local MongoDB 8.3, result cache bypassed except in "same preset". Seeded
data: 20 organizations, 200 users, 2 model calls and 1 tool call per execution. Before and after ran on the same data.
`backend/src/agent-monitoring/analytics-performance.spec.ts` reproduces it (set `ANALYTICS_PERF_MONGO_URI`).

### 100,000 executions over 30 days (two runs each)

| Request | Before (ms) | After (ms) |
|---|---|---|
| Cost view, 1 day | 286 / 276 | 208 / 254 |
| Cost view, 7 days | 1,734 / 1,802 | 1,333 / 1,360 |
| Cost view, 30 days | 7,785 / 7,855 | 5,830 / 5,889 |
| Cost view, 30 days, one organization | 383 / 383 | 255 / 274 |
| Ten organizations at once, 30 days | 1,529 / 1,618 | 1,918 / 1,806 |
| Ten platform-wide at once, ~30 days | **failed** (20 s limit) at 34,735 / 39,795 | all succeed; slowest 43,889 / 34,830 |
| Ten admins, same "last 30 days" | **failed** at 41,775 / 40,574 | 5,580 / 5,984 |
| Reconciliation, 7 days (unchanged) | 6,064 / 6,222 | 5,840 / 5,930 |

Performance, failure, observability and list views were not changed and measured the same within run-to-run noise.
Ten different organizations at once was slightly slower after (about 0.3 s).

### 500,000 executions over 90 days

One run each; about 1.5 million usage rows. **The 90-day cost view and ten platform-wide requests at once still fail
at this size, before and after.**

| Request | Before (ms) | After (ms) |
|---|---|---|
| Cost view, 7 days | 2,751 | 2,187 |
| Cost view, 30 days | 12,671 | 10,482 |
| **Cost view, 90 days** | **failed** (27,606) | **failed** (20,049) |
| Ten organizations at once, 30 days | 2,735 | 3,076 |
| **Ten platform-wide at once, ~30 days** | **failed** | **failed** |
| Ten admins, same "last 30 days" | **failed** (19,477) | 15,039 |
| Performance, 90 days (unchanged code) | 7,901 | 8,909 |
| Observability, 90 days (unchanged code) | 5,069 | 4,757 |
| Reconciliation, 7 days (unchanged query) | 7,429 | 7,916 |

Filtering by one organization keeps the cost view well inside the limit. 8,845 figures from the 9 views that completed
in both runs were identical. Unchanged views varied by up to several seconds between single runs, so treat single
500,000 figures as rough.

### What changed

1. Seven of the cost view's breakdowns now come from one read of the calls, grouped by provider, model, day, level and
   success, then added up in the database. Organizations and users are read separately. 9 reads became 3.
2. The three queries that join every request (cost by agent, billing coverage, reconciliation) run at most 4 at once
   per backend process. A queued one's 20 s limit hasn't started.
3. A relative range ("last N days") shares a cached answer within the 30 s cache window. Before, each request's start
   time differed by milliseconds, so none ever shared. A range with an end is keyed exactly.

**Accuracy:** 7,284 figures from 8 views were identical before and after on the same data.
`cost-breakdown.spec.ts` also checks every breakdown against sums computed in plain code, including missing fields,
unpriced calls and month boundaries, plus organization isolation, parent and sub-agent counted once, and that late,
corrected and deleted rows show in the next read. Billing calculations were not touched.

**Not done: precomputed daily or hourly totals.** Nothing is stored, so there is nothing to aggregate twice, and late
or corrected rows can't be missed. What remains slow is joining each request to its execution record and its hold.
If volume needs it, the next step is a per-request rollup with those two fields, built incrementally. It needs a design
for late rows, corrections and reversals first.

**Tried and rejected:** limiting the fields fetched by those joins with a `$lookup` sub-pipeline made them 3 to 5 times
slower on this MongoDB version.

**Limits:** ten *different* platform-wide requests still take tens of seconds in total. The limit and cache are per
backend process. Dashboard polling was reviewed and not changed: only the execution monitor and an open running
execution poll; the cost view doesn't.

## 8. Database index changes

* **No new index on any existing collection.** The slow part is per-request joins, which already use indexes.
* **New:** `ai_service_usage` `{ organizationId: 1, occurredAt: -1 }`, created by python-agent on the first write. It
  has no expiry: set a retention period before rollout.

## 9. Langfuse staging readiness

Real-server validation is **BLOCKED: no staging credentials. None of the 14 checks has passed against a real
server.** Without credentials the script exits 2 and says so (run during this work). Langfuse stays optional: off
unless enabled in Admin, and every call to it is wrapped so a failure can't break a model or tool call.

### Configuration

1. Create a Langfuse project used only for staging validation. Take its public key, secret key and base URL.
2. Run the script (below) with those. It needs no application setting changed.
3. To trace the staging application itself: Admin Haive → Settings → Langfuse. Enter the keys and base URL, set
   environment `staging`, sampling 100, and choose whether to capture prompts and replies. Test the connection, then
   enable. Changes take effect within 60 s. There are no Langfuse environment variables.
4. Set `AGENT_MONITORING_ENABLED=true` in both services for the nested execution traces.

### Verification script

From `python-agent/` on a staging machine, with python-agent's usual environment (including `ENCRYPTION_KEY`):

```
set LANGFUSE_STAGING_PUBLIC_KEY=...
set LANGFUSE_STAGING_SECRET_KEY=...
set LANGFUSE_STAGING_BASE_URL=https://cloud.langfuse.com
set LANGFUSE_VALIDATION_MONGO_URI=mongodb://<throwaway server>/langfuse_validation
python -m scripts.langfuse_staging_validation
```

Exit 0 passed, 1 failed, 2 blocked. It calls no model, sends only invented values, uses only the named database (its
name must contain `validation`) and drops it.

### Trace validation checklist (tick by eye in Langfuse after the script passes)

- [ ] One trace per execution, one `agent.execution` root.
- [ ] Sub-agent, model and tool observations nested under the right parents.
- [ ] Model name and token counts on generations.
- [ ] The failing call is marked as an error.
- [ ] Haive's "View trace" link opens that trace.

### Error redaction

- [ ] Script check 14 passes (planted fake secrets absent from Langfuse and MongoDB).
- [ ] Search the Langfuse project for each canary in the script's `CANARIES` list: no result.
- [ ] With capture on, a test prompt with an email address and a made-up key shows both masked.
- [ ] Decide whether prompt capture is allowed by your privacy policy. Names, postal addresses and local-format phone
      numbers are not masked.

### Organization isolation

- [ ] Script check 13 passes (same execution id in two organizations gives two traces, neither naming the other).
- [ ] With two test organizations, each trace carries only its own organization id.
- [ ] Langfuse itself is **not** split by organization: anyone with access to the project sees every organization.
      Limit it to platform staff.

### Failure and rotation

- [ ] Script checks 10 and 11 pass. Traces made during an outage are not replayed.
- [ ] Point the base URL at an unreachable address in staging: chat still replies, usage rows are still written.
- [ ] Rotate the secret while running and confirm new traces arrive (the SDK may reuse a client until restart; the
      script doesn't cover this).

### Rollback

* Disable Langfuse in Admin → Settings → Langfuse (effective within 60 s). No restart, no data migration.
* Redaction is not behind that switch, and shouldn't be rolled back.

## 10. Test, type-check and build results

Final runs, after all code changes, on throwaway MongoDB and Redis servers with fake or no model providers.

| Run | Before this phase | After |
|---|---|---|
| Python, monitoring off | 985 passed, 1 skipped | **1,015 passed, 1 skipped** |
| Python, monitoring on | | **1,015 passed, 1 skipped** |
| Python, no MongoDB | | **902 passed, 114 skipped** |
| NestJS full suite, cross-service tests on | 1,956 passed (cross-service off) | **1,982 passed, 12 skipped; 169 suites passed, 3 skipped** |
| Cross-service (governance, monitoring, Call Copilot billing) | | Passed, as part of the full suite |
| Billing: Call Copilot, new | | 10 of 10 |
| CRM isolation and usage attribution, new (Python) | | 30 of 30 |
| Analytics correctness, new | | 8 of 8 |
| Frontend (Vitest) | | **121 passed**, 13 files |
| Type checks: backend; frontend `tsconfig.app` and `tsconfig.node` | | Passed |
| Production builds: backend (`tsc` to a scratch folder), frontend (`vite build` to a scratch folder) | | Passed (Vite's existing large-chunk warning) |
| Analytics performance, 100,000 | 2 of 4 timed out | 4 of 4 pass |
| Analytics performance, 500,000 | 3 of 4 timed out | **2 of 4 time out** (section 7) |

**Skipped**
* Python with MongoDB, 1: needs Redis. Its file was then run with Redis: 64 of 64 passed.
* Python without MongoDB, 114: need a throwaway MongoDB, by design.
* NestJS, 3 suites: `analytics-performance` (run separately, above), `work-automation.live-ai` (calls paid models),
  `work-automation.live-email` (sends real mail).

**About the "before" NestJS figure:** the first baseline run had 8 failures in `failure-ingest.integration.spec.ts`.
They came from the test environment: with no reachable Redis, the refused connection is itself recorded as a failure.
With a throwaway Redis that file passed 33 of 33, which with the other 1,948 gives 1,956.

Lint wasn't run (no ESLint configuration found in earlier phases; not rechecked). Frontend `tsc -p tsconfig.json`
checks no files, so the two project configs were checked instead.

## 11. Files changed

This phase only; the working tree also holds the earlier uncommitted phases. `backend/dist` was already modified
before this work and was not built into. Line endings were kept.

**New:** `python-agent/app/billing/attribution.py`, `python-agent/app/observability/service_usage.py`,
`python-agent/tests/{cross_service_call_copilot,test_phase77_crm_isolation,test_phase77_usage_and_attribution}.py`,
`backend/src/call-copilot/call-copilot-billing.cross-service.spec.ts`,
`backend/src/agent-monitoring/{analytics-performance,cost-breakdown}.spec.ts`, this document.

**Modified, backend:** `call-copilot/{call-copilot.service,call-copilot-upload.service,call-copilot.gateway}.ts`,
`config/configuration.ts`, `agent-monitoring/{cost-analytics.service,monitoring.data}.ts`,
`deploy/env/backend.env.production.example`.

**Modified, python-agent:** `agent/{anthropic_client,call_copilot_analysis,graph,state,todo_eod}.py`,
`integrations/{crm_mongo_sync,prospectconnect}.py`, `memory/integration_store.py`, `rag/business_sync.py`,
`observability/{execution_store,tracing}.py`, `routes/{call_copilot,reports,sync,voice,work_automation}.py`,
`tools/{crm_account_tool,crm_deal_tool,crm_note_tool,crm_quote_tool,crm_tool,registry}.py`,
`workflows/definitions.py`.

No existing test was edited. No frontend file changed.

## 12. Remaining blockers and risks

**Billing**
1. Approve or reject Call Copilot charging (section 2).
2. EOD summary settles for 0 (section 6). Needs the same approval.
3. Other unmetered usage (section 6) has no price or no hold.
4. Not part of this work: other routes read `request_id` from the request body. If python-agent is reachable directly
   by signed-in users, someone who learned another user's request id could file usage under it. Keep python-agent
   private. Moving those routes to a signed claim would close it.

**Security**
5. **Check existing data:** if any deployment has had `CRM_RAG_ORGANIZATION_ID` set, compare the indexed CRM points
   (`source_type` `crm_*`, `user_id` `*`) with that organization's own CRM. If they came from another organization,
   delete and re-index them, and treat it as an incident. This work deleted nothing.
6. CRM isolation is proven against recorded requests, not real CRMs. Validate on staging with two test organizations.
7. `/sync/business-context/run` can be triggered by any signed-in user. It returns counts only. Not changed.
8. The open items from Phase 6.1 and 7.6 remain.

**Operations**
9. Real Langfuse validation and staging browser validation.
10. Cost view latency at your real volume (section 7).

## 13. Production readiness

**Not ready.** The billing and tenant-isolation tests pass, which is necessary but not sufficient. Before rollout:
item 5 (check indexed CRM data), staging validation of CRM isolation, a decision on items 1 and 2, and Langfuse
validation if Langfuse will be on.

Deploy both services together. A new backend with an old python-agent attributes nothing (0 charged, as today). An old
backend with a new python-agent sends no claim (the same).
