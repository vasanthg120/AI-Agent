# Dynamic agents, Phase 6: enterprise agent governance

Date: 2026-12-01. **No paid model call, commit, push, deployment, credential change, price change or production flag
change was made.** Every test fakes the model. Nothing here was tried with a real model, mail server, CRM or browser.

> **Updated by [Phase 6.1](dynamic-agents-phase-6.1-hardening.md).** It closes gaps listed below and has the current
> coverage matrix, test results and deployment steps. Where the two differ, 6.1 is right. The test results in section
> 11 are Phase 6's own.

## 1. Audit of Phases 1 to 5

Baseline before the first Phase 6 edit, on top of the uncommitted 2.7 to 5 work: Python 827 passed; NestJS 1803
passed, 7 skipped; frontend 89 passed.

| Finding | Consequence for Phase 6 |
|---|---|
| Every agent tool call goes through `registry.execute_tool` (chat, sub-agents, workflows, reports, MCP) | One enforcement point. Exceptions are listed in section 12 |
| `cached_execute_tool` answers from a 90 s Redis cache without reaching it | The cache needs the same check, or a revoked permission is still served |
| **Normal chat can run `send_email` with no server-side approval.** Only some tools have a preview-then-confirm step, which a model flag satisfies | A central approval gate at the tool boundary. Behaviour is unchanged while governance is off |
| Workflows already approve writes: owner only, bound to a hash of the input, with an idempotency ledger | Kept as is. A manager or admin approval is added on top where a rule asks |
| All AI billing goes through `ReservationService` reserve, enlarge, settle and release | Budgets hook in there. No second billing system |
| Delegation limits are already "tighten only" (`org_limits`), and a delegated run is capped at what its hold covers | Policy limits tighten the same way; budgets cap the hold |
| `AuditInterceptor` / `audit_logs` records HTTP method, route and status | Kept unchanged. It can't record agent, tool, approval or budget events, and has no integrity protection |
| User permissions, persona tool scopes, `tool_policy` and the capability registry only ever narrow | Governance rules also only narrow |
| Provider names and costs are never shown to customers | Provider budgets are platform-admin only |

## 2. Design

### Switching it on

| Gate | Default |
|---|---|
| `AGENT_GOVERNANCE_ENABLED`, **the same value** in backend and python-agent | off |
| The organization's policy `enabled` (`PUT /agent-governance/policy`) | off |

With the platform switch off, Python hooks return without a database read, billing makes no budget query, the
reserve request body is unchanged, the governance routes answer 404 (`/status` says disabled) and the settings entry
is hidden. The frontend does make one `/status` request from the Settings page. An organization that hasn't opted in
behaves as before; Python reads its policy document to find that out.

Optional `AUDIT_HMAC_SECRET` (at least 32 characters, identical in both services) signs the audit trail. Without it
the key is derived from `JWT_SECRET`, so rotating either breaks verification of earlier records.

### Where each decision is made

```
python-agent  (enforces at execution time)          NestJS backend (manages; enforces money)
  chat / workflow start  -> agent check               /agent-governance/*  policy, rules, approval
  execute_tool           -> permission, data access,                       decisions, budgets, audit
                            hours, approval, audit    ReservationService   budget hold, cap, settle,
  cached result          -> same check                                     release, alerts
  delegation / workflow  -> depth, run time, autonomy
        \_______________ MongoDB: policies, rules, approvals, budgets, audit chain _______________/
```

Nothing the browser or a model sends counts as a permission or an approval. Both are read from the database when the
action happens. Policy and rules are **not cached**, so a change applies to the next check. If they can't be read,
the action is refused.

## 3. 6.1 Permissions

A rule belongs to one subject: the **organization**, a **role**, a **user** or an **agent** (an AI role, a built-in
persona, `default`, or `specialist:<id>`). It has an `allow` and a `deny` list for each of **agents, capabilities,
tools and integrations** (`custom:<provider>` addresses one custom connector).

* Something is permitted only if **no** applicable rule denies it and **every** applicable allow list names it. A
  missing list means no restriction; an empty allow list allows nothing. Adding a rule, role or parent can only remove
  access, so rules can't escalate.
* Applicable rules: the organization's, **all** of the user's roles', the user's, and those of the selected agent and
  every specialist between it and the acting sub-agent. A parent's restriction therefore binds its children. The chain
  is recorded server-side (`governance/context.py`), not taken from model output.
