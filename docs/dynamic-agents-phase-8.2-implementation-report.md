# Phase 8.2: request ID correlation, real-database validation and browser verification

**Status:** Parts 1, 2, 3 and 5 are implemented and tested. Part 4 (browser validation) was **not performed**; see §8. **Phase 8 is therefore not complete.** It still needs the manual browser run in §8.

Nothing was committed, pushed or deployed. No feature flag was changed. No production system, production database or customer database was accessed. The only databases written to were a throwaway `mongod` started for this work (§6).

## 1. Audit findings

| Question | Finding |
|---|---|
| Does a request ID already exist? | Yes. `python-agent/app/routes/chat.py` generates `request_id = str(uuid.uuid4())` for every `/chat` and `/chat/stream` turn. That one value is already the billing reservation key, the monitoring execution ID, the governance correlation ID and the `delegated_executions.requestId`. |
| Is it ever client-supplied? | No. `ChatRequest` has no request ID field, so the ID is minted server-side after the caller is authenticated. |
| Do child agents inherit it? | Yes, structurally. `orchestrator._record_execution` writes one `delegated_executions` document per request (`execution_report.build(request_id=ledger.request_id, …)`), and every parent and child agent is an entry in that document's `tasks[]`. A child agent cannot have a different request ID. |
| What was missing? | The ID never left python-agent. The `done` frame, the `error` frame and `ChatResponse` did not carry it, so NestJS could not store it and the assistant message had no link to its record. |
| Are overlapping turns stored safely? | The two turns each load the conversation, push their messages and `save()`. Mongoose turns a push-only change into `$push`, so neither save overwrites the other. This had never been checked against a real database; it is now (§6). |
| Live events with overlapping turns | Every socket event goes only to the socket that sent the message (`client.emit`). Two tabs therefore never see each other's events. Within one tab the composer refuses a second send while a reply streams (`ChatInput.isStreamingCurrent`). |
| Indexes on `delegated_executions` | Only `{completedAt: -1}`, created by monitoring when monitoring is on. The Phase 8.1 history query (equality on `organizationId`, `userId`, `conversationId`, sorted by `_id`) was a collection scan. |
| Cancellation | `/chat/stream/cancel` cancels **all** of the caller's running turns in that conversation (`cancellation.request_cancel`). This is pre-existing and unchanged (§9). |

No architectural decision was needed. The existing server-generated ID is reused end to end.

## 2. Request ID lifecycle

```
browser ── socket 'message' {message, conversationId, agentId, attachmentIds}   (no request id: none is accepted)
  │
NestJS ChatGateway → ChatService.sendMessageStreaming
  │      POST python-agent /chat/stream {user_id, conversation_id, message, agent_id, attachment_ids}
  ▼
python-agent chat_stream: request_id = uuid4()   ← the only place an ID is created
  ├─ billing reserve / settle (request_id)                       (unchanged)
  ├─ run_agent(state["request_id"])
  │     └─ dynamic delegation → delegated_executions {requestId, organizationId, userId, conversationId,
  │                                                     tasks: [master, child, grandchild …]}   (unchanged)
  └─ SSE 'done'  {reply, tools_used, suggestions, request_id}      ← NEW field
     SSE 'error' {message, request_id}                             ← NEW field (a failed run is still recorded)
  ▼
NestJS: safeRequestId() (uuid-shaped string, 8–64 of [A-Za-z0-9-], else dropped)
  ├─ conversation.messages.push({role:'assistant', …, requestId})   ← NEW optional field
  └─ socket 'message' {conversationId, reply, toolsUsed, suggestions, requestId}   ← NEW optional field
  ▼
browser: the finished reply keeps requestId; its saved record is linked by it.
reload: GET /chat/conversations/:id returns messages[].requestId; GET …/executions returns executions[].requestId;
        attachHistory links the two by exact equality.
```

The non-streaming REST path (`POST /chat`) does the same through `ChatResponse.request_id`.

### Matching rules (`frontend/src/features/chat/executionView.ts`, `attachHistory`)

