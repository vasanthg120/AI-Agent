# Dynamic agents, Phase 7.6: observability completion and staging validation

Date: 2026-12-01. No commit, push, deployment, production flag, paid model call, or price, margin, balance or
billing-rule change was made. Builds on [Phase 7](dynamic-agents-phase-7.md).

**Phase 7 is NOT production-ready.** Real Langfuse validation and staging browser validation haven't happened, and
the CRM credential risk (section 7) is open.

## 0. Status

| # | Item | Status |
|---|---|---|
| 1 | Phase 7.4 failure analytics | **COMPLETED** within section 1. Tested locally, not staging-validated |
| 2 | Phase 7.5 Langfuse | **PARTIALLY COMPLETED** |
| 3 | Global error redaction | **COMPLETED** for the paths in section 3; limits listed there |
| 4 | Real Langfuse validation | **BLOCKED**: no staging project credentials |
| 5 | AI usage coverage audit | **COMPLETED** (audit). Gaps remain; no recording or charging was added |
| 6 | Organization access | **COMPLETED**: platform admins only, unchanged |
| 7 | CRM cross-organization risk | **BLOCKED** (production blocker, behaviour unchanged) |
| 8 | Browser validation, staging | **BLOCKED**: no staging environment. A local browser check passed |
| 9 | Regression tests | **COMPLETED** |
| 9 | Performance tests | **PARTIALLY COMPLETED**: local only; 30-day cost query is a concern |

## 1. Phase 7.4: what is now captured

Records go into the existing `agent_monitor_failures`, same shape and same id derivation (a test pins two ids in both
languages). Nothing is written with `AGENT_MONITORING_ENABLED` empty.

| Source | `source` field | Category | Organization from |
|---|---|---|---|
| Chat gateway | `chat_gateway` | by error, else internal | verified socket token |
| Call to python-agent failed (unreachable, timeout, 5xx) | `chat_agent_call` | internal | token |
| Reply stream cut, or ended with no result | `chat_stream_relay` | **streaming** | token |
| Browser lost the connection mid-reply | `client_stream` | **streaming** | token |
| Backend HTTP 5xx and unexpected errors | `http:<Controller>.<method>` | by error, else internal | token, if a customer |
| All 19 backend `@Cron` jobs, and their per-organization or per-record catches | `cron:<job>` | scheduled task, database or Redis | the job's own record |
| MongoDB connection error or loss | `database` | database | platform |
| Redis connection and command errors | `redis` | Redis | platform |
| python-agent scheduled jobs and CRM source sync | job id, `crm_sync` | scheduled task | the data source |

**No duplicates:** what python-agent reports on purpose (refusal, billing stop, `error` frame) isn't recorded again;
a plain 500 is skipped when python-agent has an execution record; one error object is recorded once; failures with no
execution make one record per failure, organization and hour, written at most every 30 s per process.

**Execution ids:** the backend looks one up from the organization's own records (organization, user, conversation,
time). A failure with none is stored with an empty id and doesn't count as an "affected execution".

**Never affects the application:** the reporter is queued, never throws, holds at most 500 records and keeps them
while the database is down (lost if the process stops).

**Browser telemetry:** `POST /agent-monitoring/telemetry/stream-disconnect`. Signed-in sessions only (no API
tokens). The body allows `reason`, `conversationId` and `online`; any other field, including an organization,
execution id or message, gets 400. The conversation must be the caller's own in that organization. Limits: 20 a
minute per address and 10 per account per process.

