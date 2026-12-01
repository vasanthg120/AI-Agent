# Dynamic agents, Phase 6.1: governance hardening

Date: 2026-12-01. No commit, push, deployment, production flag, paid model call, or price or charge change was made.
Every test fakes the model. Nothing here was tried with a real model, mail server, CRM or browser.

Builds on [Phase 6](dynamic-agents-phase-6.md). "Governed" means `AGENT_GOVERNANCE_ENABLED` is on **and** the
organization's policy is enabled.

## 1. Security findings and fixes

### Applies whether or not governance is on

| # | Finding | Fix |
|---|---|---|
| S1 | `POST /workflows/{name}/run` (python-agent) let the request body **override `user_id` and `organization_id`**. A holder of any valid token who could reach the service could run a workflow as another user or against another organization's CRM | Identity comes from the token and is applied last. No caller in the repository sent another identity |
| S2 | `POST /reports/generate` read the Outlook calendar and activity counts of **any `user_ids` sent to it** | The list is narrowed to accounts whose own record is in the report's organization. If records can't be read, nobody is included. The backend's own roster is unchanged by this |
| S3 | `POST /documents/ingest` didn't check the form's `user_id` against the token, so a document could be indexed and summarized as another user | Same check chat already uses. The backend always sends the signed-in user's own id |
| S4 | The Redis cache client was never closed, so its reconnect timers kept Jest and any closing process alive | Closed on module destroy; shutdown hooks turned on in `main.ts` |

### Governed organizations only

| # | Finding | Fix |
|---|---|---|
| G1 | To-Do, EOD, morning/EOD report workflows and document summaries ran tools **with no organization id, so no rule, approval or audit applied** | The governing organization comes from server code or the user's own account record. It is used for governance only: **which data a tool reads is unchanged** |
| G2 | The scheduled report ignored agent rules | Checked as the `store_manager` agent with organization and agent rules (no person asks for it) |
| G3 | The report read calendars without the tool gate | The same policy check, audited, before each read |
| G4 | Legacy background workflows spend AI usage with no credit reservation, so **a hard budget didn't stop them** | Refused for an organization with a hard organization, user, agent or provider budget |
| G5 | An unknown agent id was checked as `default`, so it still ran the unrestricted assistant when `default` was allowed | Refused (`unknown_agent`), in chat, workflows and MCP |
| G6 | MCP calls carried no agent, so agent rules never applied there | A locked `agent_user` connection applies its agent's rules. Every other unbound call applies the `default` agent's rules |
| G7 | `integration_capabilities` listed CRM source names even when `crm_source_records` was blocked | Checked before listing |
| G8 | Call Copilot's context search didn't check policy | Checked; refused means the call starts with empty context |
| G9 | With `BILLING_ORG_SCOPED_WALLETS=false`, backend AI features passed the user id as the wallet key, **so every hard budget was skipped** | The budget lookup takes the organization from the user's record. The wallet that pays is unchanged |
| G10 | Retention deleted old audit records without verifying them, which could destroy evidence of tampering | Records are verified first; a broken stretch is kept and logged |
| G11 | No way to rotate the audit key without breaking verification | `AUDIT_HMAC_SECRET_PREVIOUS` (section 5) |
| G12 | The platform provider-budget API accepted an organization that doesn't exist | 404 |

## 2. Governance coverage matrix

**Enforced**: policy is checked before the work. **Partial**: only what is listed. **Not enforced**: outside governance.
"Budget" is a hold made before the model call.

