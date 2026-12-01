# Dynamic agents, Phase 7: monitoring, analytics and observability

Date: 2026-12-01. No commit, push, deployment, production flag, paid model call, or price, margin, balance or
billing-rule change was made. Every test fakes the model.

**Not tried against:** a real model, a real Langfuse server, real customer data, or a browser (the new screens are
tested in jsdom only; nobody has looked at them).

**Switch:** `AGENT_MONITORING_ENABLED`, in both the backend and python-agent. Empty (the default) means: no
monitoring write, no new index, Langfuse traces shaped as before, and the monitoring API answers 404 except its
status route.

## 0. Status

| Sub-phase | Status | Why |
|---|---|---|
| 7.1 Execution monitoring | **COMPLETED** | Implemented; tests pass, including the real dynamic engine with fake models |
| 7.2 Performance analytics | **COMPLETED** | Implemented; tests pass |
| 7.3 Token and cost analytics | **COMPLETED**, within section 20 | Implemented; tests pass, including real billing across both services. Only model calls the app already records can be counted |
| 7.4 Failure analytics | **PARTIALLY COMPLETED** | Failures inside python-agent are captured and tested. Backend-side failures and client stream failures are not captured (section 20) |
| 7.5 Langfuse | **PARTIALLY COMPLETED** | Tested with a fake client, and with the installed SDK against an unreachable server. Never checked against a real Langfuse server |

"Completed" means implemented and tested with fakes. None of it is staging-validated.

## 1. Audit findings (before any change)

1. **No live state for a chat turn.** `delegated_executions` was written only when a run ended. Autonomous workflows
   had live state in `agent_workflows`.
2. **`agent_executions` is already the common usage format** and what settlement adds up. Tool rows carry no request
   id.
3. **Only Anthropic and Groq calls are recorded** (through `traced_llm_call`). Mem0 extraction, embeddings, voice and
   any unrecorded call are invisible to usage and cost.
4. **The only provider-reported cost** is `provider_accounts.lastProviderReportedCostThisMonth`: month to date, per
   provider.
5. **Langfuse made a separate trace for every call.** A failed trace-link lookup also lost the trace id.
6. **Existing, unchanged:** `agent_executions.error` stores raw error text (500 characters, not redacted), and with
   monitoring off Langfuse still receives raw error text.
7. The admin area (`/Admin-haive`) uses a separate admin login. The Socket.IO gateway authenticates customers only.
8. **Phase 6.2:** there is no 6.2 hardening document. The open items are sections 6 and 12 of the
   [6.1 document](dynamic-agents-phase-6.1-hardening.md). None blocked Phase 7, which only reads and observes, and
   none was changed. Before a multi-organization production rollout, decide in particular on:
   * background tools reading with no organization id (global `.env` CRM credentials can apply; keep `CRM_BASE_URL`
     and `CRM_API_KEY` empty);
   * Gmail To-Do classification and other routes with no reservation or budget;
   * EOD email delivery ignoring tool rules;
   * chat approvals depending on the model repeating the exact input;
   * no retention rule for `agent_approvals` and budget counters.

## 2. Phase 7.1: execution monitoring

`python-agent/app/observability/monitoring/` records one document per execution from real events.

* **Covered:** chat and streamed chat, dynamic delegation (sub-agent tree), the fixed specialist fan-out, workflows,
  each planning and execution run of a workflow (as its child), background workflows, scheduled reports, model and
  tool calls.
* **Statuses:** all twelve. `queued` is a planned or waiting-for-answers workflow. `interrupted` is also shown, without
  changing the record, for a working execution silent for 15 minutes.
* **Progress** is only counted steps of a workflow. Everything else says "Not measured".
* A run with a failed sub-agent is `partially_completed`, never `completed`. A finished execution can't be reopened.
* **Budget:** the provider-cost limit, spend and remainder (delegated runs and workflows), shown apart from customer
  credits, which are read from the billing reservation.
* **No added latency of note:** writes go through one background thread and a queue of 5,000. When it is full, events
  are dropped and counted in the log.
* **Stored:** ids, names, statuses, timings, token counts, and the planner's or workflow's short redacted labels.
  Never prompts, replies, goals, results or tool input or output.
* **Live view:** polling, not sockets, because the gateway accepts customer logins only. Every 10 s while something
  runs, every 60 s otherwise, 5 s for an open working execution. It pauses in a background tab.

## 3. Phase 7.2: performance

Totals, completed, failed, partial, cancelled, success and failure rate (over **finished** executions, with the count
shown), average and median duration, retries, replanning, delegation success, workflow completion, approval waiting
time, share of execution time per agent, specialist comparison, daily trend, and provider and tool performance.

