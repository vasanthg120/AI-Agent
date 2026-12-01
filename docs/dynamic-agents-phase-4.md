# Dynamic delegation: Phase 4 (agent capability expansion)

**No paid model call, commit, push, deployment, credential change or feature-flag change was made.** Every test fakes
the model. Nothing here shows how Claude uses the new planner fields, or how good its selections are.

## 1. Initial codebase audit

Baseline before any Phase 4 edit, on top of the uncommitted 2.8 to 3 work: Python 570 passed.

## 2. Existing features reused

| Area | Where |
|---|---|
| Master Agent: plan, decompose or run directly, ask for clarification | `master_agent.py`, `plan_dynamic_delegation` |
| Agent Factory: per-agent tools, instructions, limits, validated tasks | `master_agent._build_children`, `task_plan.py` |
| Dependencies, parallel tasks, duplicate and circular task refusal | `task_plan.py`, `_run_children`, `_TaskRegistry` |
| Help requests (specialist, context, retry, conflict), one extra turn | `collaboration.py`, `_collaborate` |
| Depth, agent, call, token, cost and time limits | `limits.py`, `org_limits.py`, `usage_limiter.py`, `spend_ledger.py` |
| Sub-agents only read or preview, default deny | `tool_policy.py`, `registry.execute_tool` |
| Least-privilege context, retries, cancellation | `agent_context.py`, `retry_policy.py`, `cancellation.py` |
| Status checks, one reviewer rerun, code-appended disclosure | `verification.py`, `orchestrator._with_note` |
| Execution trace, safe stream events, agent panel | `execution_report.py`, `stream_events.py(.ts)`, `AgentExecutionPanel.tsx` |

## 3. Already implemented before Phase 4

Most of 4.4: dependencies, parallel execution, handoff of a prerequisite's result, blockers, help requests, depth and
shared budget enforcement, retries, partial completion, cancellation, and the block on writes by sub-agents. Of 4.5:
status-based verification, the reviewer pass, one rerun, and the note naming unfinished work. Of 4.3: planning,
direct execution and clarification.

## 4. Missing capabilities identified

| Phase | Gap |
|---|---|
| 4.1 | No registry; `required_capabilities` was free text; no connection check before planning |
| 4.2 | No reusable specialist profiles for delegation (`agent/specialists.py` is the older fan-out; unchanged) |
| 4.3 | No catalog, confidence, missing-capability report or recorded reason for a choice |
| 4.4 | A help request couldn't name a specialist type |
| 4.5 | No structured findings, duplicate or conflict detection, source references or approval-pending report |

## How it is switched on

A **third gate**, `DYNAMIC_AGENTS_SPECIALISTS_ENABLED` (default off), is read in `runner.py`. It applies only after
`DYNAMIC_AGENTS_ENABLED` and the organization's opt-in. With it off, the planner and reviewer tool schemas and
prompts are byte-identical to the pre-Phase-4 snapshot (19,465 bytes compared), and no new event or trace field is
produced.

## 5. Phase 4.1: capability registry

`capabilities.py`: `Capability` and `CapabilityRegistry` (register, update with a higher version, disable, enable,
get, list by organization scope). Registration refuses duplicates by id or name, unknown tools, **any tool the tool
policy never lets a sub-agent hold**, and malformed permissions, scope, constraints or version. 19 built-in entries.

`availability.discover` narrows them for one request:

| Filter | Source |
|---|---|
| Connections | Read-only MongoDB checks per tool. No network call or token refresh. A failed check is "unverified" |
| User permissions | `users.roles` and `users.permissions`, same rule as `accessModeOf`. Unreadable or another organization's record: none |
| Organization | `dynamicAgentsSettings.disabledCapabilities`, `organization_scope` |
| Selected agent | Only tools the request already holds |

