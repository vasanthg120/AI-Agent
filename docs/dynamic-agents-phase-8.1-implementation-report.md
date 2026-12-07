# Phase 8.1 – Persistent agent hierarchy and execution timing: implementation report

**Status: implemented and automatically tested. Not validated in a browser, so Phase 8 is NOT marked complete.** See §10 and §11.
Nothing was committed, pushed or deployed. No feature flag was changed. No production system or data was touched.

## 1. Audit findings

| Question | Finding |
|---|---|
| Is there data to restore? | Yes. `delegated_executions` has one document per request (`python-agent/app/agent/dynamic/execution_report.py`): `requestId`, `organizationId`, `userId`, `conversationId`, `status`, `startedAt`, `completedAt`, and `tasks[]` with `taskId`, `parentTaskId`, `agentRole`, `dependencies`, `status`, `failureReason`, `retryCount`, `startedAt`, `completedAt`. |
| Can an existing API read it? | No. The module docstring says "Nothing in the app reads this collection over HTTP yet". The only readers are the admin monitoring service and billing (admin / internal). |
| Do ids line up with the live stream? | Yes. The stream's `agent_id` is the task's `taskId` (`orchestrator._report_final_states`). The master agent is the one task with no `parentTaskId`; the stream has no row for it. |
| Ownership model | A conversation belongs to `{_id, userId}` (`ChatService.getConversation`) and also stores `organizationId`. The execution record carries `organizationId`, `userId` and `conversationId`. All three can be checked from the server-side token, so ownership **can** be established safely. No need to stop. |
| Auth pattern | `ChatController`: `JwtAuthGuard` + `@Permission('ai_agent')`; `JwtPayload` gives `sub` and `organizationId` (resolved from the database per request). |
| Timestamps persisted? | Per task `startedAt` / `completedAt` are saved from `agent.started_at` / `agent.finished_at`. **Gap:** only leaf agents set them. An agent that only coordinates children (a container) never did, so its times were always null. |
| Is the record written while running? | No. It is upserted once, when the request ends (`orchestrator._record_execution`, in a `finally`, so cancelled and failed runs are saved too). **A running agent is never in history.** |
| Is a message linked to its record? | No. Messages store no `requestId`, and NestJS never sees it. |
| Existing weakness found | `GET /chat/conversations/:id` casts the id without validating it. Not changed (out of scope); the new endpoint validates. |

## 2. Endpoint

New (no existing endpoint could be extended): `GET /chat/conversations/:id/executions`, in the existing `ChatController`. Read-only. No new collection, no duplicate storage.

## 3. API request and response

```
GET /chat/conversations/66a1f0c2e4b0a1b2c3d4e5f6/executions?limit=10&before=<cursor>
Authorization: Bearer <session token>
```

`limit`: 1–25, default 10 (anything else is clamped). `before`: 24-hex cursor from the previous page. There are no organization or user parameters.

```json
{
  "conversationId": "66a1f0c2e4b0a1b2c3d4e5f6",
  "executions": [
    {
      "requestId": "req-1",
      "status": "completed",
      "startedAt": "2026-01-01T10:00:00.000Z",
      "completedAt": "2026-01-01T10:00:10.000Z",
      "durationMs": 10000,
      "truncated": false,
      "agents": [
        { "id": "dyn-a", "name": "Research", "parentId": null, "dependsOn": [],
          "status": "completed", "reason": null, "attempt": 0,
          "startedAt": "2026-01-01T10:00:01.000Z", "completedAt": "2026-01-01T10:00:04.000Z", "durationMs": 3000 },
        { "id": "dyn-b", "name": "Market", "parentId": "dyn-a", "dependsOn": ["dyn-a"],
          "status": "failed", "reason": "cancelled", "attempt": 1,
          "startedAt": "2026-01-01T10:00:02.000Z", "completedAt": "2026-01-01T10:00:03.000Z", "durationMs": 1000 }
      ]
    }
  ],
  "nextCursor": null
}
```

Executions are oldest-first within a page; pages go back in time (`nextCursor` is the `_id` of the oldest one returned, or `null`). Errors: `400` malformed id or cursor (before any database access), `404` for a conversation that is missing or not yours (indistinguishable), and `404` if the token has no organization or user.