* A tool is refused if its agent, the tool, its integration, every capability covering it, or its data category is
  refused. An unlisted new tool is treated as a write to an unknown integration, and a test fails until it is listed.
* The account is read each time: another organization's, unknown, inactive or AI-disabled accounts are refused.
* An `agent_id` that doesn't exist runs as the default assistant, so it is checked and budgeted as `default`.
* Blocked capabilities and specialists are also removed from what a planner is offered.
* These rules are in addition to all existing checks. None is replaced.
* **History:** every change records before and after, **before** it is applied
  (`GET /agent-governance/permissions/history`). Removing a rule revokes it from the next check.

## 4. 6.2 Approval flow

A policy **approval rule** matches by category (`communication`, `crm_write`, `financial`, `integration`, `any`) or
tool, and sets approver level (`manager`: manager, admin or owner; `admin`: admin or owner), expiry (1 to 336 h,
default 72) and whether self-approval is allowed (default no). If several match, the strictest of each applies.
`financial` is recognised from the operation name of Zapier, Gorilla Dash and custom-connector calls. Only writes
need approval; reads and previews don't.

```
pending -> approved -> consumed | invalidated
pending -> rejected | changes_requested | cancelled | expired
```

* **Bound** to organization, requester, tool, SHA-256 of the exact input, and (in a workflow) workflow and step.
* **No duplicates:** a unique partial index over open requests. A rejected or sent-back action isn't asked again for
  24 h.
* **Decisions** (backend only): a signed-in session, not an API token or the agent service's token; same
  organization; sufficient role; not your own unless the rule allows it. One atomic update from `pending`, so
  concurrent decisions give one result. "Request changes" needs a note. An approval must be used within 24 h.
* **Execution** (Python only): one atomic update from `approved` to `consumed`, then revalidation of the approver's
  current account and role against the **current** rule. Failure marks it `invalidated`. The requester's permissions
  and business hours are checked first, so a revoked user doesn't use an approval up. Replay finds nothing to consume.
* **Cancel:** the requester or an admin. Cancelling a workflow or rejecting its step closes its requests.

**Chat:** the write is refused, a request is opened, and the user is told. After approval the user asks again; the
same user sending **exactly** the same input runs it once. A model that rewords anything makes a new request.

**Workflows:** both approvals are needed. The central request is opened when the step starts waiting. The owner's
Approve is refused (409 `policy_approval_pending` or `policy_approval_refused`) until the central one is granted. The
central approval is consumed immediately before the call, after the ledger claim. A central approval alone runs
nothing. This is the more reliable path.

**Unattended work** (scheduled reports, user `*`) can't perform a write that needs approval.

## 5. 6.3 Budget and usage controls

| Scope | Period | Managed by |
|---|---|---|
| Organization, user, agent | daily or monthly | owner or admin |
| Workflow (each, or one) and policy `maxWorkflowCredits` | total | owner or admin |
| Provider | daily or monthly | HaiVE platform admin only |

Limits are in Haive Credits and/or tokens, hard or alert-only, with an alert threshold. Periods use the policy's
`budgetTimezone`.

**No price or charge calculation changed.** Budgets take the figures `ReservationService` already computes. A test
confirms the charge is the same with and without a budget.

| Billing step | Budget step |
|---|---|
| `reserve` holds credits on the wallet | The same amount must fit every applicable hard budget, else 402 `BUDGET_LIMIT` and the wallet hold is freed |
| `reserve-execution` enlarges the hold | Only by what every budget has room for, so a delegated run is capped inside them |
| `settle` | Reserved becomes spent: exactly the credits charged, plus tokens; a provider budget takes its share |
| `release`, expiry sweep | Hold removed |
| Sweep | Reconciles holds older than 15 min whose reservation ended or was never written |

* **Concurrency:** each period has one counter document. A hold is one conditional update that checks
  `spent + reserved + amount <= limit` and writes both the total and the hold, so they can't disagree. It is
  idempotent per request. Several budgets are all-or-nothing.
* **Fail closed:** if python-agent can't reach billing and a hard budget applies, the turn is refused. Otherwise the
  existing fail-open behaviour is unchanged.
* **Alerts:** each threshold once per period, as an audit event, a server log line and a mark on the usage screen.

**What "hard limit" does and doesn't guarantee:**

1. A request starts only if its **whole hold** fits. The default hold is 25 credits
   (`RESERVATION_CEILING_CREDITS`), so a limit below that refuses everything, and the last part of a budget smaller
   than one hold can't be used by a normal chat turn.
