# Phase 8 – Agent Hierarchy UI: audit

Audited before any change. Status: **Complete**, **Partial**, **Missing**, **Broken**, **Needs validation**.

## What exists

| Area | Where |
|---|---|
| Master agent, planning, recursive delegation, parent/child ids | `python-agent/app/agent/dynamic/master_agent.py`, `task_plan.py`, `agent_context.py` |
| Specialist profiles / factory | `specialist_profiles.py`, `selection.py`, `dynamic_agent.py` |
| Safe user-facing stream contract | `python-agent/app/agent/dynamic/stream_events.py` (whitelisted fields only; pinned by `tests/fixtures/dynamic_stream_contract.json`) |
| Gateway mirror | `backend/src/chat/stream-events.ts`, `chat.gateway.ts` (`agentActivity`, `agentDone`, `progress`) |
| Chat hierarchy panel | `frontend/src/features/chat/components/AgentExecutionPanel.tsx`, `executionView.ts`, `chatService.ts`, `stores/chatStore.ts`, `MessageBubble.tsx` |
| Persisted trace | `delegated_executions` (`execution_report.py`: taskId, parentTaskId, status, timings, org-scoped) |
| Admin tree | `admin-haive/agent-monitoring/ExecutionDetailDrawer.tsx` (`AgentTree`), `backend/src/agent-monitoring/execution-monitor.service.ts` (admin only) |
| Cancellation | chat "Stop" → gateway `cancel` → `POST /chat/stream/cancel` → `cancellation.request_cancel(conversation, user, organization)` |
| Tests | `executionView.test.tsx`, `executionBudget.test.tsx`, `executionCatalog.test.tsx`, `chatStore.execution.test.ts`, Python `test_dynamic_agents_*` |

## Requirements

| # | Requirement | Status | Evidence / note |
|---|---|---|---|
| 1 | Master agent shown at top | Complete | Panel header "Master agent" with stage and progress |
| 2 | Child specialists beneath it | Complete | `agentTree()` |
| 3 | Nested (recursive) children | Complete | `agentTree()` recurses on `parent_id`; indented with border |
| 4 | Parent/child task relationship | Complete | `summary`, `parentId` |
| 5 | Dependencies | Complete | "Waiting for …", "Uses results from …" |
| 6 | Final aggregated result | Partial | Result is the chat reply itself; no statement of how it was combined → **added** |
| 7 | Status set | Partial | Cancelled shown as a failure with reason → **fixed** (`displayStatus`) |
| 8 | Live updates via existing stream | Complete | Reuses `agentActivity`; no polling added |
| 9 | Start/end time, duration per agent | Missing (backend) | Not in the stream; stored only in `delegated_executions` and not user-readable |
| 10 | Subtask count | Missing | **added** (counts nested descendants) |
| 11 | Expand / collapse | Missing | **added** per parent |
| 12 | Agent detail view | Missing in chat | **added** inline, from stream fields only |
| 13 | No sensitive exposure | Complete | `stream_events.py` drops tasks, results, reasoning, tool args |
| 14 | Cancel control | Complete | Existing Stop, user+organization scoped server side; no second button added |
| 15 | Org isolation / authz | Complete | Stream is per authenticated socket; cancel keyed by user + organization |
| 16 | Survives reload / history | **Missing** | Panel is built from live events only. Nothing user-facing reads `delegated_executions` |
| 17 | Duplicate / malformed events | Complete | Returns same object; covered by existing tests, extended |
| 18 | Retry / approve / resume / delete | Not added | Out of scope by the brief |

## Decision needed (not done)

Rows 9 and 16 need a **new user-scoped read endpoint** over `delegated_executions` (NestJS, filtered by the token's organization and user, task text excluded) plus a mapping between stream ids (`dyn-…`) and `taskId`. That is a backend/API decision beyond the brief's "reuse existing APIs", so it was not built.