## 4. Authorization and organization isolation

`backend/src/chat/chat-execution-history.service.ts`:
1. `userId` and `organizationId` come only from the verified token (`user.sub`, `user.organizationId`). The service signature cannot accept either from the request.
2. The conversation must be found by `{_id, userId}` (the same rule chat already uses), and if it records an organization it must equal the token's.
3. Executions are then filtered on **all of** `organizationId`, `userId` and `conversationId`. Another user in the same organization (even for the same conversation id) gets nothing.
4. The conversation id and cursor must be 24 hex characters, so operators like `{"$ne":null}` can't reach a query.
5. Field exposure uses a Mongo **projection allow-list**, not a deny-list: the stored record also holds costs and calls, and those are never read. No task text, results, prompts, tool input, costs, budget, calls, verification evidence or selection reasons are returned.

User-to-user access inside an organization is **not** permitted (no existing rule allows it); admins have their own existing monitoring endpoints.

## 5. Schema changes

None to any Mongo schema or collection. The only backend data change is that new records now carry timing for container agents (§7); old records are untouched.

## 6. Modified files

Backend (NestJS)
- `backend/src/chat/chat-execution-history.service.ts` (new)
- `backend/src/chat/chat-execution-history.spec.ts` (new, 18 tests)
- `backend/src/chat/chat.controller.ts` (route + constructor dependency)
- `backend/src/chat/chat.module.ts` (provider)
- `backend/src/chat/chat-agent-id-authorization.spec.ts`, `chat-ai-access-control.spec.ts` (one-line constructor argument for the new dependency)

Python
- `python-agent/app/agent/dynamic/master_agent.py` (+5 lines: container start/end times)
- `python-agent/tests/test_phase81_execution_timing.py` (new, 4 tests)

Frontend
- `frontend/src/types/chat.ts`, `frontend/src/services/chatService.ts` (`getExecutionHistory`), `frontend/src/stores/chatStore.ts` (`executionHistory`, `loadExecutionHistory`, refresh on completion)
- `frontend/src/features/chat/executionView.ts` (`viewFromHistory`, `mergeExecution`, `attachHistory`, `formatClock`, `formatAgentDuration`)
- `frontend/src/features/chat/components/AgentExecutionPanel.tsx` (timing lines and details)
- `frontend/src/features/chat/components/ExecutionHistoryNotice.tsx` (new), `MessageList.tsx` (notice)
- `frontend/src/features/chat/executionHistory.test.tsx` (new, 25 tests)

`nest build` rewrote tracked files in `backend/dist/chat`; those were reverted so no build output is in the diff.

## 7. Timestamp handling

- Start: set when an agent's first attempt begins (existing) and, new, when a container agent begins coordinating (`master_agent.py`). Set with `x = x or now`, so an existing valid time is never overwritten.
- End: leaf agents set it in a `finally` (completed, failed, cancelled, timed out). Containers set it when their children's outcomes are in.
- `durationMs` is **computed** from the two stored times (`end − start`), never copied from a stored value and never guessed. Missing, malformed or out-of-order times give `null`.
- A running or unfinished agent has `completedAt: null` and `durationMs: null`, even if a stale end time is stored on it. An agent that never started has neither.
- Old records are returned as stored; container agents in them simply have `null` times. Nothing is back-filled.
- Live socket events carry no times and the client never invents any (no `Date.now()` stamping). Times appear after the saved record exists: on reload, or just after a reply finishes (one best-effort refresh).

## 8. Frontend history and live-event merge

- Opening a conversation loads its messages, then (non-blocking) up to 4 pages × 25 executions. Each is matched to a reply: first by agent id (ids are unique per run), otherwise by the first unclaimed reply written at or after the request ended (2 s clock tolerance). One record never goes to two replies; replies that already have a live view are not given another.
- One view per reply: `mergeExecution` keys agents by id, so duplicates are impossible. A finished status is never taken back by either side; an unfinished live status yields to the saved final state; times come from the saved record and a null never overwrites a known time; live-only facts (lookups, notes, checks, specialist) are kept. Cancelled stays Cancelled.
- A socket event arriving before, during or after the fetch is safe: the history result is applied to the messages as they are at that moment, and the streaming reply is never touched by time matching.
- Loading shows "Loading agent activity…"; failure shows "Saved agent activity could not be loaded" with Retry; a conversation with no delegated replies shows nothing (deliberately no "empty" banner on every ordinary chat).
- Unchanged: expand/collapse, details, dependencies, retries, budget line, Stop and the socket path.