* A workflow counts once; its runs are not counted again.
* Execution success, task completion, automated review and user feedback are separate figures. There is **no quality
  score**, and the screen says that success doesn't mean an answer was correct.
* A refused tool call counts as neither success nor failure.
* "Replans" are workflow plan revisions and specialists added to a delegation after its first plan.
* Agent and specialist figures begin when monitoring is switched on. Provider and tool figures include history.

## 4. Phase 7.3: tokens, cost and reconciliation

Read from `agent_executions`, `wallet_transactions`, `credit_reservations`, `delegated_executions`,
`agent_workflows` and `provider_accounts`. No usage or billing record is copied or changed.

| Shown | Source |
|---|---|
| A. Provider cost (estimate, USD) | `agent_executions.costUsd`, one row per call, counted once |
| B. Customer credits charged | `AI_USAGE` ledger rows only |
| C. Held, not charged | open reservations |
| D. Released | released reservations |
| E. Unbilled or unmetered | provider cost grouped by billing outcome, including "no billing record" and "no request id" |

* Breakdowns: provider, model, agent, specialist, workflow, organization, user, day, month, parent and sub-agent,
  failed calls, retried calls. Each lists the top 100.
* Calls with no price or no usage are counted, and the screen says totals are incomplete.
* Provider-reported cost appears only platform-wide, for this month, where a sync has run. Otherwise "Not available".
* **Reconciliation** (run on request, read-only) reports: usage without a reservation; usage on a released hold;
  settled without a ledger row; ledger amount different from the settled amount; usage recorded after settlement;
  ledger charge without usage; stuck holds. At most 20,000 requests (it says when cut) and 100 of each kind.
* **Normalization:** `agent_executions` is the common format for any provider name. No OpenAI, Gemini or OpenRouter
  adapter was written, because no recorded call path uses them. Such a provider appears once it records through
  `traced_llm_call`. Cached output tokens aren't reported by any provider in use.

## 5. Phase 7.4: failures

One record per distinct failure of an execution: category, type, code, safe message, provider, model, tool, agent,
times seen, retries, recovery status and whether the task completed. A repeated event is ignored. A record counts at
most 50 occurrences.

* **Messages:** credentials, card numbers and email addresses are removed, 300 characters. For a tool's own error only
  its type is kept, because the text can quote customer data.
* **Recovery:** `recovered` means the execution, or the failing sub-agent, went on to complete. `unresolved` means it
  didn't. `unknown` means there is no execution record. No answer is verified by this.
* Nothing is retried, and no execution's outcome is changed.
* **Categories that can occur:** provider, timeout, rate limit, tool, integration, permission, approval, budget,
  delegation, specialist, workflow, planning, replanning, verification, database, Redis, cancellation, background
  task, scheduled task, internal.
* **Never produced today:** `streaming` (listed in the filter).

## 6. Phase 7.5: Langfuse

The existing settings, encryption, 60-second cache and tracing wrappers are reused. With monitoring on:

* One trace per execution, with an id derived from organization and execution id, so it can't be created twice. The
  runs of one workflow share its trace. Two organizations never share one.
* `agent.execution` → `agent:<name>` → model and tool observations. Planning, verification, review and synthesis are
  model observations under their existing call names.
* Metadata: organization, user, execution, parent, workflow, agent, type, specialist, provider, final status.
* **Sampling changes:** the sampling rate now keeps or drops a whole execution, not single calls.
* Error text sent to Langfuse is redacted.
* A failed link lookup keeps the trace id and isn't retried for a minute.
* A tracing error never affects a reply. With Langfuse off or unconfigured nothing changes.
* The monitoring screen shows safe settings, the last connection test, coverage and execution-to-trace links. No key,
  masked or not. Keys are still managed in Settings → Langfuse.
* Retention and input/output capture are unchanged. Parent spans carry no prompt or reply.

## 7. Existing code reused

`traced_llm_call`, `traced_tool_call`, `langfuse_config`, the dynamic engine's internal events,
`execution_report`, the workflow store, governance redaction and tool catalog, `agent_executions`, billing records,
`LangfuseConfigService`, `AdminJwtAuthGuard`, and the admin layout, tabs, tables, tiles, drawer, pagination and chart.

## 8. New files

* python-agent: `app/observability/monitoring/` (`__init__`, `config`, `errors`, `recorder`, `traces`, `writer`);
  `tests/test_phase7_monitoring.py`; `tests/cross_service_monitoring.py`
* backend: `src/agent-monitoring/` (module, controller, DTO, constants, data helper, five services, integration and
  cross-service specs)
* frontend: `services/agentMonitoringAdminService.ts`; `features/admin-haive/agent-monitoring/` (page, five tabs,
  detail drawer, filters, shared parts, CSS, test)
* this document

## 9. Existing files modified by Phase 7