1. **Exact request ID.** A reply saved with a `requestId` gets the record with that ID and no other. Records repeated in a response are applied once, keyed by `requestId`.
2. **A record named by a reply belongs only to that reply.** It never reaches another reply through the fallback rules. A reply that has its own ID never takes a different record, and an empty record still claims its reply.
3. **Fallback for legacy data only.** Phase 8.1's agent-ID rule and then its clock rule apply only to replies without an ID. The clock rule is further limited to replies **before** the first reply in the conversation that has an ID. A later reply without one is either a reply python-agent never answered (so it has no record) or one stopped on this page, and a stopped reply is matched by its live agent IDs.
4. **Agents are de-duplicated by ID** (`mergeExecution`, `viewFromHistory`, unchanged), so repeated history loads, reconnects and the completion refresh never add copies.

### Security

- The ID is generated only by python-agent. The browser's socket payload and python-agent's `ChatRequest` have no request ID field, and a test shows a client-supplied `requestId`/`request_id` is neither forwarded nor stored.
- The ID grants nothing. `GET /chat/conversations/:id/executions` still authorizes every read from the token alone (conversation owned by `sub`, filtered on the token's `organizationId`, `userId` and `conversationId`). The frontend only uses the ID to pair records the server already returned to replies the server already returned. A reply carrying someone else's ID simply matches nothing (tested).
- NestJS stores the ID only if it matches `^[A-Za-z0-9-]{8,64}$`, so an object such as `{"$ne": null}` or any other malformed value is dropped and never stored or echoed. The frontend applies the same check when reading.

## 3. Schema and database changes

| Change | Kind | Backward compatibility |
|---|---|---|
| `ChatMessage.requestId?: string` (`backend/src/chat/schemas/conversation.schema.ts`) | Optional field, no default | Existing messages are not rewritten. A save that appends a new turn leaves older messages exactly as stored (verified on real Mongo: no `requestId` key appears on them). No migration. |
| Index `chat_execution_history` on `delegated_executions` `{organizationId: 1, userId: 1, conversationId: 1, _id: -1}` | New index, created idempotently by `ChatExecutionHistoryService.onModuleInit` | Changes no documents. Failure to create it only logs a warning; the endpoint still works, more slowly. |
| `ChatResponse.request_id: str \| None = None` (python-agent) | Optional response field | Callers that ignore it are unaffected. |
| `request_id` on SSE `done` / `error` frames | Additive JSON key | NestJS ignored unknown keys before; the frontend socket contract is unchanged except the optional `requestId` on `message`. |

**Not done, deliberately:** no request IDs were fabricated or back-filled for old messages, nothing was deleted or rewritten, and no destructive migration was added. Messages need no index for `requestId`, because matching is done on the already-authorized result set and no query filters on it.

**Index evidence (real MongoDB 8.3, §6):** `explain('executionStats')` for the history query over 50 records gave `IXSCAN` on `chat_execution_history` with no `COLLSCAN` and no in-memory `SORT` stage: `docsExamined=11 keysExamined=11 returned=11` for `limit(11)`.

**Operational note:** the index is created when the backend starts. On a very large existing `delegated_executions` collection, the first start builds it online, using MongoDB's default index-build behaviour.

## 4. API behaviour

- `GET /chat/conversations/:id/executions`: unchanged contract (Phase 8.1). It is now index-backed.
- `GET /chat/conversations/:id`: each assistant message saved from now on also has `requestId`. Older messages are unchanged.
- Socket `message` (final reply): it may now include `requestId`. Older clients ignore it.
- `POST /chat` (REST): its result may now include `requestId`.
- No endpoint accepts a request ID as input.

## 5. Modified files (this phase)

Python
- `python-agent/app/routes/chat.py`: `request_id` on the `done` and `error` frames and on `ChatResponse`.
- `python-agent/app/models/schemas.py`: optional `ChatResponse.request_id`.
- `python-agent/tests/test_phase82_request_id.py` (new, 6 tests).

Backend (NestJS)
- `backend/src/chat/schemas/conversation.schema.ts`: optional `ChatMessage.requestId`.
- `backend/src/chat/chat.service.ts`: `safeRequestId`; ID carried from `done`/`error`/REST into `finishTurn`, persisted, and returned.
- `backend/src/chat/chat-execution-history.service.ts`: `onModuleInit` index, `HISTORY_INDEX`, `HISTORY_INDEX_NAME`. This file was new in Phase 8.1 and is still uncommitted.
- `backend/src/chat/chat-request-correlation.spec.ts` (new, 25 unit tests).
- `backend/src/chat/chat-request-correlation.integration.spec.ts` (new, 11 real-MongoDB tests).

Frontend
- `frontend/src/types/chat.ts`: `ChatMessage.requestId`.
- `frontend/src/services/chatService.ts`: reads `requestId` from saved messages and from the final socket event, with validation.
- `frontend/src/features/chat/executionView.ts`: `attachHistory` request-ID matching, de-duplication and fallback limits.
- `frontend/src/features/chat/executionCorrelation.test.tsx` (new, 17 tests).
- `frontend/src/services/chatService.requestId.test.ts` (new, 5 tests).

Not changed: AI providers, planning, the LangGraph integration, billing and wallet logic, integrations, To-Do/EOD, feature flags, the socket event set, the Stop button and cancellation. `nest build` rewrote tracked files in `backend/dist`; they were restored (`git checkout -- backend/dist`), so no build output is in the diff.

## 6. Real MongoDB integration validation

**Setup:** a throwaway `mongod` (MongoDB 8.3) on `127.0.0.1:27991`, with an empty data directory in the session's temporary folder. It was started for this work and is unrelated to the dev MongoDB on 27017, which was not touched.

**Safety:** `chat-request-correlation.integration.spec.ts` runs only when `CHAT_HISTORY_TEST_MONGO_URI` is set and never reads `.env`'s `MONGO_URI`. It refuses unless the database name starts with `chat_it_` and the database is empty, and it drops that database afterwards. During the run `MONGO_URI`/`MONGODB_URI` also pointed at the throwaway server, `SMTP_*` were blank and `REDIS_URL` pointed at a closed port.

It drives the **real** `ChatService` and `ChatExecutionHistoryService` over real Mongoose. Only the python-agent HTTP stream is faked. Cases and results:

| Case | Result |
|---|---|
| Request ID saved on the assistant reply (not the user message), equal to the history record's `requestId`, and returned by `getConversation` | passed |
| **Two overlapping requests in one conversation** (A starts first and finishes last; B finishes first): all 4 messages kept, no save lost, each reply has its own ID; their overlapping records come back under their own IDs | passed |
| Legacy conversation inserted raw: appending a new turn leaves old messages byte-for-byte as stored, with no `requestId` | passed |
| python-agent sends no ID: reply saved without one | passed |
| Authorized: nested child and grandchild agents with durations; no `SECRET`, cost, budget or call data in the response | passed |
| Unauthorized user with the conversation ID: 404; another user's records in that conversation never shown to the owner | passed |
| Different organization token: 404; token with no organization: 404; other-org records never returned | passed |
| Multiple executions and pagination (7 records, page size 3): pages `[4,5,6] [1,2,3] [0]`, no repeats, none lost, another conversation's record excluded | passed |
| Missing timestamps, running execution, stale end on a running agent, malformed date: all `null`, nothing invented | passed |
| Operator-shaped conversation ID or cursor: refused before Mongo | passed |
| Index exists with the expected key, re-creation is idempotent, and the query plan is `IXSCAN` with no `COLLSCAN`/`SORT` | passed |

## 7. Tests actually run

| Command | Result |
|---|---|
| `cd backend && npx jest src/chat --runInBand` with `CHAT_HISTORY_TEST_MONGO_URI=mongodb://127.0.0.1:27991/chat_it_phase82`, `MONGO_URI`/`MONGODB_URI=mongodb://127.0.0.1:27991/chat_it_attach`, SMTP blank | **9 suites, 128 tests passed** (36 new; includes the existing real-Mongo `chat-attachments.spec.ts`, which needs a database and so also ran against the throwaway server) |
| `cd backend && npx tsc --noEmit -p tsconfig.json` | no errors |
| `cd backend && npx nest build` | succeeded (output restored) |
| `cd frontend && npx vitest run` | **17 files, 179 tests passed** (22 new) |
| `cd frontend && npx tsc --noEmit -p tsconfig.app.json` | no errors |
| `cd frontend && npx vite build` | succeeded (existing chunk-size warning only) |
| `cd python-agent && PYTHONPATH="tests;." pytest tests/test_phase82_request_id.py tests/test_phase6_chat_route.py tests/test_phase7_monitoring.py tests/test_dynamic_agents_phase29.py tests/test_dynamic_agents_stream_contract.py` (Mongo, Redis, Qdrant and backend URLs at closed port 1) | 69 passed, 35 skipped (database tests without `GOVERNANCE_TEST_MONGO_URI`) |
| `cd python-agent && PYTHONPATH="tests;." pytest tests` (same isolation) | **956 passed, 114 skipped**, 446 subtests passed, 0 failed (46 min). Skips are database tests without `GOVERNANCE_TEST_MONGO_URI` |

The first Jest run, with Mongo pointed at a closed port, showed `chat-attachments.spec.ts` failing only because it needs a real database. With the throwaway server it passes. One assertion in my own new tests was wrong (a default parameter turned an "organization missing" token into a valid one); it was corrected, not the code under test.

**Not run:** the full NestJS suite outside `src/chat` (unchanged code; some specs wipe whole collections), ESLint (no flat config in the repo), and any browser.

## 8. Browser validation (Part 4): NOT PERFORMED

None of the 12 browser checks was performed in this session. The reasons:

1. This session has no browser automation tool, and Playwright is not installed in the repository.
2. python-agent was not running locally (nothing on port 8000). A real multi-agent request needs it running with dynamic agents enabled, which makes **paid model calls** and writes to the dev database.
3. The backend running on port 3000 was the developer's own `node dist/main` process, built before these changes. Testing them requires restarting it.

None of these was done without the developer, so **no browser result is claimed.** Every behaviour in the list is covered by automated tests (§6, §7), but those are not a substitute for the run below.

### Manual browser checklist (local only)

Prerequisites: rebuild and restart the backend, start python-agent with `DYNAMIC_AGENTS_ENABLED` on in a **non-production** environment, and use the Vite dev server.

| # | Step | Expected |
|---|---|---|
| 1–3 | Send a task that needs several specialists; watch the panel; wait for the reply | Live hierarchy as before; after completion each row gains "Started … · Ended … · Ns" |
| 4–5 | Reload, reopen the conversation | Same hierarchy under the same reply. DevTools → Network: `GET /chat/conversations/<id>` shows `requestId` on that reply, equal to `executions[].requestId` |
| 6 | Open **Details** on rows | Start, end and duration match the saved record; no duration for unfinished agents |
| 7–8 | Open the conversation in **two tabs**, send a delegated task in each within a second or two, wait for both, reload | Each tab's live panel shows only its own agents; after reload each hierarchy sits under its own reply |
| 9 | Stop a delegated reply mid-run | Generation stops; cancelled agents read "Cancelled"; after reload the reply and its cancelled agents are linked by ID. Note: with two overlapping turns in one conversation, Stop cancels both (§9.1) |
| 10 | Force a failure (for example, stop python-agent mid-run) | Reply shows the failure text; if a record was saved it is linked by ID after reload |
| 11 | Narrow the window below 600 px | Rows and timing wrap with no horizontal scroll |
| 12 | Reload twice; toggle the network offline and back mid-run | No agent appears twice |

Phase 8 can be marked complete only when these pass.

## 9. Remaining limitations

1. **Stop cancels every running turn of yours in that conversation.** `/chat/stream/cancel` is keyed by conversation and owner, not by request. With two overlapping turns in one conversation, Stop in one tab also stops the other. This is pre-existing and unchanged. A per-request cancel would need the request ID sent to the browser before the reply finishes (a new early stream frame). That is a protocol change left for a decision.
2. **Overlapping turns in one tab** are still prevented by the composer, as before. If they were allowed, the socket handlers would need a per-turn routing token; that was not added.
3. **Message order with overlapping turns follows completion order.** Each turn's user message and reply are appended together when the turn finishes, so the turn that finishes first is shown first. Nothing is lost (verified on real Mongo).
4. **A running request is not in history.** It is written when it ends (Phase 8.1, unchanged).
5. **A reply stopped on the page has no ID until reload.** The browser drops the stream on Stop, so the saved reply's ID arrives only with the reloaded conversation. Until then it is linked by its live agent IDs, as in Phase 8.1.
6. **Legacy replies** (saved before this phase) still use the Phase 8.1 agent-ID/clock fallback, with its known weakness for overlapping turns. No ID is invented for them.
7. Restored panels remain thinner than live ones (no task text, specialist, lookups or budget), and at most 100 executions per conversation are loaded (Phase 8.1, unchanged).

## 10. Conclusion

Request-to-execution correlation is implemented with the existing server-generated request ID. It is persisted on the assistant reply, inherited by every parent and child agent through the single execution record, and used for exact matching, with a safe, narrowed fallback for legacy data. It was validated against a real throwaway MongoDB, including overlapping requests and authorization.

**Phase 8 still requires validation.** The browser checklist in §8 has not been performed and must pass in a real browser before Phase 8 is marked complete.