A tool is removed from delegation when it is definitely not connected, or when every capability covering it is
disabled or not permitted. Discovery never adds a tool. `invoice_payment_status` is registered as **unsupported**
because no agent tool reads invoices or payments. `web_search` (stub) and `employee_lookup` (hard-coded sample
people) are always unavailable.

## 6. Phase 4.2: specialist factory

`specialist_profiles.py`: 11 validated, versioned profiles (sales, CRM, finance, marketing, research, analytics,
communication, document, customer support, integration, HR). A profile is configuration for the existing factory;
there is no second execution engine. An applied profile **intersects** the planned tools with its own and the
parent's, takes the tighter limits, gets no planning call of its own (it may still ask for help once), and adds its
fixed instructions to the system prompt. The planner's per-task instructions stay in the task turn, as in Phase 3.
HR is unavailable while the employee directory is sample data. A new specialist is one `register()` call.

## 7. Phase 4.3: intelligent selection

The planner gets the request's catalog and, with the flag on, extra fields (`task_analysis`, `specialist`,
`selection_confidence`, `selection_reason`). `selection.py` decides what is honoured:

| Planner's choice | Result |
|---|---|
| Available, confidence 0.5 or more, or none given | That specialist |
| Confidence below 0.5, or an unknown id | Ordinary sub-agent (never wider than the plan and parent) |
| Registered but unavailable | Task not run; dependents blocked; reason shown |
| None named | Matched on required capability ids, only if it keeps every requested tool |
| "simple" with one independent sub-task | Handled directly, no sub-agent |

Needed but unavailable capabilities are computed from the registry and appended to the reply by code. The same task
text can't go to two specialists. The decision (ids, confidence, code) is stored; the planner's free-text reason is
not.

## 8. Phase 4.4: collaboration

The engine is unchanged apart from one addition: a specialist help request may name a specialist. The helper goes
through the same factory and **can only hold tools the requester holds**, so it cannot hand off across domains by
gaining tools. Cross-domain work is done with planned dependencies. The other 4.4 requirements were already present
and now have tests with specialists active.

## 9. Phase 4.5: result aggregation

`aggregation.py`, in code with no extra model call:

* **Sources:** every lookup's tool, data source or app label, outcome (`data`, `unavailable`, `failed`, `blocked`,
  `preview`, `not_run`) and time.
* **Findings:** an optional block sub-agents add, stripped from every visible result and graded
  `confirmed_in_source`, `tool_backed`, `unsupported` or `assumption`.
* **Duplicates and conflicts:** same subject, metric and period. A conflict is resolved only if one value alone
  appears in retrieved data, or both come from the same source with dates present in that data. Otherwise the reply
  shows both.
* **Honest status:** a preview, or lookups that returned no data (with no prerequisite input), makes a task partial.
  A "not connected" reply no longer counts as data (Phase 3 risk 2, on this path only).
* **Final reply:** one synthesis gets the graded findings. Code appends unavailable capabilities, specialists not
  run, approvals needed and unresolved conflicts.

`confirmed_in_source` means the value appears in the data. **It does not show the value belongs to that subject.**

## 10. Files

| Created | Modified |
|---|---|
| `dynamic/{capabilities,availability,specialist_profiles,selection,aggregation}.py` | `dynamic/{master_agent,dynamic_agent,task_plan,collaboration,runner,org_limits,stream_events,execution_report}.py` |
| `tests/phase4_harness.py`, `tests/test_dynamic_agents_phase4{,_selection,_collaboration,_aggregation,_e2e}.py` | `agent/orchestrator.py`, `agent/anthropic_client.py` |
| `backend/src/chat/chat-agent-capabilities.spec.ts` | `chat/{stream-events,chat.gateway}.ts`, `organizations/` DTO, service, schema, one spec (tests added) |
| `frontend/src/features/chat/executionCatalog.test.tsx` | `types/chat.ts`, `executionView.ts`, `AgentExecutionPanel.tsx` |