2. A plain chat turn isn't capped mid-call (the wallet doesn't cap it either). One costing more than its hold passes
   the limit by the difference. Delegated and workflow runs are capped.
3. Tokens can't be held in advance. They are checked at admission, so concurrent requests can pass a token limit.
4. At admission, only `anthropic` provider budgets (and the providers of a delegated hold) can refuse. Other providers'
   usage is recorded at settlement only when a budget for them held the request.
5. Only AI work that already goes through `reserve` is budgeted. Backend features that call it directly get
   organization and user budgets, not agent budgets.
6. A new budget starts at zero; earlier spend isn't counted.

## 6. 6.4 Organization policy

| Setting | Effect and where enforced |
|---|---|
| Allowed and blocked agents, capabilities, tools, integrations | The organization permission rule (section 3) |
| `approvalRules` | Section 4 |
| `autonomyLevel` | `standard`: as before. `supervised`: every workflow plan waits for its owner. `assist`: dynamic delegation, no workflows. `disabled`: neither; normal chat and its fixed specialists still work. An unknown value means `disabled`. No level removes an approval |
| `maxDelegationDepth`, `maxExecutionSeconds` | Lower the dynamic engine's and workflows' limits (`org_limits.resolve`). Run time stays a soft limit |
| `maxWorkflowCredits` | A hard total per workflow, in billing |
| `businessHours` | ISO weekdays, time zone, overnight windows; for writes or all agent use; checked at execution. An unreadable setting is closed |
| `dataAccessRules` | Only the listed roles or users may have agent tools reach that data category |
| `auditRetentionDays` | 90 to 2555, default 365 |

Managed by owners and admins only. A permission list (for example `settings:manage`) can't grant it, because its
holder could widen their own access.

## 7. 6.5 Audit and compliance

**Collection** `agent_audit_events`, one chain per organization.

| Requirement | Event types |
|---|---|
| Requesting user, agent, execution | `agent_execution_started` / `_finished`, `agent_blocked`, `workflow_run_started` / `_finished`, `workflow_step_decision`, `workflow_cancelled` |
| Parent, child, specialist | `delegated_execution`, `agent_task` |
| Capability, tool, data access | `data_access` (cached reads too), `tool_blocked` |
| External writes | `external_write_started`, `external_write_finished` |
| Approvals | `approval_requested`, `_decided`, `_consumed`, `_invalidated`, `_cancelled` |
| Budgets | `budget_reserved`, `_settled`, `_released`, `_refused`, `_alert`, `_changed` |
| Governance changes | `policy_changed`, `permission_changed`, `audit_exported`, `audit_retention_applied` |

* **Fields:** organization, actor, correlation id (the billing `requestId`, or the workflow id), parent and child
  execution ids, agent, specialist, tool, category, outcome, reason, small `details`, UTC time, sequence, hashes.
* **No content:** tool results and input values are never recorded, only input field names. Text is redacted
  (keys, tokens, passwords, credentials in URLs, long digit runs) and email addresses are masked. A failed chat turn
  records the exception type only.
* **Fail behaviour:** a write that can't be recorded **doesn't run**. A read still answers. A governance change that
  can't be recorded isn't made. Other events are logged and skipped.
* **Tamper evidence:** each record holds the previous hash and an HMAC-SHA256 of itself; a signed head and a signed
  retention checkpoint mark the ends. `_id` is `<org>:<seq>`, so two writers can't take one position.
  `GET /agent-governance/audit/verify` reports alteration, gaps and a removed tail. Both services produce the same
  bytes (shared contract fixture and a cross-service test).
* **Access:** owner or admin, own organization only. Search, filters, date range, paging.
* **Export:** CSV (formula-injection safe) or JSON, at most 10,000 records (`X-Export-Truncated`), itself recorded.
* **Retention:** daily at 03:00, oldest records only, leaving a signed checkpoint, while the platform switch is on.

## 8. APIs

All under `/agent-governance` on the backend. Signed-in session only. No route takes an organization id.

