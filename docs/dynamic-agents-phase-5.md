# Dynamic agents, Phase 5: advanced agent autonomy

Date: 2026-11-30. **No paid model call, commit, push, deployment, credential change, billing change or feature-flag
change was made.** Every test fakes the model, so nothing here shows how well Claude plans, prepares or revises.

## 1. Initial architecture audit

Baseline before the first Phase 5 edit, on top of the uncommitted 2.7 to 4 work:

| Suite | Result |
|---|---|
| Python | 695 passed |
| NestJS | 1790 passed, 7 skipped (158 suites passed, 2 skipped). Jest did not exit (section 10) |
| Frontend | 77 passed |

What the audit found, and what it decided:

| Finding | Consequence |
|---|---|
| Delegation runs inside one chat request. `delegated_executions` is a write-only trace | Pause, resume and checkpoints need a saved workflow |
| Sub-agents only read or preview (`tool_policy.py`). There is no pause-and-approve flow | A write must be run by code, from exactly the input a person approved |
| `send_email` and `send_whatsapp_message` answer "Stub: would send ..." when not configured | A reply without an error is not success. Only a tool's own success reply counts |
| Tools report failures as text, and a timeout looks like any other failure | Anything not clearly refused is "unknown", and is not repeated automatically |
| `task_plan.parse` gives an entry with no task the whole parent task | The workflow planner refuses such a step itself; `task_plan` is unchanged |
| The spend ledger, billing hold, capability registry, specialist selection, retries and verification are sound | Reused as they are. No second agent engine |

## 2. Design

Phase 5 is a new package, `python-agent/app/agent/autonomy/`, with its own routes. **Normal chat and in-chat
delegation don't import it.** `orchestrator.py`, `graph.py`, `routes/chat.py`, `master_agent.py`, `tool_policy.py`,
the existing planner tool schema, the chat socket contract and all billing code are unchanged by Phase 5.

A workflow is made and run on purpose, from the **Workflows** section of the chat's side panel. A chat message never
creates one.

```
goal -> plan (5.1) -> [needs_input] -> planned -> running -> completed | partially_completed | failed
                                                    |  ^
                       awaiting_approval <----------+  |  resume
                       paused (limit, interrupted) ----+        cancelled
```

### Switching it on

All of these are needed. Without any one, the routes answer 404 and the side-panel section is not shown.

| Gate | Default |
|---|---|
| `DYNAMIC_AGENTS_ENABLED` | off |
| `DYNAMIC_AGENTS_SPECIALISTS_ENABLED` (the capability registry, which applies user permissions) | off |
| `DYNAMIC_AGENTS_AUTONOMY_ENABLED` (new) | off |
| Organization `dynamicAgentsSettings.enabled` | off |
| For writes only: `dynamicAgentsSettings.workflow.actionsEnabled` | off |

## 3. Existing functionality reused

| Existing | Used for |
|---|---|
| `master_agent._run_agent` | Runs every read step: LangGraph tool loop, transient retries, collaboration, usage limits |
| `task_plan` | Dependency, cycle and duplicate validation |
| `selection`, `capabilities`, `availability`, `specialist_profiles` | Specialist choice, permissions, connections, the planner's catalog |
| `tool_policy` | Read steps can't hold or run a write |
| `verification`, `aggregation` | Result status, evidence, findings, conflicts, disclosure |
| `spend_ledger`, `org_limits`, `limits` | Cost, token, call, agent and time limits per run |
| Billing `reserve`, `reserve-execution`, `settle`, `release` | Each run is billed like a delegated chat turn |
| `execution_report` | Each run that calls a model is saved to `delegated_executions` |
| Orchestrator synthesis prompts, `anthropic_client.call` | The final answer |
| `personas.resolve_persona` | The selected agent's instructions and tool restriction |
| `AgentExecutionPanel` | Shows the workflow plan |