| Entry point | Agent and tool rules | Approval | Budget | Status |
|---|---|---|---|---|
| Chat `/chat`, `/chat/stream` and their sub-agents | Agent at start; every tool and cached result | Yes | Yes, with agent | Enforced |
| Autonomous workflows (`/agent-workflows`) | Agent, then every step and call | Owner and central | Yes, with agent and workflow | Enforced |
| MCP `/mcp` | Every tool; agent rules (G6) | Yes | No model call of its own | Enforced |
| Scheduled morning/EOD report (store cron and "run now") | Agent, research search, calendar | Reads only | Organization and the roster's first user | Enforced. Activity counts come from the backend, not a tool |
| `todo_agent`, `eod_agent`, `crm_follow_up_check`, `morning_brief`, `eod_report`, `summarize_document` | Start check and every tool | Yes (a person's request can be approved; unattended can't) | Unmetered, so refused under a hard budget | Enforced |
| Call Copilot context | Search policy | Reads only | Backend reservation | Enforced |
| Other backend AI features (email intelligence and follow-ups, SLA drafts, finance, customer and deal analysis, business knowledge, mapping, Call Copilot analysis, EOD summary) | **Not agents: agent and tool rules don't apply** | Their own flows | Organization, user and provider | Partial |
| Automatic To-Do and EOD (`work-automation` cron): task sync | No | n/a | No AI in the sync | Not enforced: deterministic product feature |
| Gmail To-Do classification `/work/gmail-actions` | No | n/a | **No reservation, no budget** | Not enforced (section 6) |
| EOD delivery `/work/send-mail`, `MailService` report and notification email | No | No | No AI | Not enforced: system delivery, recipients unchanged (section 6) |
| Memory and attachments in the system prompt, Mem0 extraction | No | n/a | Not metered | Not enforced |
| `/reports/structure`, direct calls to python-agent model routes | No | n/a | Only if the backend reserved | Partial: keep python-agent reachable by the backend only |
| Schedulers for CRM and RAG sync, email sync, SLA, payments, finance providers | Not agent execution | n/a | AI they request goes through the rows above | Not applicable |

## 3. Behaviour to expect

With governance off, nothing in G1 to G12 runs: no extra database read, same reserve request, same replies.
S1 to S4 always apply.

With an organization governed:

* A rule on the `default` agent now also reaches MCP and background work.
* A business-hours rule with scope **all** now refuses a scheduled report outside those hours. The morning report
  runs 30 minutes **before** opening.
* A data access rule applies to the scheduled report, which acts as no person. The report then says that source
  wasn't permitted.
* Any hard budget (except workflow budgets) stops the legacy background workflows, including the automatic summary of
  an uploaded document. The upload itself still works.
* A conversation saved with a deleted or draft agent is refused until another agent is chosen.

Report recipients, reporting lines and which records each report or tool reads are unchanged, apart from S2.

## 4. Budgets: what is and isn't capped

Reservations are atomic and all-or-nothing across budgets; settle and release act once. Delegated and workflow runs
are capped at their hold. Prices come only from the server's tables. No price or margin changed.

**These can't be known or capped before a model call:**

| Case | Effect |
|---|---|
| A plain chat turn or backend AI feature costing more than its hold | Passes the limit by the difference. The next request is refused |
| Tokens | Checked at admission only; concurrent requests can pass a token limit |
| Failed or cancelled turn without delegation | Released and not charged, as before. The provider's cost isn't counted in any budget |
| Model retries inside one turn | Counted at settlement from what was recorded; no extra hold |
| Providers other than Anthropic | Not checked at admission; usage counted only if the request held that budget |
| Gmail classification, Mem0, embeddings, transcription outside a reservation, the unmetered routes above | Not counted |
| Billing unreachable with no hard budget | Runs unmetered, as before |

## 5. Audit integrity

* **Key:** the same `AUDIT_HMAC_SECRET` (32 characters or more) in both services; only the backend verifies. A shared
  fixture and the cross-service test check that both produce the same bytes. The value is never returned or logged.
  If no record verifies, **Check integrity** says to compare the two settings.
* **Rotation:** stop **both** services; set the new `AUDIT_HMAC_SECRET` in both; append the old value to the backend's
  `AUDIT_HMAC_SECRET_PREVIOUS` (oldest first; `jwt-derived` if there was no dedicated secret, and keep that
  `JWT_SECRET` unchanged); start the backend, then python-agent. A record signed with an older key after a newer one
  is reported, so a rolling restart with two keys would be flagged permanently.
