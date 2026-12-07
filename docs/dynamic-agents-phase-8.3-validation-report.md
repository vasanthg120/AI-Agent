# Phase 8.3: agent hierarchy end-to-end validation and request-specific Stop

**Status:** Phase 8.1 and 8.2 were validated end to end, including in a real browser, against a local stack with a scripted agent. Request-specific Stop is implemented and tested in Python, NestJS, React and the browser. One pre-existing defect remains open (§8.1). It affects only the live view when one tab runs two conversations at once, and it is not caused by Phase 8. See §10 for the readiness verdict.

Nothing was committed, pushed or deployed. No feature flag was changed. No production system or database was accessed, and no historical record was modified. No paid AI call was made: python-agent's agent run was scripted, and the model API keys in the harness were set to dummy values. The only databases written to were throwaway ones on a temporary `mongod` (127.0.0.1:27991), and they were deleted at the end. The developer's own servers (backend :3000, Vite :5173, MongoDB :27017) were not touched. `backend/dist` was not rebuilt (see §6).

## 1. Files

### Inspected

- `docs/dynamic-agents-phase-8-audit.md`, `-8-implementation-report.md`, `-8.1-implementation-report.md`, `-8.2-implementation-report.md`
- python-agent: `app/agent/cancellation.py`, `app/agent/orchestrator.py` (`run`, `_record_execution`), `app/routes/chat.py`, `app/agent/dynamic/master_agent.py` (cancel propagation to children), `app/security.py`, `app/config.py`, `tests/test_phase82_request_id.py`, `tests/test_phase7_monitoring.py`, `tests/test_dynamic_agents_master.py`, `tests/fixtures/dynamic_stream_contract.json`
- backend: `src/chat/chat.gateway.ts`, `chat.service.ts`, `stream-events.ts`, `chat-execution-history.service.ts`, `schemas/conversation.schema.ts`, the Phase 8.2 specs, `src/auth/auth.service.ts`, `src/common/redis/redis-cache.service.ts`
- frontend: `src/services/chatService.ts`, `src/stores/chatStore.ts`, `src/features/chat/components/{ChatInput,MessageBubble,AgentExecutionPanel}.tsx`, `src/features/chat/executionView.ts`, the Phase 8.2 tests

### Changed in this phase

| Layer | File | Change |
|---|---|---|
| Python | `app/agent/cancellation.py` | The registry also records each turn's request ID. `request_cancel(..., request_id=None)` cancels that turn only when an ID is given. Without one, behaviour is unchanged. |
| Python | `app/routes/chat.py` | `/chat/stream` registers the turn under its request ID before streaming and sends `{"type":"request_started","request_id":…}` as the first frame. The `done` frame carries `cancelled: true` only for a stopped turn. `CancelRequest.request_id` is optional and pattern-checked. |
| Python | `app/agent/orchestrator.py` | `run()` reuses a `cancel_event` passed in by the route and leaves its removal to the route. Otherwise it registers its own, now under the request ID, exactly as before. |
| Backend | `src/chat/stream-events.ts` | `safeRequestId` moved here (re-exported from `chat.service.ts`). `request_started` is relayed with a validated ID only. |
| Backend | `src/chat/chat.gateway.ts` | Emits `requestStarted {conversationId, requestId}`. Records each running turn on the socket that started it and removes it when the turn ends. The `cancel` handler checks a supplied `requestId` against that record. It returns `{cancelled}`. |
| Backend | `src/chat/chat.service.ts` | `cancelAgent(conversationId, jwt, requestId?)` forwards the ID and returns python-agent's answer. `cancelled` from the `done` frame is persisted and returned. |
| Backend | `src/chat/schemas/conversation.schema.ts` | Optional `ChatMessage.cancelled`. No default, no migration, nothing back-filled. |
| Frontend | `src/services/chatService.ts` | Listens for `requestStarted`. Stop sends `{conversationId, requestId}` once the ID is known, and the original `{conversationId}` otherwise. The stopped reply keeps its ID. A saved or final reply with `cancelled: true` is shown as stopped. |
| Frontend | `src/stores/chatStore.ts` | The streaming placeholder gets its `requestId` as soon as the turn starts. |
| Tests | `python-agent/tests/test_phase83_request_cancellation.py` (new, 22 tests) | `backend/src/chat/chat-request-cancellation.spec.ts` (new, 14) · 1 new real-Mongo case in `chat-request-correlation.integration.spec.ts` · `frontend/src/services/chatService.cancel.test.ts` (new, 11) · `frontend/src/features/chat/requestCancellation.test.tsx` (new, 7) |