One difference from in-chat delegation: a workflow step does not plan its own sub-agents, because the workflow plan
already split the goal. It may still ask for help once. In-chat reflection and the reviewer-model pass don't run on
workflows; the deterministic verification does.

## 4. Phase 5.1: task understanding (`planner.py`)

One forced tool call returns objectives, expected outcomes, constraints, deadline, priority, complexity, required
capabilities, missing information and steps (task, dependencies, specialist, tools, completion criteria). Code then
decides what is accepted:

* An unknown or self-referring dependency, a cycle, a repeated task or id, a step with no task, an unsupported
  action or more than 8 steps rejects the whole plan. Nothing in it runs.
* A read step's tools are narrowed to what discovery left this user. A write tool is never granted to one.
* Every write step requires approval, whatever the plan says.
* A step needing something unavailable is kept as **blocked with the reason**. Unmet capabilities are listed.
* A blocking question stops before anything runs. Answers cause a new plan (at most 3 rounds).
* The deadline is kept only as a real date and flagged if past. It is shown, not enforced.
* The estimate is priced with the server's own rates (`observability/cost.py`) and shown as calls, tokens and a
  share of the budget. Money is never sent to the browser. It uses the organization's verified average once there
  are 5 samples.
* By default the plan waits for the user to press Start.

"Avoid unnecessary delegation" rests on the planner prompt and the 8-step cap: code does not merge or remove steps.

## 5. Phase 5.2: execution (`executor.py`, `store.py`, `service.py`)

* Steps start when their dependencies finish. Independent reads run in parallel (1 to 4, default 3). Writes run one
  at a time. Only the main thread changes the document.
* The document is saved before a step runs and after it ends. A finished step is never run again.
* **One run at a time:** an atomic claim on status and version, with a 90 s lease renewed every 2 s. A run that loses
  its lease can't save. Other changes apply only to the version that was read. At most 3 running workflows per
  organization (checked before the claim, so two simultaneous starts could exceed it by one).
* **Approvals:** the workflow pauses with the exact input. An approval is bound to its SHA-256 hash, to the owner and
  to a session token. A request expires after 72 h; an approval not acted on within 1 h is asked for again.
  Permission, agent tool restriction, organization setting and connection are checked when planned, when prepared,
  when approved and immediately before the call. Cancellation is checked again immediately before the call.
* **Input preparation:** a write that depends on earlier results gets one model call to fill its input, which is then
  shown for approval. A destination the user never typed is flagged. Line breaks in single-line fields and invisible
  or direction-override characters are refused.
* **Supported writes:** `send_email` (platform SMTP, only when configured) and `crm_create_task` (Zoho,
  Salesforce). All other write tools are unavailable to workflows (`action_catalog.py`).
* **Long tasks:** a run continues in the background after the request returns. The browser reads saved state every
  2 s while it runs, so a reload or dropped connection loses nothing.
* **Budgets:** each run keeps the request limits and its billing hold. A workflow also has a total
  (`DYNAMIC_AGENTS_WORKFLOW_MAX_COST_USD`, default the request maximum; the organization can lower it) and at most
  12 runs. Reaching a time, spend or agent limit pauses it with finished work kept.

## 6. Phase 5.3: adaptation (`adaptation.py`)

Runs only when nothing is running or can start.

1. **Reassign** (no model call): a read step that failed, found no data, or lost its specialist or integration moves
   to another suitable specialist, once per step. Preference order: the organization's preferred list, verified
   success rate, capability overlap. A refused specialist is never replaced by an unrestricted sub-agent.
2. **Revise** (one model call): replaces the unfinished part, or asks the user for what is missing.

Limits: 2 revisions, 16 steps in total, 3 attempts per step, and the same set of problems is not revised twice unless
the user answered a question about it. A revision **may only re-create writes it replaces, and no more of them**. It
can't repeat a finished or failed task. Rejections, unknown outcomes, permission failures and spending limits are
never planned around, and nothing is revised while an approval or answer is pending. Every change is saved with a
reason; replaced steps are kept as `superseded`; a requested write that a revision drops is stated in the result.
A change in what is connected is recorded at the start of a run.