| Method and path | Who |
|---|---|
| `GET /status` | Any user |
| `GET /approvals?view=mine\|to_decide\|all&status=`, `GET /approvals/:id` | Own; eligible approvers; `all` for admins |
| `POST /approvals/:id/decision` `{decision, comment}`, `/cancel` | As in section 4 |
| `GET /catalog`; `GET`, `PUT /policy` | Owner, admin |
| `GET /permissions`, `/permissions/history`; `PUT`, `DELETE /permissions/:subjectType/:subjectId` | Owner, admin |
| `GET`, `POST /budgets`; `PUT`, `DELETE /budgets/:id`; `GET /budgets/usage` | Owner, admin |
| `GET /audit`, `/audit/export?format=csv\|json`, `/audit/verify` | Owner, admin |
| `/agent-governance-admin/organizations/:organizationId/provider-budgets` (GET, POST, PUT `:id`, DELETE `:id`) | HaiVE admin login |

Changed: `POST /billing/credits/reserve` accepts optional `agentId` and `workflowId`. python-agent has no new routes.
A refused chat agent returns 403 `AGENT_NOT_PERMITTED` (stream: an `error` frame). No chat stream event type was added.

## 9. Database changes

No migration, and no existing collection or schema changed.

| New collection | Holds | Indexes and constraints |
|---|---|---|
| `agent_governance_policies` | One per organization (`_id`) | `_id` |
| `agent_permission_rules` | `_id` = `org:type:subject` | `_id` |
| `agent_approvals` | Requests, with the redacted input | **Unique partial** `dedupeKey` where `open`; listing indexes |
| `agent_audit_events`, `_heads`, `_checkpoints` | Audit chain | `_id`; organization with sequence, time, correlation |
| `governance_budgets` | Budget definitions | Unique organization, scope, scope id, period |
| `governance_budget_counters` | Spent, reserved, tokens, in-flight holds | `_id` per budget and period; `holds.requestId` |

Indexes are created on first use, so the MongoDB user must be allowed to create them. Duplicate-approval protection
depends on the partial index. Policy and rule documents are written only by the backend.

## 10. Changed files

**New:** `python-agent/app/agent/governance/` (`__init__`, `config`, `catalog`, `policy`, `context`, `gate`,
`approvals`, `workflow_hooks`, `audit`, `execution_audit`, `redaction`); `backend/src/agent-governance/` (modules,
controllers, services, guards, DTO, catalog, redaction, 3 specs, contract JSON);
`frontend/src/services/agentGovernanceService.ts`, `features/settings/useGovernanceStatus.ts`,
`features/settings/tabs/AgentGovernanceSettings.tsx` with its test, `tabs/governance/`; `python-agent/tests/`
`test_phase6_governance`, `test_phase6_workflow_governance`, `test_phase6_chat_route`, `phase6_harness`,
`cross_service_governance`, `fixtures/governance_audit_contract.json`; this file.

**Existing files modified:**

| File | Change |
|---|---|
| `tools/registry.py`, `memory/working_memory.py` | Gate at tool execution and on cached results; refusals aren't cached |
| `agent/dynamic/org_limits.py`, `master_agent.py`, `execution_report.py` | Policy limits, agent chain, narrowed discovery, execution events |
| `agent/autonomy/config.py`, `service.py`, `executor.py` | Autonomy, agent and approval checks, billing context, events |
| `routes/chat.py`, `billing/client.py` | Agent check, turn events, budget context, fail closed under a hard budget |
| `tests/phase5_harness.py` | The billing double accepts the new optional arguments |
| `backend/src/app.module.ts` | Registers the module |
| `backend/src/billing/reservation.service.ts`, `billing.controller.ts`, `billing.module.ts`, `dto/reserve-credits.dto.ts` | Budget calls around the unchanged wallet and pricing logic |
| `frontend/src/features/settings/SettingsLayout.tsx`, `settingsNav.tsx`, `routes/index.tsx`, `constants/routes.ts` | One settings entry and route |
| `deploy/env/*.env.production.example` | `AGENT_GOVERNANCE_ENABLED`, `AUDIT_HMAC_SECRET`, both empty |

All paths in the Python rows are under `python-agent/app/` except the test harness.

### Screens

Settings → **Agent governance**: Approvals (everyone who can open Settings); Policy, Permissions, Budgets & usage and
Audit history (owner, admin). The Agent Panel is unchanged: a workflow's central-approval state appears as a step
warning and as the message when Approve is refused. **Admin Haive has no new screen**; provider budgets are API only.

## 11. Test results

2026-12-01, Windows. MongoDB 8.3.4 and Redis were throwaway local instances; the `.env` database wasn't used. SMTP,
model, search and payment keys were blank and outside service URLs unreachable.