* **A leaked key** must not be listed: anyone holding a listed key could rewrite the older part of a chain. Records
  signed with it will then fail verification. Export them first.
* **Missing records:** gaps, a removed tail and a missing head are reported. Removing a whole chain together with its
  head and checkpoint isn't detectable without a copy kept elsewhere.
* **Access and export:** owner or admin, own organization, signed-in session. Exports are recorded, capped at 10,000.
* **Retention:** unchanged schedule; now keeps records that don't verify (G10). A skipped run is only in the server log.

## 6. Decisions still yours

These were left as they are because changing them would change product behaviour or recipients.

1. **EOD email** (`/work/send-mail` and platform email) ignores tool rules. Blocking it would only push delivery to
   the platform mail fallback.
2. **Gmail To-Do classification** has no credit reservation. Adding one would change what customers are charged.
3. **Background tools still read with no organization id** (G1 changed governance only). `todo_agent` and
   `eod_agent` CRM lookups therefore use the same credentials as before, which for a caller with no organization is
   the global `.env` CRM when one is configured. On a multi-organization deployment, leave `CRM_BASE_URL` and
   `CRM_API_KEY` empty, or approve passing the user's organization to these tools.
4. **Provider budget screen location.** It is in **Admin Haive → Settings → Provider Budgets**, not the
   organization's Agent governance screen: customers are never shown provider names, and the API accepts only a HaiVE
   admin login.

## 7. Notifications

`GovernanceNotificationsService` runs each minute through the existing `NotificationsService` (in-app, plus email and
push according to the person's preferences and the organization's policy). With governance on, **this can send email.**

| Event | To |
|---|---|
| Approval waiting | Active owners and admins, and managers for a manager-level rule; not the requester unless self-approval is allowed |
| Approved, rejected, changes requested | The requester |
| Expired | The requester |
| Budget threshold or limit | Owners and admins; the person for a user budget. Never for provider budgets |

At most 25 recipients each. Only the action's name is included, never its input. Each notice is claimed before it is
sent, so it is sent at most once; a failed send isn't retried. News older than 24 hours isn't announced. There is no
advance "about to expire" reminder.

## 8. Provider budget administration

Daily or monthly credit and token limits per organization and provider, with spent, reserved and remaining. The screen
warns when there is no usage data, when a provider isn't checked at admission, when the organization isn't governed,
and when the data can't be loaded. New read-only route: `GET .../provider-budgets/status`. The existing responses
gained `remainingCredits`, `remainingTokens` and `enforcedAtStart`.

## 9. Changed files

| Area | Files |
|---|---|
| python-agent | `agent/governance/gate.py`, `agent/governance/policy.py`, `agent/crew_reports.py`, `routes/reports.py`, `routes/workflows.py`, `routes/documents.py`, `routes/call_copilot.py`, `workflows/engine.py`, `workflows/definitions.py`, `mcp_server.py`, `tools/integration_capabilities_tool.py`; new `tests/test_phase61_scheduled_governance.py` |
| backend | `billing/reservation.service.ts`, `agent-governance/` (`audit-trail`, `approvals`, `budgets-admin` services, admin controller, module, new `governance-notifications.service.ts`, integration spec), `common/redis/redis-cache.service.ts` with a new spec, `main.ts`, `work-automation/work-automation.integration.spec.ts` (skip reporting only), new `test/mongo-reachable.ts` |
| frontend | new `features/admin-haive/ProviderBudgetsTab.tsx` and test, new `services/providerBudgetAdminService.ts`, `features/admin-haive/AdminSettingsPage.tsx` (one tab) |
| deploy and docs | `deploy/env/backend.env.production.example`, this file, `dynamic-agents-phase-6.md` |