Not changed: billing, providers, planning, the dynamic engine, the execution-history system, the socket event set (one event added), monitoring, feature flags.

## 2. Existing behaviour discovered

| Area | Finding |
|---|---|
| Request ID | Created once per turn in python-agent and never accepted from a client. It reaches the browser only with the final reply (Phase 8.2). The browser had no ID while the reply was running. |
| Existing Stop | Browser `cancel {conversationId}` → NestJS → python `/chat/stream/cancel` → `cancellation.request_cancel(conversation, user, org)` sets **every** running turn of that user in that conversation. `orchestrator.run` registers the event, and the dynamic engine passes the same event to every parent and child agent (`child_kwargs["cancel_event"]`), so children already stop with their parent. |
| Registration timing | The event was registered inside `orchestrator.run`, after memory and attachment loading. A Stop that arrived before that found nothing to cancel. Registration now happens before the first frame is sent. |
| NestJS cancel | Forwarded the conversation ID without checking it. Ownership was enforced only by python's registry. |
| Live events | Every socket event goes only to the socket that sent the message. Events carry `conversationId`, but the browser's stream handlers do not filter on it (see §8.1). |
| Composer | It refuses a second send only in the **same** conversation (`ChatInput.isStreamingCurrent`). One tab can start a request in another conversation while one is running. The Phase 8.2 report stated that one tab could never overlap requests; that is true only within one conversation. |
| History roots | `chat-execution-history.service` treats the first task without a parent as the master and hides it, so its children appear as top-level rows. This matches what the orchestrator saves. |

The change fits the existing protocol: one new SSE frame type (NestJS already dropped unknown types), one new socket event, and one optional field on two messages. No streaming rewrite was needed, so no separate design proposal was required.

## 3. Browser validation (performed)

### Setup

The validation ran on a local, isolated stack. All of it was stopped and deleted afterwards.