| Command | Before | After |
|---|---|---|
| `python -m unittest discover -s tests` | 827 | **909 passed**, with the platform switch off, and again on with no organization opted in |
| `npx jest --runInBand --forceExit` | 1803 passed, 7 skipped | **1834 passed, 11 skipped** (161 suites passed, 3 skipped) |
| Governance specs with the cross-service settings | | **35 passed** (26 HTTP integration, 5 contract, 4 cross-service) |
| `npx vitest run` | 89 | **96 passed** |
| Backend `tsc --noEmit`, frontend `tsc -b` | | passed |
| Backend `tsc -p tsconfig.build.json`, `vite build`, to temporary folders | | passed |
| Python `compileall` | | passed |
| Lint | | not run: no ESLint configuration |

The 11 skipped are the 7 live-AI and live-email specs and the 4 cross-service tests, which run in the third row.
Jest still doesn't exit by itself (the open Redis client noted in Phase 5), hence `--forceExit`.

New Python tests: 64 governance, 13 workflow, 5 chat route.

### What is real in the integration tests

| Suite | Real | Replaced |
|---|---|---|
| NestJS HTTP integration | Whole app, sessions, guards, validation, MongoDB, wallet and `ReservationService` | Rate-limit counter; approval requests are inserted as Python writes them |
| Python governance | MongoDB, `execute_tool`, Redis cache | The outside call behind each tool; manager decisions written directly |
| Python workflow | MongoDB, workflow engine, `execute_tool` | Models, billing, mail server |
| **Cross-service** | NestJS over HTTP, Python's real gate, billing client and tools, one MongoDB and Redis | Nothing between them. No model; with SMTP blank the email tool sends nothing |

**Running them.** Without these settings the Python database tests and the cross-service spec are skipped. The NestJS
integration spec returns early, **showing as passed**, when no MongoDB answers: look for "No local MongoDB: skipped".

```
GOVERNANCE_TEST_MONGO_URI=mongodb://127.0.0.1:<throwaway port>        # Python
MONGO_URI=mongodb://127.0.0.1:<throwaway port>/<db>                   # Jest (see jest.setup.js warning)
GOVERNANCE_CROSS_MONGO_URI=mongodb://127.0.0.1:<throwaway port>       # cross-service, no database name
GOVERNANCE_PYTHON=<path to python-agent/.venv python>
```

The cross-service spec uses the database `agent`, refuses to start if it has users, and drops it afterwards.

### Needs staging credentials (not run)

| Test | Needs |
|---|---|
| Does the model explain a refusal, and repeat an approved input exactly? Workflow planning under restrictions | Anthropic (paid; needs approval) |
| An approved email really sends once | SMTP and a controlled address |
| Approved CRM task creation | Zoho or Salesforce sandbox |
| Approval, financial and integration rules against live action names | Zapier, Gorilla Dash, a custom connector, calendar |
| Permission and data rules on live reads | Outlook, Gmail |
| Index creation, deployed env settings | The staging MongoDB user and deployment |

No browser test was run; the screens are tested in jsdom.

## 12. Security findings

### The requested cases

| Case | Covered by |
|---|---|
| Unauthorized agent execution | Chat route, tool gate and workflow tests |
| Cross-organization access | Every route over HTTP; tool, rule and audit tests |
| Privilege escalation | Role and permission-list refusals, intersection tests, forged approval reference |
| Approval replay | Replay, and 8 concurrent calls on one approval running once |
| Expired approval | Both services |
| Revocation during execution | Next call, cached result, after approval, mid-workflow |
| Concurrent budget reservation | 10 concurrent reservations |
| Budget overdraft | Same, plus the delegated cap. See the limits in section 5 |
| Audit tampering | Alteration, removal, truncation, forged checkpoint |
| Sensitive information leakage | Audit, export, usage report and approval payload |

### Found in this work and closed

| Finding | Fix |
|---|---|
| The tool cache would have served a revoked permission for 90 s | Checked on cached results too |
| **A made-up `agent_id` ran the default assistant but was checked under the made-up name**, avoiding rules and budgets on `default`. Found in review; the new test failed first | Identity resolved as `resolve_persona` resolves it |

### Existing behaviour found, not changed

Governance does not cover these:

* **`todo_eod.py` (scheduled To-Do and EOD agents) calls tools with no organization id**, so no policy, rule or audit
  applies. Passing the id would also change which data those tools can reach, so it needs its own review.