No database migration. New fields: `notified` on `agent_approvals`, `notifiedAlerts` on `governance_budget_counters`.

## 10. Test results

2026-12-01, Windows. Throwaway local MongoDB 8.3 and Redis 8.8; the `.env` database wasn't used. Mail, model, search
and payment keys were blank and outside service URLs unreachable.

| Run | Baseline | After |
|---|---|---|
| Python, governance switch off | 909 passed | **932 passed**, 0 skipped |
| Python, switch on | | **932 passed**, 0 skipped |
| Python without a test database | | 852 passed, **80 skipped** |
| NestJS `jest --runInBand`, **no `--forceExit`**, with MongoDB, Redis and cross-service | 1833 passed, 1 failed, 11 skipped (with `--forceExit`) | **1850 passed, 7 skipped**, 0 failed (163 suites passed, 2 skipped). **Exited by itself**, exit code 0 |
| Governance and work-automation integration specs without MongoDB | reported as passed | **40 skipped** |
| `vitest run` | | **101 passed** |
| Backend `tsc --noEmit` and build to a temporary folder; frontend `tsc -b` and `vite build` to a temporary folder; Python `compileall` | | passed |
| Lint | | not run: no ESLint configuration |

* The 7 skipped are the live-AI and live-email specs. The 4 cross-service tests ran and passed.
* The baseline failure is in `vendor-profitability-transactions.spec.ts`: three invoices came back in another order.
  It passed in the final run, so it is intermittent. This work didn't touch that code.
* New tests: 23 Python (scheduled and background execution, organization isolation, revocation, MCP), 8 NestJS
  integration (notifications, per-user wallets, provider budgets, key rotation, retention), 4 Redis lifecycle,
  5 frontend. The Redis unavailable and reconnect cases use local sockets; the real-server case needs
  `REDIS_TEST_URL` and is shown as skipped without it.
* Concurrent budget, approval replay and permission revocation tests from Phase 6 ran in these suites.

```
GOVERNANCE_TEST_MONGO_URI=mongodb://127.0.0.1:<throwaway port>        # Python
MONGO_URI=mongodb://127.0.0.1:<throwaway port>/<db>                   # Jest (see jest.setup.js warning)
REDIS_TEST_URL=redis://127.0.0.1:<throwaway port>/0                   # real Redis case
GOVERNANCE_CROSS_MONGO_URI=mongodb://127.0.0.1:<throwaway port>       # cross-service, no database name
GOVERNANCE_PYTHON=<path to python-agent/.venv python>
```

## 11. Deployment

Nothing was deployed. When you choose to:

1. Review the uncommitted 2.7 to 6.1 work. The committed `backend/dist` files weren't rebuilt by this work.
2. Deploy the **backend first**, then python-agent. Keep python-agent reachable only by the backend.
3. Set `AUDIT_HMAC_SECRET` identically in both. Leave `AUDIT_HMAC_SECRET_PREVIOUS` empty unless rotating.
4. Leave `AGENT_GOVERNANCE_ENABLED` empty until staging passes. Then set it in both.
5. In staging, also check: a morning/EOD report and its email; a document upload summary; an approval notification
   by email; a hard budget with a background workflow; a process stop (SIGTERM) completing cleanly.
6. Rollback: as in Phase 6, section 14.

Section 3 lists the behaviour to tell a pilot organization about before enabling it.

## 12. Remaining limitations

1. Nothing was validated with a real model, integration, mail server or browser.
2. The "Not enforced" and "Partial" rows in section 2, and the uncapped cases in section 4.
3. Chat approvals still depend on the model repeating the exact input.
4. Notifications are polled (up to about a minute late) and aren't retried.
5. `agent_approvals` and budget counters still have no retention rule. Audit is tamper-evident, not tamper-proof.
6. The export screen still doesn't say when an export was cut at 10,000 records.
7. Performance is unmeasured; unbound tool calls add one account read.