| File | Change |
|---|---|
| `routes/chat.py` | Records start, refusal and outcome |
| `routes/reports.py`, `workflows/engine.py` | Wraps the job |
| `agent/orchestrator.py` | Passes engine events and cancellation on; records the specialist fan-out |
| `agent/dynamic/execution_report.py` | Passes the final report on |
| `agent/autonomy/store.py`, `service.py` | Reports saved workflows, run starts and crashes |
| `observability/tracing.py`, `tools/registry.py` | Pass call outcomes on; the tool boundary also keeps the error object and refusal text for monitoring |
| `core/langfuse_config.py` | Optional trace placement |
| `app.module.ts`, `langfuse/langfuse.module.ts` | Registers the module; exports the Langfuse service |
| `constants/routes.ts`, `adminNav.ts`, `AdminRoutes.tsx` | One admin page |
| `deploy/env/*.example` | New settings |

No agent decision, reply, tool result, `agent_executions` row, billing call or price changed. The working tree also
holds the uncommitted 2.7 to 6.1 work, so `git diff` shows more than this.

## 10. Database

| Collection | Indexes (created by python-agent on its first monitoring write) |
|---|---|
| `agent_monitor_runs` (new) | unique `(organizationId, executionId)`; `executionId`; `createdAt`; `(organizationId, createdAt)`; `(organizationId, status, createdAt)`; `(organizationId, agentId, createdAt)`; `(specialists, createdAt)`; `(status, createdAt)`; `parentExecutionId`; TTL `expireAt` |
| `agent_monitor_failures` (new) | `createdAt`; `(organizationId, createdAt)`; `(organizationId, executionId)`; `executionId`; `(category, createdAt)`; TTL `expireAt` |
| `delegated_executions` | **added** `completedAt` |

Records expire after `AGENT_MONITORING_RETENTION_DAYS` (90). A change applies to new records only. No migration, no
deletion, no change to existing documents. Older history needs nothing: cost, provider and tool figures read it as is.
No `AgentUsageMetrics` or snapshot collection was added; it would have duplicated usage. MongoDB 5.0 or later is
needed.

## 11. API

All `GET`, under `/agent-monitoring/admin`: `status`, `executions`, `executions/overview`, `executions/:id`,
`performance`, `costs`, `costs/reconciliation`, `failures/summary`, `failures`, `failures/:errorId`,
`observability`, `observability/traces`. No python-agent route was added.

Parameters are allow-listed and pattern-checked. Ranges are 93 days or less. Pages are 100 rows or fewer, page 1,000
or lower, and totals are counted to 10,000. Aggregations stop after 20 s. Dashboard results are cached 30 s.

## 12. Frontend

**Admin Haive → Agent Monitoring**, five tabs: Execution Monitor (tiles, live list, detail with tree, budget,
credits, approvals, activity), Agent Performance, Token & Cost Analytics (A to E, breakdowns, reconciliation),
Failures & Errors (breakdowns, trends, investigation), Langfuse Observability. Date presets and custom range (custom:
92 days), organization, agent, specialist, provider and status filters where the data supports them, search by
execution id, loading, empty and error states. Charts use the existing single-series chart; each has a table.

## 13. Security and organization isolation

* **Only HaiVE platform admins** can use it. A customer token holding `owner`, `admin` and `platform_admin` gets 401
  on every route, as does a deactivated admin. **Organizations have no monitoring screen of their own.**
* Related reads in a detail view are limited to that execution's organization. Tests plant another organization's
  rows under the same id and check they stay out. An id that two organizations share is not guessed between.
* python-agent writes are keyed by organization and execution. A call from another organization with a known request
  id can't write into it.
* Hitting every route leaves execution, billing, approval and monitoring records byte for byte as they were.
* Approval inputs, workflow goals and Langfuse keys are never returned. Trace links must be http or https.
* No governance, approval or billing check was changed.

## 14 to 18. Test results

Windows, throwaway local MongoDB 8.3 and Redis. The `.env` database wasn't used. Model, mail and search keys blank.

| Run | Before | After |
|---|---|---|
| Python, monitoring off | 932 passed | **968 passed**, 0 skipped |
| Python, monitoring on | | **968 passed**, 0 skipped |
| Python without a test database | not re-run (6.1: 852 passed, 80 skipped) | 858 passed, **110 skipped** (30 more are the new database tests)¹ |
| NestJS `jest --runInBand`, with MongoDB, Redis and cross-service | 1846 passed, 11 skipped (cross-service not set) | **1875 passed, 7 skipped**, 0 failed; 165 suites passed, 2 skipped; exited by itself² |
| Cross-service (governance 4, monitoring 4) | | **8 passed**, re-run after the last Python change |
| `vitest run` | 101 (6.1) | **112 passed** |
| Backend `tsc --noEmit` and build to a scratch folder; frontend `tsc -b` and `vite build` to a scratch folder; Python `compileall` | | passed³ |