## 9. Tests (actually run)

| Command | Result |
|---|---|
| `cd backend && npx jest src/chat` | **7 suites, 92 tests passed** (18 new) |
| `cd backend && npx tsc --noEmit -p tsconfig.json` | no errors |
| `cd backend && npx nest build` | succeeded (output reverted) |
| `cd frontend && npx vitest run` | **15 files, 157 tests passed** (25 new) |
| `cd frontend && npx tsc --noEmit -p tsconfig.app.json` | no errors |
| `cd frontend && npx vite build` | succeeded (existing chunk-size warning only) |
| `cd python-agent && PYTHONPATH="tests;." .venv/Scripts/python.exe -m pytest tests/test_phase81_execution_timing.py` | 4 passed |
| `... pytest tests -k "dynamic or phase or execution or master"` | 703 passed, 114 skipped, 247 deselected |

The container-timing test was shown to **fail without** the `master_agent.py` change and pass with it.

Coverage of your lists: security 1–11 are in `chat-execution-history.spec.ts` (including cross-org, cross-user, cross-conversation, malformed ids/cursors, paging, sensitive-field absence, running/completed/failed/cancelled timing, legacy and malformed records); frontend 1–11 are in `executionHistory.test.tsx` (mobile is a structural CSS assertion).

**Not run:** the full NestJS and Python suites (some specs wipe whole collections in the `.env` database, so they were not run against it), ESLint (no flat config), any real-Mongo test of the new query (the spec uses an in-memory collection that applies the filter, sort and limit), and any real browser.

## 10. Remaining limitations

1. **Not browser-tested.** Reload persistence, timing and layout have only been checked by automated tests.
2. **A running request is not in history.** The record is written when it ends. Reloading mid-run shows the live panel as lost, as before; it appears once the run finishes.
3. **Reply matching is by agent id or clock, not by a stored link.** Messages carry no request id. Two overlapping turns in one conversation, or clock skew above 2 s between services, could attach a record to the wrong reply or none. A durable fix is to store `requestId` on the assistant message (a chat schema and stream change, so not done here).
4. **A restored panel is thinner than a live one.** The record has no task summary, specialist, lookups, validation or budget (the stored budget includes money). Restored rows show name, status, nesting, dependencies, retries, failure reason and timing.
5. Only the 100 most recent executions of a conversation are restored (4 pages × 25), and at most 100 agents per execution.
6. Agents skipped before they started (for example budget exhausted) have no times, by design.
7. A conversation stored without an organization is still authorized by its owner, as existing chat does; its executions are still filtered by the token's organization.
8. Malformed ids return 400, and the existing `GET /chat/conversations/:id` still does not validate its id (left as is).

## 11. Manual testing instructions (local or staging only)

1. Start the stack locally with `DYNAMIC_AGENTS_ENABLED` on in a **non-production** environment.
2. Send a request that delegates to several nested agents. Watch the live panel, then wait for the reply to finish. After a moment each row should gain "Started … · Ended … · Ns".
3. Reload the page and open the conversation. Expect "Loading agent activity…", then the panel on that reply with the same nesting, statuses and times. Open **Details** on a row and check Started / Ended / Duration.
4. Send a second delegated request and press **Stop** mid-run. Cancelled tasks should read "Cancelled" live and after a reload, each with an end time.
5. Open DevTools → Network: confirm the history call is `GET /chat/conversations/<id>/executions` with only `limit` / `before`, and that the response has no task text, costs or prompts.
6. Try the same URL with a conversation id from another account, and with `abc`: expect 404 and 400.
7. Block that request in DevTools and reload: expect the error notice and Retry, with chat still working.
8. Narrow the window below 600 px: rows and timing lines should wrap with no horizontal scroll.
9. Send an ordinary (non-delegated) message: no panel and no history notice.

Only once steps 2–8 pass in a real browser should Phase 8 be marked complete.