| Browser sees | Recorded as |
|---|---|
| ping timeout, transport error, or closed while offline | `network_interruption` |
| closed while online | `connection_lost` (network or server: **the browser can't tell**) |
| server closed it | `server_disconnect` (this includes a session revoked mid-reply) |
| the app closed it, the tab closed or reloaded, or the person pressed Stop | nothing |

Server errors are the `chat_agent_call` and `chat_stream_relay` rows. A drop is only reported by a page that is still
open and can reach the backend again within about 45 s. Call Copilot's socket isn't instrumented.

**Not captured:** failures a service catches and handles without a log call at an instrumented boundary (for example
a background `.catch` outside cron jobs), WebSocket gateways other than chat, a process crash.

## 2. Phase 7.5: Langfuse

Configuration and tracing architecture are unchanged. Added: redaction before export with monitoring on or off, an
SDK `mask` as a second layer, and `python-agent/scripts/langfuse_staging_validation.py`, which runs the 14 requested
checks through the application's own tracing code with invented figures (no model call).

Remains partial because no real Langfuse server has been used.

## 3. Error redaction

Before this change a model error was stored in `agent_executions.error` and sent to Langfuse as raised whenever
monitoring was off. The OpenTelemetry span also copied the message and traceback to the console or OTLP collector.

One layer per language, held to the same cases
(`backend/src/common/security/redaction-cases.contract.json`, made-up values): `app/observability/redaction.py` and
`common/security/redact.ts`. Removed: provider and platform key shapes, JWTs, bearer and basic headers,
authorization, cookie and API-key fields, passwords, client secrets, access and refresh tokens, secrets in URLs,
credentials in any connection string, private keys, card numbers (Luhn-checked). Storage and export also mask email
addresses and international phone numbers. The audit trail's own rules are unchanged.

| Path | Applied |
|---|---|
| Model error → `agent_executions` | before storage |
| Model error, prompt and reply → Langfuse | before the SDK sees them |
| OpenTelemetry spans | error text no longer recorded; exception type kept |
| Logs, both services, tracebacks included | credentials and cards |
| Backend HTTP error responses | only unmistakable credentials; otherwise the identical body |
| python-agent error frame, tool result text, Gmail/Outlook error details | credentials |
| Delegated and workflow task errors, Zapier and CRM sync errors | before storage |
| Backend stored errors: call session, Plivo, Twilio, Langfuse test, cloud sync, email sync, EOD delivery and report, task sync | before storage |
| AI Usage screen | also on read, for rows written earlier |
| Monitoring failure records | both services; a database error's quoted values are cut. A tool's own error keeps only its type |

**Behaviour you may notice, which applies with every flag off:**

* Exported spans no longer have the exception message or traceback. Logs still do, redacted.
* Langfuse traces now mask emails and phone numbers in prompts and replies, and replace attached image or file bytes
  with `[binary omitted]`.
* A credential-shaped value in a log, error response or tool result now reads `[redacted]`.

**Limits:** redaction is pattern-based. It can't recognise a secret with no recognisable shape or field name, names,
postal addresses, or local-format phone numbers. Rows already stored aren't rewritten. Other stored error fields set
from fixed messages weren't changed. `print` output and third-party libraries that write without `logging` aren't
covered. The contract file's fake keys may trigger a repository secret scanner.

## 4. Real Langfuse validation: BLOCKED

No staging credentials were available. **None of the 14 checks has passed against a real server.**

The script was run against a throwaway local stand-in (kept outside the repository) that decodes the SDK's real
network traffic: all 14 passed, and none of the planted fake secrets appeared in the roughly 49 KB sent. This shows
the script runs and what leaves the process. It says nothing about how a real Langfuse server stores or shows it.

To run it, with a project made only for this, from `python-agent/` on a staging machine:

```
set LANGFUSE_STAGING_PUBLIC_KEY=...
set LANGFUSE_STAGING_SECRET_KEY=...
set LANGFUSE_STAGING_BASE_URL=https://cloud.langfuse.com
set LANGFUSE_VALIDATION_MONGO_URI=mongodb://<throwaway server>/langfuse_validation
python -m scripts.langfuse_staging_validation
```

`ENCRYPTION_KEY` and the rest of python-agent's environment must load as usual. It reads and writes only the named
database (its name must contain `validation`) and drops it afterwards. It never reads the application's
`langfuse_config`, and doesn't print the keys. Exit 0 = passed, 1 = failed, 2 = blocked. Then check by eye in
Langfuse: one trace per execution, the nesting, `[redacted]` in the failing call, and that Haive's trace link opens.

Known from the design: observations made while Langfuse is down aren't replayed. Not covered by the script: changing
the secret or base URL while a process runs. Verify that on staging, since the SDK may reuse a client for the same
public key until restart.

## 5. AI usage coverage

From reading the code; not verified against provider invoices. "Charged" means the backend reserves and settlement
finds this call's usage by request id.

| Call path | Usage recorded | Tokens | Cost estimate | Credits charged | Governance budget | Failures / retries |
|---|---|---|---|---|---|---|
| Chat, delegation, review, follow-ups (Anthropic) | Yes | Yes | Yes | Yes | Yes | Failures yes. Retries counted for delegated runs; SDK retries in a plain turn are invisible |
| Autonomous workflow planning and steps | Yes | Yes | Yes | Yes | Yes | Yes / yes |
| Chat fast lane (Groq) | Yes | Best effort | Yes | Yes | Not at admission (6.1) | Yes / no |
| Scheduled report crew | Yes | From the crew's totals | Yes | Where the backend reserves | Organization and user | Failures yes / internal calls not separate |
| Email analysis and drafts, customer, deal, activity, finance summary, mapping, business knowledge | Yes | Yes | Yes | Where the route is given a reserved request id | Organization, user, provider with a reservation | Each attempt traced |
| **Call Copilot** analyze, summarize, coach, voice script | Yes | Yes | Yes | **No: no request id reaches python-agent, so settling the backend's hold finds no usage and charges 0** | Hold only | Yes / yes |
| Follow-up priorities, vendor pricing comparison, role generation, chat attachment image reading, finance document extraction | Yes | Yes | Yes | No | No | Yes / yes |
| **Report structuring, EOD summary, Gmail To-Do classification** | **No** | No | No | No | No | Not as AI calls |
| **Mem0** extraction (Anthropic) and search | **No** | No | No | No | No | Logged only |
| Embeddings and reranker | No | Not captured | Local models: no provider fee | No | No | Logs |
| **Sarvam** speech-to-text (live and batch) and speech | **No** | Not applicable; duration not recorded | No | Not through usage rows | Hold only for Call Copilot upload | Backend HTTP failures now recorded |
| **ElevenLabs** speech | **No** | Characters not recorded | No | No | No | Same |
| Provider key checks, finance admin APIs | No | No inference | No | No | No | n/a |

No OpenAI, Gemini or OpenRouter call path exists, so no adapter was added. `search_tool` is a stub. No recording was
added for the gaps: new `agent_executions` rows feed plan-usage aggregation and settlement, so adding them can change
limits and charges. The Call Copilot finding comes from the code (`reservation.service.ts` settles the sum of the
matching rows) and **wasn't tested live. It needs your decision**: fixing it changes what customers pay.

## 6. Organization access

Unchanged: HaiVE platform admins only. No organization-owner view was added. Existing tests still show a customer
token with every high role getting 401. The one new customer route only writes a disconnect report; tests show an
organization or execution id in its body is rejected, and a colleague's or another organization's conversation gets
404. In the local browser, filtering by organization showed no other organization's rows.

## 7. CRM credentials: production blocker

**Confirmed.** `todo_agent` and `eod_agent` (`app/agent/todo_eod.py`, `_gather`) run tools with no organization id.
`prospectconnect.resolve_credentials(None)` then returns the global `.env` `CRM_BASE_URL` and `CRM_API_KEY`. Running
the function with fake values showed a caller with no organization gets the global CRM, whoever the user is; a caller
with an organization doesn't. So on a shared deployment with those set, any organization's To-Do or EOD run can read
that one CRM. Nothing was changed.

* **Don't deploy shared with those two settings filled.** Check the real environment, not only the example files.
  Empty settings are a stopgap, not the fix.
* **Recommended, as separate tested work:** resolve the organization from the user's own account record on the
  server, pass it into the tool state, make an unknown organization fail closed, remove the global fallback from
  agent and workflow paths, and add two-organization tests for every CRM tool and cached result. It changes which CRM
  data these agents see, so it needs its own review.

The other open items in the [6.1 document](dynamic-agents-phase-6.1-hardening.md) (section 6) and the Phase 3.1
security document weren't changed or re-verified.

## 8. Browser verification

**Staging: BLOCKED.** No staging environment is configured.

**Local (not staging):** headless Chrome against the real backend and Vite dev server, a throwaway database, data
written by python-agent's own monitoring code. The drivers were temporary and aren't in the repository.

* **44/44:** signed-out redirect, real sign-in form, all five sections, navigation, pagination, status, category,
  organization and id filters, charts, execution detail, parent-child tree, failure detail with and without an
  execution, empty states, an API error state, no page overflow at 390 and 768 px, API 401 without a token, no
  unexpected console errors, none of the seeded secrets on screen.
* **5/5 chat drop:** a real socket reply through the gateway (python-agent replaced by a stand-in that never
  finishes), WebSocket closed: one report with no message text, one `streaming` record in the right organization;
  after Stop, nothing.

Not checked: other browsers, a physical phone, reconciliation results beyond opening them, accessibility, and
populated Langfuse links.

## 9. Test results

Windows, throwaway MongoDB and Redis. The `.env` database wasn't used. Model and mail keys blank. All runs below are
after the last code change. No existing test was edited in this phase.

| Run | Phase 7 | Now |
|---|---|---|
| Python, monitoring off | 968 passed | **986 passed** |
| Python, monitoring on | 968 passed | **986 passed** |
| Python without MongoDB | 858 passed, 110 skipped | **872 passed, 114 skipped** |
| NestJS `jest --runInBand`, with MongoDB, Redis and cross-service | 1875 passed, 7 skipped | **1965 passed, 7 skipped** (live AI and email), 0 failed; 167 suites passed, 2 skipped |
| Cross-service (governance and monitoring) | 8 | included above, passed |
| Frontend `vitest run` | 112 | **121 passed** |
| `tsc` both, backend build and `vite build` to the scratch folder, Python `compileall` | passed | **passed** |

New: 18 Python, 90 NestJS (redaction, and failure capture over the whole application), 9 frontend. Lint wasn't run
(no ESLint configuration).

## 10. Performance (one Windows machine, local services; not production)

**Request-thread overhead**

| Measure | Result |
|---|---|
| Model call bookkeeping, monitoring off / on | 51 / 64 µs median, database writes stubbed |
| Redacting a prompt for Langfuse, 4 / 40 / 200 KB | 0.16 / 1.2 / 6 ms; runs only with Langfuse input capture on, and the SDK mask runs it again |
| A log line, without / with redaction | 3.6 / 11 µs |

The first version of the redaction took 93 ms for 200 KB. It was fixed before the final runs. A full chat turn
wasn't timed end to end, since no model was called; these costs are small next to a model reply.

**Ingestion:** 32 threads. Repeated starts: 200 records for 200 executions. Five failure events delivered 200 times
each: one record, 5 occurrences. Repeated finishes: every execution completed once. A burst of 4,000 events: queued
in 14 ms, written in 2.8 s, none dropped.

**Analytics API:** 100,000 executions, 302,000 usage rows, 20,000 failures, 20 organizations. Milliseconds, cache
bypassed; "ten" means ten different requests at once. All returned 200. Four pages of 100 rows repeated none.

| Endpoint | One | Ten, slowest |
|---|---|---|
| Lists, filters, overview, failure list, page 400 | 5–28 | 19–74 |
| Detail with 200 agents and 2,000 calls | 25 | 41 |
| Failure summary, 30 days | 90 | 529 |
| Observability, 30 days | 345 | 597 |
| Performance, 7 / 30 days | 217 / 703 | 1,142 / 3,815 |
| Reconciliation, 7 days | 2,804 | 4,869 |
| **Costs, 7 / 30 days** | **1,457 / 3,981** | **6,604 / 18,100** |

**Concern:** the 30-day cost query under concurrency is close to the 20 s aggregation limit and would fail with more
data. The 30 s result cache covers identical requests only. This is unchanged 7.3 code.

## 11. Files changed in this phase

The working tree also holds the uncommitted 2.7 to 7 work, so `git diff` shows more. `backend/dist` was already
modified before this phase and wasn't built into.

**New**
* backend: `common/security/` (`redact.ts`, `redacting.logger.ts`, `redaction-cases.contract.json`,
  `redact.spec.ts`); `agent-monitoring/ingest/` (`failure-reporter.ts`, `failure-capture.interceptor.ts`,
  `failure-ingest.module.ts`, `failure-ingest.integration.spec.ts`);
  `agent-monitoring/telemetry/stream-telemetry.controller.ts`
* python-agent: `app/observability/redaction.py`, `scripts/langfuse_staging_validation.py`,
  `tests/test_phase76_redaction.py`
* frontend: `services/streamTelemetry.ts`, `streamTelemetry.test.ts`
* this document

**Modified, backend**
* Wiring: `main.ts`, `app.module.ts`, `agent-monitoring.module.ts`
* Failure capture: `chat.gateway.ts`, `chat.service.ts`, `redis-cache.service.ts`,
  `failure-analytics.service.ts` (records with no execution)
* Cron hooks: audit trail, governance notifications, usage aggregation, reservation sweep, subscription renewal,
  cloud sync, payment reconciliation, email follow-up, email sync (its reply query now also reads
  `organizationId`), email SLA, provider alerts, provider usage-cost sync, Square reconciliation, store settings,
  work scheduler. A wrapper records and rethrows; catch blocks gained one line
* Stored-error redaction: call copilot, Plivo and Twilio (service and webhooks), Langfuse config, cloud
  connections, email sync, EOD delivery and report, task sync, AI usage hierarchy

**Modified, python-agent:** `main.py`, `core/langfuse_config.py`, `observability/tracing.py`,
`observability/monitoring/{__init__,errors,recorder}.py`, `integrations/{crm_mongo_sync,zapier_mcp}.py`,
`tools/registry.py`, `agent/dynamic/master_agent.py`, `agent/autonomy/executor.py`,
`routes/{chat,gmail,outlook,work_automation}.py`

**Modified, frontend:** `services/chatService.ts`, `services/agentMonitoringAdminService.ts`, `FailuresTab.tsx`

No new setting, collection, index definition or migration. The backend now creates the existing failure indexes if it
writes first.

## 12. Remaining production blockers

1. CRM global credential fallback (section 7).
2. Real Langfuse validation (section 4).
3. Staging browser and end-to-end validation (section 13).
4. Review and commit of the uncommitted 2.7 to 7.6 work.

**Decide before rollout:** Call Copilot charging 0 and the other usage gaps (section 5); the 30-day cost query
(section 10); the open 6.1 items; retention and Langfuse capture against your privacy policy.

## 13. Staging and rollback

**Staging**
1. Deploy both services with `AGENT_MONITORING_ENABLED` empty. Redaction is already active: check chat, billing, an
   integration error message, an email sync and the logs.
2. Confirm `CRM_BASE_URL` and `CRM_API_KEY` are empty.
3. Set `AGENT_MONITORING_ENABLED=true` in both. Confirm the monitoring indexes exist, including the expiry index.
4. Follow section 22 of the Phase 7 document.
5. With test accounts only, force each failure and find exactly one record: stop python-agent and send a chat;
   restart it during a reply; take the browser offline during a reply; press Stop (no record); stop Redis briefly;
   stop MongoDB briefly (written after reconnect); make one integration sync fail with a test credential. Open each
   record and its related execution, and search it and the logs for the test credential.
6. Run the Langfuse script (section 4).
7. Open all five sections on desktop and a phone, with two test organizations.
8. Compare chat response times with monitoring off and on. Time the cost screen at your real volume.

**Rollback**
* **Monitoring:** empty `AGENT_MONITORING_ENABLED` in both services and restart. Failure writes and telemetry stop
  (the browser's request is answered and ignored). Records remain and still expire.
* **Redaction, the logger, the HTTP error filter and the span change aren't behind that setting.** To roll them
  back, redeploy the previous build. Doing so brings back raw errors in storage and Langfuse, so prefer fixing
  forward.
* **Langfuse:** switch it off in Settings → Langfuse; it takes effect within a minute.
* No data migration to undo. Don't use `git reset`, `checkout` or `clean` on this working tree: it holds the
  uncommitted earlier phases.