## 7. Phase 5.4: failure recovery (`recovery.py`, `actions.py`)

* Model and tool-loop failures use the existing `retry_policy`: only transient ones retry, within the limit.
* **Write outcomes:** `succeeded` (the tool's own success reply), `not_performed` (refused before writing), or
  `unknown` (everything else, timeouts and 5xx included). Only a rate-limit refusal is retried automatically.
* **Idempotency:** `workflow_action_ledger` has a unique `_id` of organization plus action fingerprint, claimed before
  the call. This holds across runs, workflows and processes. Repeating an action done or possibly done in the last
  24 h needs a second explicit yes; one still marked `executing` can't be overridden.
* **Unknown outcome:** the owner must say they checked it didn't happen, then approve again with "allow repeat".
* **Interrupted run:** found on the next read after the lease expires. A running read step is queued again; a running
  write is resolved from the ledger (`succeeded`, `unknown`, or never claimed, which asks for approval again). The
  lost run's recorded spend is added to the budget and its hold is settled or released.
* **Retry** resumes failed or blocked steps only, up to 3 attempts each. Rejected steps are never reset.
* **Messages:** the user sees fixed text per category. Redacted detail is in `diagnostics`, for the organization's
  owners and admins, through a route that returns no goal, result or input fields. A diagnostic line can still quote
  a tool's error text.
* **Cancel:** stops new work, signals running sub-agents (as in chat) and works across processes through the
  heartbeat. A call already in flight is not interrupted.

## 8. Phase 5.5: continuous improvement (`history.py`)

One record per ended workflow in `agent_workflow_outcomes`: ids, statuses, categories, attempts, durations, tokens,
provider cost, approval wait and feedback. **No goal, title, task, result or other model or lookup text.**

* **Verified** means a read step that finished with at least one lookup that returned data, or a write the tool
  confirmed. This shows data was returned; it does not show the answer is correct. A finished step without evidence
  counts neither way. If the owner rejects a result, its successes stop counting.
* **Used for:** a numbers-only hint to the planner, ordering reassignment candidates and sizing estimates. Nothing
  below 5 samples is used. It changes no system prompt, permission, price, limit or security rule.
* **Isolation:** every query filters by organization.
* **Retention:** 7 to 365 days (default 90), by a TTL index and deletion on read. `historyLearning: false` stops both
  recording and use. It does not delete earlier records; they age out.
* **Metrics:** owners and admins only: completion rate, verified and retried steps, failure reasons, per-specialist
  results and bottlenecks (recurring failures, slow specialists, approval waits). No cost is returned.

## 9. Files, API, database, streaming and UI

### Created

| Area | Files |
|---|---|
| Engine | `python-agent/app/agent/autonomy/`: `__init__`, `config`, `action_catalog`, `planner`, `executor`, `actions`, `adaptation`, `recovery`, `history`, `store`, `service`, `views` |
| Routes | `python-agent/app/routes/agent_workflows.py` |
| Backend | `backend/src/agent-workflows/`: module, controller, service, DTOs, spec |
| Frontend | `types/workflow.ts`, `services/agentWorkflowService.ts`, `features/chat/workflowView.ts`, `components/{WorkflowSection,WorkflowDetail}.tsx`, `Workflow.module.css`, `workflow.test.tsx` |
| Tests | `python-agent/tests/`: `test_phase51_` to `test_phase55_`, `test_phase5_routes`, `test_phase5_audit`, `phase5_harness`, `fake_mongo` |
| Docs | this file |

### Existing files modified (all additions)

| File | Change |
|---|---|
| `python-agent/app/main.py` | Registers the router |
| `backend/src/app.module.ts` | Registers the module |
| `backend/src/organizations/` DTO, service, schema | Optional `workflow` preferences |
| `frontend/.../AgentExecutionPanel.tsx` | Optional `title`, `stageText`, `defaultOpen`, `showDependencies`, `renderDetail`, per-row `badge` |
| `frontend/src/types/chat.ts` | Optional `badge` |
| `frontend/.../RightPanel.tsx` | Renders the Workflows section |
| `deploy/env/python-agent.env.production.example` | The new flag, empty |

### API

Under `/agent-workflows` on both services. Every backend route needs a signed-in session (API tokens are refused).

| Method and path | Who |
|---|---|
| `GET /status`, `GET /`, `GET /:id` | The user, own workflows only |
| `POST /` | Same; AI access required |
| `POST /:id/start`, `/answers`, `/steps/:stepId/decision`, `/retry` | Owner of the workflow; AI access required |
| `POST /:id/cancel`, `/feedback` | Owner of the workflow |
| `GET /metrics`, `GET /:id/diagnostics` | Organization owner or admin |

`PUT /organizations/dynamic-agents-settings` accepts an optional `workflow` object: `actionsEnabled`,
`historyLearning`, `requirePlanReview`, `retentionDays`, `maxParallelSteps`, `preferredSpecialists`, `maxCostUsd`.
Each field is saved separately.

### Database

No migration. New collections: `agent_workflows`, `workflow_action_ledger`, `agent_workflow_outcomes`. Indexes are
created on first use (owner listing, and TTL on `expireAt` for workflows and outcomes). Duplicate protection relies
only on the unique `_id`. A workflow's expiry is set from the retention period when it is created.

### Streaming and UI

**Chat streaming is unchanged:** no event was added or altered. Workflows are read by polling, not over the socket.
The Workflows section shows status, what was understood, unavailable capabilities, the estimate, questions, and the
plan in the Agent Panel (current step, dependencies, specialists, approvals with the whole input, failures), plus
plan changes, recovery history, budget share and the final result. It sits in the side panel, so it is available
only with a conversation open. There is **no screen** for the workflow settings, metrics or diagnostics; they are
API only.

## 10. Tests

2026-11-30, Windows. A throwaway MongoDB on port 27099 was used; the `.env` database was not. SMTP, Groq and search
keys were blank for the runs, and Python's service URLs were unreachable.

### Sub-phases, tested in order

| Step | New tests | Cumulative result when completed |
|---|---|---|
| 5.1 understanding | 16 | 16 passed |
| 5.2 execution | 43 | 59 passed |
| 5.3 adaptation | 18 | 77 passed |
| 5.4 recovery | 26 | 103 passed |
| 5.5 improvement | 16 | 119 passed |
| HTTP routes | 6 | |
| Post-implementation audit | 7 | 132 passed, in memory **and** against a real MongoDB |

### Full regression

| Command | Before | After |
|---|---|---|
| `python -m unittest discover -s tests` | 695 | **827 passed** |
| `npx jest --runInBand` | 1790 passed, 7 skipped | **1803 passed, 7 skipped** (13 new; 159 suites passed, 2 skipped). The process then did not exit |
| `npx vitest run` | 77 | **89 passed** (12 new) |
| `tsc --noEmit` (backend), `tsc -b` (frontend) | | passed |
| Backend `tsc -p tsconfig.build.json`, `vite build`, to temporary directories | | passed |
| Python `compileall` | | passed |
| Lint | | not run: no ESLint configuration was found in either app |

The 7 skipped NestJS tests are the live-AI and live-email specs.

A temporary spec, since removed, built the real `AppModule` dependency graph and resolved
`AgentWorkflowsController`. It ran no startup hooks. The services were not started and called over a network.

### Hanging Jest process

**The tests pass, but `npx jest --runInBand` still doesn't exit**, before and after Phase 5. In the final runs it was
ended by a time limit or stopped by hand; no run without `--forceExit` ended by itself.

* `--detectOpenHandles` reported nothing.
* A timer trace of a full run found 5 `ioredis` reconnect timers (`ioredis/built/redis/event_handler.js`, 2000 ms)
  and no other timer still holding the process. No open socket or database connection was listed.
* The only place the backend creates a Redis client is `common/redis/redis-cache.service.ts`, which never closes it.
  Four specs that run here boot the whole `AppModule`. The owner of each of the 5 timers wasn't traced to a spec.
* Redis wasn't reachable in these runs. Behaviour with Redis running wasn't checked.
* **Not fixed:** it predates Phase 5 and is outside it. The likely fix is an `onModuleDestroy` on `RedisCacheService`
  that calls `client.disconnect()`. It hasn't been tried.

### Defects found while building and fixed

| Found by | Defect |
|---|---|
| 5.1 tests | A plan step with no task would have been given the whole goal |
| Review before 5.2 tests | The scheduler could loop on a budget refusal, leave dependents of a blocked step pending, and skip a specialist's own limits |
| 5.4 tests | A worker thread dying from a non-`Exception` error was recorded as an ordinary step failure |
| Audit | Each checkpoint re-saved the lease's first expiry, so after 90 s a live run could be taken over |
| Audit | A revision could turn one email into two |
| Audit | A recipient that was part of a typed address wasn't flagged |
| Audit | Action inputs could contain line breaks or invisible characters |
| Audit | Feedback survived a retry; special-purpose tokens weren't refused by name |
| Full regression | The new settings decorator broke an existing Phase 4 spec's load order |

The seven audit tests were run against the code before the fixes, and all of them failed.

### Not covered by tests

* A real model, mail server, Zoho or Salesforce.
* The NestJS and Python services talking to each other: each side is tested with the other faked.
* The Python workflow calling the real billing routes. The call sequence and failure handling are tested with the
  billing client faked.
* A browser. The components are tested in jsdom.
* Two real processes competing for a lease. The claim and ledger races are tested with threads.

The 17 scenarios requested are covered by: 5.1 (1, 2), 5.2 (3 to 6, 11 to 13), 5.3 (7, 8), 5.4 (9 to 11, 14),
5.5 (15), and the full suites (16, 17).

## 11. Security and permission controls

| Requirement | How |
|---|---|
| Authentication | NestJS guard with session revocation, then Python JWT check. Service and special-purpose tokens refused. API tokens refused |
| Account state | Python reads the user now: same organization, active, AI access on |
| Organization isolation and ownership | Every read and write filters by organization **and** owner; a stranger, even an owner of the same organization, gets 404 |
| Parent and child ownership | Sub-agents run under the owner's ids and the run's `request_id`; billing re-checks it |
| Privilege escalation | An account locked to one AI role keeps it (checked in both services). Preferences and history can't add access |
| Tool permissions | Discovery and tool policy for reads; per-action permission, role, setting and connection checks for writes |
| Untrusted content and prompt injection | Results are passed as data. Read steps can't write. Revisions can't add writes. Every write shows its whole input to a person, with unfamiliar destinations flagged |
| Billing | Server-side rates; `reserve-execution` fails closed; one hold per run, closed once |
| Errors | Fixed user messages; the backend hides unexpected agent errors and never turns an agent 401 into a sign-out |
| Rendering | Results are Markdown without raw HTML |

Prompt injection can still influence what a step **says**, and what a prepared email **contains**. The approval is
the control for the second: read the whole input before approving.

## 12. Known limitations

* No real-model validation: plan quality, question quality, revision quality and cost are unknown.
* Writes are limited to email and CRM follow-up tasks. Invoices and payments still can't be read or written.
* Duplicate protection covers workflow writes only. An email sent from normal chat or by hand isn't in the ledger.
  Wording the same message differently gives a different fingerprint.
* `crm_create_task` and SMTP have no provider-side idempotency key, hence "unknown" instead of automatic retry.
* No notification when a workflow needs approval; the user has to open it. Workflows aren't added to chat history,
  and earlier conversation messages aren't given to the planner.
* Runs are threads in the python-agent process. A restart interrupts them; they resume only when the user opens
  the workflow and presses Resume. Nothing resumes by itself.
* Time limits are soft, as before: a call in flight isn't interrupted.
* `workflow_action_ledger` has no retention rule. Its records hold the action fingerprint and the tool's reply, which
  can name a recipient.
* Shortening retention doesn't change the expiry of workflows already saved.
* No admin or settings screen (section 9).

## 13. Remaining risks

1. **Unvalidated model behaviour** is the main risk. Don't enable it for customers before staging validation.
2. **Python doesn't check session revocation**, as for chat today. A revoked but unexpired token sent straight to
   python-agent would be accepted. The production compose file binds port 8000 to `127.0.0.1`; keep it private.
3. **Approval fatigue:** the protection against a harmful write is a person reading it.
4. **Cost:** a workflow adds planning, preparation, revision and synthesis calls. The default total equals one
   request's maximum; the effect on typical customer spend is unmeasured.
5. A run longer than the billing reservation's lifetime would settle at 0 (existing behaviour). Platform run time is
   180 s; don't raise it near the reservation expiry.
6. A crash between holding credits and saving the run record can leave a hold for the backend's sweep (existing).
7. Earlier phases' open items remain, including sample data from Outlook, Gmail and employee tools in normal chat.

## 14. Manual testing (local or staging; model calls cost money and need approval)

1. Use a test organization and a mail address you control. Don't connect a production CRM.
2. Set the three environment flags, restart python-agent and the backend, and send
   `PUT /organizations/dynamic-agents-settings` with `{"enabled": true}`. Without `actionsEnabled`, ask for
   "Review open deals and email a summary to <your test address>": the email step must be blocked, with the reason.
3. Send `{"workflow": {"actionsEnabled": true}}`, wait 60 s, and repeat. Check the plan, then press Start.
4. At the approval, compare the whole input with the final mail. Reject once; confirm nothing arrives.
5. Repeat and approve; confirm exactly one mail. Run the same request again: it must ask to allow a repeat.
6. Give a vague request and confirm it asks a question and runs nothing.
7. Disconnect Gmail or Outlook between planning and Start; confirm the plan change is recorded.
8. Restart python-agent during a run. After 90 s open the workflow: it must be paused, then resume without
   repeating finished steps.
9. Cancel a running workflow; confirm later steps don't run.
10. As a second user, including an owner, request the first user's workflow id: expect 404.
11. Check the wallet: each run's hold is closed and the charge matches the Command Center usage.
12. Send a normal chat message and confirm it behaves as before.

## 15. Deployment prerequisites

* Resolve the review of the uncommitted 2.7 to 5 work, then deploy **backend, frontend and python-agent together**.
  The Phase 3.1 rule (backend and agent together) still applies.
* Keep `DYNAMIC_AGENTS_AUTONOMY_ENABLED` empty until staging validation passes. Emptying it and restarting
  python-agent turns Phase 5 off; saved workflows stay in the database and can't be run.
* Keep python-agent reachable only by the backend.
* MongoDB user must be allowed to create indexes, or retention falls back to deletion on read for outcomes only
  (workflow documents would then not expire).
* For email actions, set `SMTP_*` on python-agent and decide whether sending from the platform address is acceptable.
* Before enabling `actionsEnabled` for a customer, agree who may approve writes. Today it is the workflow's owner,
  if their permissions include the action.

## 16. Status

| Sub-phase | Status | What is missing for "Completed" |
|---|---|---|
| 5.1 Task understanding | Completed in code, tested with mocked models | Real-model validation |
| 5.2 Multi-step execution | Completed in code, tested with mocked models and integrations | Live validation; no socket streaming (polling instead) |
| 5.3 Adaptation | Completed in code, tested with mocked models | Real-model validation |
| 5.4 Failure recovery | Completed in code, tested with mocked failures | Live provider failures |
| 5.5 Continuous improvement | Completed in code, tested with synthetic history | Settings and metrics screens; real usage data |