No file was deleted and no existing test line was removed or changed. `graph.py`, `tool_policy.py`, `verification.py`,
billing and the existing tools are unchanged by Phase 4.

## 11. Database changes and indexes

No new collection, index or migration.

* `organizations.dynamicAgentsSettings` may hold `disabledSpecialists` and `disabledCapabilities` (the field was
  already a free object; existing documents are unaffected).
* `delegated_executions` gains, only with the flag on: `selection`, `aggregation` (counts), and per task `selection`
  and `lookups` (tool, outcome, time). No values, arguments or results.
* New **reads** with the flag on: `users`, `crm_data_sources`, `integration_credentials`, `outlook_connections`,
  `gmail_connections`.

## 12. API and streaming changes

No new route. `PUT /organizations/dynamic-agents-settings` (owner/admin, as before) accepts two optional id lists;
an empty list clears one.

All stream changes are additive and absent with the flag off. The existing contract fixtures are unchanged.

| Event | Addition |
|---|---|
| `agent_catalog` (new) | `{specialists: [{name, capabilities}]}`, available ones only |
| `agent_created`, `agent_report` entries | `specialist`, `selection` (`planner`/`matched`), `confidence` (`high`/`medium`) |
| `agent_verification` | `conflicts`, `unresolved_conflicts`, `approvals_pending`, `unavailable` |

Older clients ignore unknown events and fields. Duplicate events add no rows, and the final report rebuilds a missed
one. Reconnect and ordering behaviour is unchanged.

The panel now shows the chosen specialist and how it was chosen, dependencies, available specialists, and what
needs attention. Hierarchy, progress, budget and failed tasks were already there.

## 13. Security and permission controls

* A capability or profile can only remove access. Writes by sub-agents stay blocked at `execute_tool`.
* Permission checks fail closed. The reflection round after delegation is held to the same discovered scope.
* Planner ids are validated against the registry. Event fields are allow-listed in Python and again in NestJS.
* Connection-check and user-lookup errors log the exception type only.

Found and fixed while building: those two logs first included full tracebacks, which could carry connection details;
and the reflection round would have regained tools that discovery had removed.

**Limit of the permission control:** it covers the specialist delegation path only. Normal chat, the older fixed
fan-out, and the restricted fallback used if the engine fails before any work don't apply `User.permissions` to tool
choice; this is as before.

## 14. Test commands and results

2026-11-30, Windows. Throwaway MongoDB on port 27099, stopped afterwards. Python had blank credentials and
unreachable service URLs; Jest had blank SMTP.

| Command | Before | After |
|---|---|---|
| `python -m unittest discover -s tests` | 570 passed | **687 passed** (117 new) |
| `npx jest --runInBand` | 1703 passed, 7 skipped (Phase 3 record) | **1716 passed, 7 skipped** (13 new) |
| `npx vitest run` | 72 passed | **77 passed** (5 new) |
| `tsc --noEmit` (backend), `tsc -b` (frontend) | | passed |
| `tsc -p tsconfig.build.json`, `vite build`, to a temporary directory | | passed (existing chunk-size warning) |
| Lint | | **not run:** no ESLint config file was found for either app |

* The 7 skipped tests are the live-AI and live-email specs.
* After reporting all suites passed, Jest did not exit and was stopped. That run pointed `REDIS_URL` at a closed port;
  that this was the cause was not confirmed.