¹ Run before the final approval-label fix, which only affects database tests and two source lines.
² Run before the last Python-only fixes; no backend or frontend source changed after it.
³ `vite build` fails if started from a path with a lower-case drive letter (an existing alias plugin is
case-sensitive). From `C:\` it passes. Lint wasn't run: there is no ESLint configuration.

* **New:** 36 Python, 21 NestJS integration, 4 cross-service, 11 frontend.
* **Skipped:** the 7 NestJS skips are the live AI and live email specs. Without a database, database tests skip.
* **Cross-service billing:** the real chat route against the real backend charged a turn the same with monitoring off
  and on, wrote usage rows with the same fields, reconciled with no difference, and released a failed turn.
* **Large data:** 10,500 executions: paging, the 10,000 count cap and a median. **Redis:** monitoring doesn't use it;
  the existing Redis tests ran against a real server.
* **Failures found and fixed while testing:** a top-level sub-agent kept the hidden root as parent; with no final
  report, a run with a failed sub-agent showed as completed and had no failure record; an execution was marked
  completed before its reply existed; "needs approval" would have been labelled a permission denial.
* No intermittent failure appeared.

To run the Python tests: `PYTHONPATH="tests;."` and `GOVERNANCE_TEST_MONGO_URI=<throwaway server>`. For
cross-service: `GOVERNANCE_CROSS_MONGO_URI` (no database name) and `GOVERNANCE_PYTHON`.

## 19. Skipped work

No load test, no real Langfuse, model, integration or mail validation, no browser check.

## 20. Remaining limitations

1. **Not captured as failures:** anything that fails only in the backend (chat gateway and stream delivery, backend
   cron jobs, backend database or Redis errors, backend AI features before they reach python-agent); a browser
   disconnecting; a model or tool call with no request id outside a background or scheduled job; a job whose
   organization can't be determined.
2. Failures and agent figures start at switch-on. Nothing is backfilled.
3. A python-agent AI route with a request id but no execution record shows usage and failures (`unknown` recovery),
   not an execution.
4. Monitoring may be incomplete under load or a database outage (dropped events are only logged), or after a hard
   stop. Open Langfuse parent spans are then never sent.
5. Retries inside a plain chat turn aren't counted separately. Retried-call cost covers delegated and workflow runs.
6. Reconciliation compares token totals only for requests whose hold was opened inside the range, with no provider,
   model or user filter. A mismatch is something to investigate, not proof of a wrong charge.
7. Cost by workflow looks at up to 2,000 workflows. Workflow records expire under their own retention, and then their
   cost is no longer grouped by workflow.
8. Dates are grouped in UTC; date presets use the viewer's own days.
9. The organization filter lists the first 100 organizations. Agent and specialist filters are typed ids.
10. The raw error text noted in audit finding 6 is unchanged.

## 21. Performance

* On the request thread, about **13 µs** per model or tool call with monitoring on (0.2 µs off), measured locally.
* The background writer needed about **1 ms** per event against a local database: roughly 1,000 events a second per
  process, less against a distant one. An event takes several small writes.
* Chat adds no read. A scheduled report or background workflow with no organization in its token reads one account.
* Activity is capped at 100 events and agents at 200 per execution; failure records at 50 events.
* Cost attribution, performance medians and reconciliation are the heaviest queries. They run only for an admin and
  **weren't measured at production volume**.

## 22. Staging validation

1. Deploy as in the 6.1 document, with `AGENT_MONITORING_ENABLED` empty. Check chat and billing as usual.
2. Set it to `true` in both services. Confirm the indexes exist. On a large `delegated_executions`, watch the one
   index build.
3. Run: a plain chat, a streamed chat, a cancelled one, a delegation with one failing task, a workflow that waits for
   approval, a scheduled report, a document summary. Check each in all five tabs.
4. Run reconciliation for the test day and explain every difference. Compare one turn's charge with the wallet.
5. Configure a staging Langfuse project. Check one trace per execution, the nesting, redacted errors, link opening,
   sampling, and chat with Langfuse unreachable.
6. Look at every screen in a browser, desktop and narrow.
7. Compare response times with the switch off and on, load the dashboards with realistic volume, and watch for "queue
   is full" warnings.

## 23. Enabling in production

1. Finish section 22, review the uncommitted work, and decide the 6.2 items in section 1.
2. Confirm that retention (90 days) and what Langfuse captures meet your privacy policy.
3. Set `AGENT_MONITORING_ENABLED=true` in both services. Either order is safe: backend alone shows empty screens,
   python-agent alone records without showing.
4. Rollback: empty the setting in both and restart. The new collections can stay; their records still expire.