* `crew_reports.py` calls the calendar tool's handler directly, `call_copilot` calls business search directly, and
  `integration_capabilities` reads CRM source names directly (so blocking `crm` doesn't hide those names from it).
* Memories and attached documents go into the system prompt without a tool call, so data access rules don't filter
  them. Rules cover agent tool lookups, not dashboards or other pages.
* python-agent doesn't check session revocation. Keep it reachable only by the backend.
* Billing `reserve` fails open when unreachable, except under a hard budget now.

### Closed or changed by Phase 6.1

| Statement above | Now |
|---|---|
| `todo_eod.py` calls tools with no organization id | Governed by the user's own organization. Data scope unchanged |
| `crew_reports.py`, `call_copilot` and `integration_capabilities` bypass the gate | Checked |
| Fail-open and unmetered background work under a hard budget | Legacy background workflows are refused. Chat behaviour unchanged |
| MCP calls carry no agent | Agent rules apply |
| An unknown `agent_id` is checked as `default` | Refused for a governed organization |
| No notification to approvers, requesters or on budget alerts | Added |
| Provider budgets are API only | Screen in Admin Haive settings |
| Rotating the audit key breaks verification | `AUDIT_HMAC_SECRET_PREVIOUS` |
| Retention doesn't verify before removing | It does |
| Jest needs `--forceExit` | Fixed |

Also found and fixed there: request-supplied identity on `/workflows/{name}/run`, an unchecked roster on
`/reports/generate`, an unchecked `user_id` on `/documents/ingest`, and hard budgets being skipped with per-user wallets.

## 13. Remaining risks and limitations

1. **Nothing was validated with a real model or integration.** Don't enable it for customers before staging.
2. **Chat approvals depend on the model repeating the exact input.** An approval is for the same person and input in
   any chat or MCP session, not one conversation. Prefer workflows for approved writes.
3. **No notification** to approvers, requesters or on budget alerts. People have to open the screen.
4. AI-role accounts without a permission list can't open Settings, so they can't follow their requests there.
5. Fixed chat specialists get organization, role, user and selected-agent rules, but `specialist:` rules apply only to
   the dynamic engine's specialists. MCP calls carry no agent, so agent rules don't apply there.
6. Read or write for Zapier actions follows the existing name-based classification: a write misread as a read needs no
   approval. Custom-connector calls always count as writes, reads included. `financial` is a keyword match.
7. **Audit is tamper-evident, not tamper-proof.** Someone with database write access and the key can rewrite a chain;
   restoring an older signed head along with deleting newer records would also pass. For stronger assurance, copy
   heads to separate write-once storage. Retention doesn't verify the chain before removing records.
8. **Performance is unmeasured.** A governed tool call adds several reads and one or two chain writes, and writers of
   one organization take turns. The largest concurrency test is 60 writes from 12 threads.
9. `agent_approvals` holds recipients and message text (credentials removed) and has no retention rule. Budget
   counters aren't purged either.
10. A budget refusal in chat reuses the existing out-of-credits frame, so the chat screen may suggest adding credits;
    the message names the budget.
11. The export screen doesn't say when an export was cut at 10,000 records.
12. Earlier phases' open items remain.

## 14. Enabling it (staging first)

1. Review the uncommitted 2.7 to 6 work. **Deploy the backend before python-agent**: an older backend rejects the new
   reserve fields once Python's switch is on.
2. Set `AUDIT_HMAC_SECRET` identically in both services and keep it.
3. Set `AGENT_GOVERNANCE_ENABLED=1` in **both**. On one side only, either agent budgets or tool rules don't apply.
4. In a test organization, add rules, approval rules and budgets while its policy is still off, then turn it on.
5. Check: a blocked tool; a chat email that waits, is approved and sends once; a workflow needing both approvals; a
   budget of 30 credits refusing a second concurrent turn; **Check integrity** passing.
6. Rollback: turn the organization's policy off (next request), or empty the switch in both services and restart.
   Records stay in the database. Don't switch off with runs in flight; their budget holds are reconciled only once it
   is on again.

## 15. Status

| Sub-phase | Status | Missing for "Completed" |
|---|---|---|
| 6.1 Permissions | Completed in code and tested | Staging validation |
| 6.2 Approvals | Completed in code and tested, with mocked models | Real-model chat flow, live integrations, notifications |
| 6.3 Budgets | Completed in code and tested, within the limits in section 5 | Staging load, provider budget screen |
| 6.4 Policies | Completed in code and tested | Staging validation |
| 6.5 Audit | Completed in code and tested | Performance check, external anchoring if required |