- **Browser:** headless Chrome 9333 with its own temporary profile. It was driven over the Chrome DevTools Protocol by a small Node script (Node 24's built-in WebSocket, nothing installed). The script recorded every socket.io frame the page sent and received.
- **Frontend:** the real React app, served by a separate Vite dev server on :5911 that pointed at the harness backend.
- **Backend:** the real NestJS app, compiled with `tsc` into a temporary folder and run on :3911. It had no `.env`, used the throwaway MongoDB, and had a minimal in-memory Redis stand-in on :6391.
- **python-agent:** the real `/chat/stream` and `/chat/stream/cancel` route functions, the real cancellation registry and real JWT checks. Only `run_agent`, billing, memory, governance and monitoring were replaced. The scripted run emits the same frame types as the engine (a parent, a child and a grandchild agent, progress, `agent_done`, verification and text), waits on the request's `cancel_event` between steps, and writes a `delegated_executions` record shaped like the orchestrator's.
- **Accounts:** two users in two organizations, created through the real `POST /auth/register`. Login went through the real login page.

### Results

| # | Scenario | Result |
|---|---|---|
| 1 | Start a request and show its hierarchy | **Passed.** `requestStarted` arrived before any text, and the live panel showed Master agent → CRM lookup → Deal history (nested) plus Email lookup (queued). The final reply's `requestId` was the same as the early one. |
| 2 | Reload and restore | **Passed.** After a full reload the same reply showed "Finished · 3 of 3", with the grandchild nested and start, end and duration on each row. The saved reply's `requestId` equalled the history record's. |
| 3 | Two overlapping requests in the same conversation, two tabs | **Passed.** Each tab saw only its own events. After reload, reply A had A's agents and reply B had B's agents. |
| 4 | **Stop A while B continues** (same conversation, two tabs) | **Passed, twice** (the second run used the final code). Tab 1 sent `cancel {conversationId, requestId: A}` and tab 2 sent nothing. The python log shows `cancel … request A -> cancelled: True` and A ended as cancelled. After A stopped, B received 3 more text chunks and 3 `agentDone` events and completed about 11 s later with its own ID. Persisted: A `{requestId: A, cancelled: true}` and B `{requestId: B}` with no `cancelled` key. History: A `cancelled` with all agents `failed/cancelled`; B `completed`. |
| 5 | Reload after cancellation | **Passed.** Reply A showed "Finished with incomplete tasks", 3 rows all "Cancelled", the parent and child nesting kept, and its partial text. Reply B showed 3 rows all "Completed". |
| 6 | Failed request | **Passed.** The user saw the failure text. The saved reply was linked by ID to the `failed` record. After reload the panel showed 3 rows marked "Failed". |
| 7 | Missing execution record | **Passed.** The reply was saved with its ID, history returned 0 records, and after reload the reply showed with no panel and no error. |
| 8 | Duplicate socket events (every agent event sent twice) | **Passed.** 6 `agent_created` and 6 `agentDone` events were received, but the panel showed exactly 3 rows (screenshot) and "3 of 3 finished", both live and after reload. |
| 9 | 600 px layout | **Passed.** For the restored, live and just-stopped views, `scrollWidth` was 600 at `innerWidth` 600 and no element extended past the edge. Rows, badges and nesting wrapped correctly. Stop at 600 px sent the request-specific payload. |
| 10 | Legacy messages without `requestId` | **Passed.** A conversation inserted without IDs got its hierarchy through the Phase 8.1 time rule. A plain reply got none, and neither showed as stopped. |
| 11 | Security against the running stack (real socket clients and tokens) | **Passed.** See §7. |
| 12 | Two requests in **one tab, two conversations** (audit of the path in §2) | **Pre-existing defect reproduced** (§8.1). The server side was correct: each conversation saved its own reply and ID. The live view was not: the second request's panel showed "5 of 6 finished" because both requests' agents were merged, and the URL kept the first conversation's ID. A reload shows the correct state. |

No browser console errors or exceptions occurred in any scenario.

Screenshots and logs are in `C:\Users\admin\AppData\Local\Temp\claude\89d3d14b09a47c5e\bdf16d67-7865-4ff2-802f-9fb792bda7f9\scratchpad\harness\out\`. That is a temporary folder: copy anything worth keeping. The harness scripts are in the parent `harness\` folder.

**What this harness does not prove:** it uses a scripted agent, not the real dynamic engine or real models, and a single NestJS and python-agent instance. §9 lists the one manual check that remains.

## 4. Request-specific cancellation

```
browser ── socket 'message' ─────────────► NestJS ── POST /chat/stream ─► python-agent
                                                                         request_id = uuid4()
                                                                         cancellation.start(conv, user, org, request_id)   ← before any frame
        ◄── 'requestStarted' {conversationId, requestId} ◄── SSE request_started {request_id}   (first frame)
            gateway records the turn on THIS socket: {conversationId, userId, organizationId}
        … live events, unchanged …
Stop ── 'cancel' {conversationId, requestId} ─► gateway: the ID must be a running turn of this socket
                                                for the same conversation, user and organization; otherwise
                                                {cancelled:false} and nothing is forwarded (no widening)
                                           ── POST /chat/stream/cancel {conversation_id, request_id} ─►
                                                python: request_id must match ^[A-Za-z0-9-]{8,64}$ (else 422);
                                                cancels only the event registered under that conversation,
                                                user, organization AND request id
                                                → that turn's parent and all its child agents stop (shared event);
                                                  other turns keep running
        ◄── 'message' {…, requestId, cancelled: true} ◄── SSE done {…, cancelled: true}
            saved: assistant message {requestId, cancelled: true}; reload shows it as stopped
```

- **The server never trusts the browser's ID.** NestJS accepts a `requestId` only if python-agent itself announced it on this socket and the turn is still running. Python accepts it only for the caller's own registered turn. Either check alone is enough to refuse a foreign ID.
- **Compatibility.** A `cancel` without `requestId` is forwarded exactly as before (conversation-wide). The browser falls back to it when Stop is pressed before `requestStarted` arrives, or when an older python-agent never sends the frame. Older pages ignore `requestStarted`. An older NestJS drops the unknown SSE frame. The extra `cancelled` field on `done` and on messages is optional. A `request_started` with a malformed ID is dropped.
- **Earlier registration.** A Stop pressed while memory or attachments are still loading now reaches the turn. Before, it was lost.
- **Persisted state.** The execution record's `cancelled` status and per-agent `failureReason: cancelled` already existed. The reply now also stores `cancelled: true`, so it reads as stopped after a reload, and it keeps its `requestId` from the moment Stop is pressed. This removes Phase 8.2 limitation 5 ("a reply stopped on the page has no ID until reload").

## 5. Test results (all actually executed)

| Command | Result |
|---|---|
| `python-agent`: `pytest tests/test_phase83_request_cancellation.py` | **22 passed** (5 subtests) |
| Mutation check: registry ignoring `request_id` | 8 of the new tests failed, as they should. The registry was then restored. |
| `python-agent`: chat-route and cancellation suites (`test_chat_identity_validation`, `test_dynamic_agents_phase29`, `test_phase6_chat_route`, `test_phase7_monitoring`, `test_phase82_request_id`, `test_dynamic_agents_master`, `test_dynamic_agents_stream_contract`) | **114 passed**, 35 skipped (database tests need `GOVERNANCE_TEST_MONGO_URI`) |
| `python-agent`: full suite `pytest tests`, with Mongo, Redis, Qdrant and backend at closed port 1 | **978 passed, 114 skipped, 451 subtests passed, 0 failed** (47 min). The skips are database tests that need `GOVERNANCE_TEST_MONGO_URI` |
| `backend`: `jest src/chat --runInBand` (throwaway Mongo) | **10 suites, 143 passed**: 14 new unit tests and 1 new real-Mongo case |
| `backend`: full `jest --runInBand`, throwaway Mongo, Redis at a closed port | 169 suites passed and 1 failed: `failure-ingest.integration.spec.ts`, 8 tests. Its assertions found extra `category: redis` failure rows (`ECONNREFUSED 127.0.0.1:1`) created by the closed-port Redis. This is environmental. |
| `backend`: the same spec with a responsive Redis stand-in | **33 passed** (this includes its chat-relay cases, which run through the changed code) |
| `backend`: full `jest --runInBand`, throwaway Mongo, Redis stand-in | **170 suites passed, 6 skipped (environment-gated); 2,033 passed, 30 skipped, 0 failed** |
| `frontend`: `vitest run` | **19 files, 197 passed** (18 new) |

## 6. Build and typecheck

| Command | Result |
|---|---|
| `backend`: `tsc --noEmit -p tsconfig.json` | no errors |
| `backend`: `tsc -p tsconfig.build.json --outDir <temp>` | succeeded. This output ran the browser harness. |
| `backend`: `nest build` | **not run.** `backend/dist` already had uncommitted changes before this phase, and `nest build` (with `deleteOutDir`) would overwrite them. Its compile step is the `tsc` build above. |
| `frontend`: `tsc --noEmit -p tsconfig.app.json` | no errors |
| `frontend`: `vite build` (run from an upper-case `C:` path) | succeeded; only the existing chunk-size warning |

## 7. Security and organization isolation

Checked against the running stack with real socket.io clients and login tokens (scenario 11):

| Attempt | Result |
|---|---|
| A user in another organization sends the right conversation ID and request ID | `{cancelled:false}`; the request was not forwarded to python-agent |
| The same user from another tab (not the socket that started the turn) | `{cancelled:false}`, not forwarded |
| The owner names the wrong conversation, an unknown ID, or an operator-shaped ID `{"$ne":null}` | `{cancelled:false}`, not forwarded, and never widened to a conversation-wide cancel |
| Direct to python-agent: same organization but a different user, same user in another organization, or a token without an organization | `{cancelled:false}` |
| Direct to python-agent: malformed `request_id`, or no token | 422 and 401 |
| After all of the above | The target was still running. Only its own socket's Stop returned `{cancelled:true}`. |
| Repeated Stop, and Stop after completion | `{cancelled:false}`; the turn had already ended and been removed |

Other findings:

- History reads (`GET …/executions`) still authorize from the token alone. The Phase 8.2 real-Mongo authorization, organization and pagination cases were re-run and passed. The new request ID grants nothing.
- Pre-existing and unchanged: `ChatService.getOrCreateConversation` and `getConversation` match on `{_id, userId}` without `organizationId`. Conversation IDs are per user, so this is not a cross-user exposure, but it is weaker than the history endpoint's organization check. Worth aligning in a later phase.
- The cancellation registry and the gateway's turn record are in-process. With several python-agent or NestJS instances, a cancel must reach the instance that runs the turn. On NestJS this is already true, because the socket that started the turn is the one that stops it. On python-agent it depends on routing, which was already the case before this phase.

## 8. Remaining limitations

1. **Pre-existing defect: one tab, two conversations at once, live view only.** The browser's per-turn socket handlers (`chatService.streamReply`) don't filter events by turn. When a request runs in conversation X and the user starts another in conversation Y in the same tab, both handlers process both streams. Y's live panel shows X's agents as well, the first final reply settles both handlers, and the URL can keep X's ID. Saved data and every reload are correct (verified). This phase hardened Stop for this case: Stop names the conversation from `requestStarted` and fails closed instead of cancelling the other conversation, which was the old behaviour. **Proposed fix (Phase 8.4):** filter by `conversationId` until `requestStarted`, then by `requestId`. The gateway already knows the ID and can add it to every later event. That is a contained change, but it touches every stream handler, so it was left for a separate decision.
2. **Stop before `requestStarted`** uses the original conversation-wide cancel. The window is short (the frame is sent right after billing reservation), but if another tab has a turn running in the same conversation, both stop. This is the same as before this phase.
3. **Only the tab that started a request can stop it.** Another tab of the same user cannot, by design.
4. **Repeated Stop clicks** are harmless. Only the first one does anything; the button disappears after it.
5. **Wording on restored panels:** "3 of 3 finished" counts cancelled agents as finished. The status line ("Finished with incomplete tasks") and the footer ("combined the results of 0 of 3 agents") are correct. This wording predates this phase.
6. Phase 8.2 limitations 2 to 4, 6 and 7 still apply: completion-order message ordering, no live history while a request runs, the legacy time-rule fallback, and thinner restored panels.

## 9. Manual testing (non-production only)

Rebuild and restart the backend (`nest build`; note that this rewrites `backend/dist`). Start python-agent with dynamic agents enabled against a **non-production** database. Use the Vite dev server.

1. Open one conversation in two tabs. In tab 1 send a task that needs several specialists; in tab 2 send another within a few seconds.
2. Press **Stop** in tab 1 while both are running. DevTools → Network → WS should show `cancel` with `requestId` equal to the `requestStarted` event of tab 1. Tab 2 must keep streaming and finish normally.
3. Reload. Tab 1's reply reads as stopped and its agents as "Cancelled". Tab 2's reply has its own completed hierarchy. In `GET /chat/conversations/<id>`, the stopped reply has `cancelled: true`.
4. Repeat Stop on a request whose children are running. In python-agent's log, no child of the stopped request should start new model calls after the Stop.
5. At a window width of 600 px, repeat step 2 and check that there is no horizontal scroll.

This is the one check the harness could not do: the real engine and real models (step 4). It makes model calls, so run it only where that is acceptable.

## 10. Is Phase 8 ready to be marked complete?

**Yes for its stated scope, with one condition and one follow-up.**

- Every Phase 8.1 and 8.2 behaviour was validated in a real browser on a real stack (scripted agent only), and the browser checklist the 8.2 report left open has now been run. Request-specific Stop works: a stopped request stops with all its child agents while another request in the same conversation continues. It is enforced server-side at two layers, persisted, and shown correctly after a reload. All suites pass.
- **Condition:** run the real-engine check in §9, step 4, once in a non-production environment. This harness never ran the real dynamic engine.
- **Follow-up, not a blocker:** fix the pre-existing one-tab, two-conversation live-view defect (§8.1). It is cosmetic and temporary: saved data and reloads are correct. If running two conversations at once in one tab is a supported workflow, fix it before announcing the feature.