* New Python tests: registry and profiles 32, selection 27, collaboration 20, aggregation and stream 26, end to end
  12 (your ten scenarios, a simple request, and another organization's cancel).
* End to end starts at `orchestrator.run` and uses the real engine, tool loop and reply code; models, tool backends,
  connection checks and settings are faked. It does not cover the HTTP route, billing calls or a browser.
* Separate check on real MongoDB documents: access modes, connection detection, organization separation and a
  connection needing re-authorisation behaved as expected.
* Seven safeguards (permissions, tool removal, unavailable specialists, disclosure, conflicts, previews, missing
  capabilities) were each disabled in memory; tests failed for every one.

## 15. Known limitations

* No invoice or payment data. "Customers with overdue invoices" gets CRM and quote work plus a plain statement that
  invoices can't be checked.
* That statement depends on the planner naming the capability. Code can't infer an unnamed need.
* Confidence is the planner's own, uncalibrated. Intent is requested but not stored or enforced. Selection sees the
  agent and depth limits, not the remaining money.
* Conflict detection needs findings with matching subject, metric and period wording. Differently worded or prose-only
  conflicts rely on the optional model reviewer.
* "Not connected" and preview detection match the current tools' wording.
* Turning off a **specialist** stops its profile; it doesn't revoke tools. To withhold a tool, disable every
  capability that covers it (`crm_quote` is in two). A request judged "simple" runs directly with the permitted tools.
* Organization-specific custom AI roles are not offered as specialists.
* No settings screen for the disabled lists, and no catalog view outside a delegated request's panel. The panel
  doesn't show rejected selections, and wasn't viewed in a browser.
* Connections aren't verified live, so an expired token can still look connected until a lookup fails. Settings are
  cached for 60 seconds.

## 16. Remaining risks

1. **No real-model validation.** Selection quality, findings-block compliance and false "partial" results are unknown.
2. **Cost:** with the flag on, a planning request is about 6,900 characters (roughly 1,700 tokens) longer. Specialists
   and the findings instruction add sub-agent tokens, while specialists skip their own planning call. Net effect unmeasured.
3. More replies may say "partly completed", because previews and empty lookups now count.
4. Existing, unchanged: `outlook_lookup`, `gmail_lookup` and `calendar_tool` return sample data when the app client id
   is unset, and `employee_lookup` always does. Specialist discovery excludes them; **normal chat still returns them.**
5. Phase 3 risks 1, 3 and 4 and the 2.9 items are still open, including `reserve-execution` accepting a user token.

## 17. Manual testing (local or staging; model calls cost money and need approval)

1. In a test organization, set `DYNAMIC_AGENTS_ENABLED=true`, opt it in with `{"enabled": true}`, leave the new flag
   unset, and confirm delegation behaves as before.
2. Set `DYNAMIC_AGENTS_SPECIALISTS_ENABLED=true` and restart the agent service. Restart the backend so it has the
   new relay and settings code.
3. Ask: "Find customers who have overdue invoices and prepare a follow-up report." Expect a statement that invoices
   can't be checked, and no invented figures.
4. As a user without `customers:view`, ask for CRM data: no CRM lookup should run.
5. Ask for a follow-up task in a connected Zoho or Salesforce source: only a preview, flagged as needing approval.
6. Send `{"disabledSpecialists": ["finance"]}`, wait 60 seconds, then confirm Finance is absent from the panel list.
7. Stop a running request and confirm unfinished agents don't show as completed.
8. Ask a one-lookup question and confirm no sub-agent is created.

## 18. Deployment prerequisites

* Deploy backend and frontend before or with the agent service. An older backend drops the new events and fields.
* Keep `DYNAMIC_AGENTS_SPECIALISTS_ENABLED` unset until staging validation passes. Unsetting it and restarting the
  agent service rolls Phase 4 behaviour back.
* No migration. Resolve or accept the Phase 3 `reserve-execution` risk before enabling delegation at all.

## 19. Next steps

1. Review and commit the 2.8 to 4 work, which is all still uncommitted.
2. Decide the `reserve-execution` risk.
3. With approval to spend, run staging validation with the new flag off and on; compare selections, cost and "partial"
   rates.
4. Decide whether normal chat should also apply user permissions and stop returning sample data.
5. If invoices matter, add a read-only invoice tool, classify it in `tool_policy.py`, add its connection check, and
   change that capability from unsupported.
6. Add the settings screen, then pilot with one organization and a low cost limit.
