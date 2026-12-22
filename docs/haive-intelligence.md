# Haive intelligence: background agents, the Command Center and call discussions

This document describes how Haive notices things on its own, how it prepares actions for approval, and how people can discuss any reviewed call with it. It is written for developers working on the HaiVE codebase.

## What it adds

| Capability | Where | AI used? |
| --- | --- | --- |
| Background agents that find issues in each business | `backend/src/intelligence` | No: counted from records |
| Findings kept per issue, closed when the issue clears | `ai_insights` | No |
| Actions prepared for approval, then run | `ai_actions`, the Action Center | No |
| Event queue (calls, mail, CRM webhooks, tasks) | `ai_events` | No |
| AI Command Center, Action Center, Agent Workforce | `frontend/src/features/command-center` | No |
| "Ask Haive" about one call | `call-copilot/call-discussion.service.ts`, `python-agent/app/agent/call_discussion.py` | Yes, one call per question |
| Page context for chat ("this call", "this deal") | `chat/chat-context.service.ts` | No (it adds facts to the prompt) |
| Chat tools for findings and reviewed calls | `python-agent/app/tools/insights_tool.py`, `call_reviews_tool.py` | Inside an existing chat turn |
| Findings in the spoken briefing and in alerts | `assistant/briefing-facts.service.ts`, `assistant/proactive.service.ts` | Briefing: as before |

## The agents

The agents are defined in `backend/src/intelligence/agents.ts`. Each agent is a set of detectors, which are pure functions in `detectors.ts` with tests in `detectors.spec.ts`.

| Agent | Finds | Reads |
| --- | --- | --- |
| Orchestrator | Mailbox or CRM connections that stopped or are late | Connection health (shared with the proactive alerts) |
| Business Intelligence | Won revenue 15% or more below the same days of last month, or 25% or more above | Won deals by closing day |
| Sales Intelligence | Top-quarter open deals with no change for 14+ days; open deals past their closing date | Open deals |
| Customer Intelligence | Customers at risk (an unanswered quotation plus a waiting email or a repeat buyer who stopped buying); enquiries waiting over 2 h; emails waiting over 24 h | Quotations, the inbox's "needs a reply" rule |
| Call Intelligence | Calls under 5/10, with a serious concern, or with an unhandled objection or missed buying signal; calls at 8/10 or above as good examples | Call Intelligence reports from the last 7 days |
| Employee Performance | Call score change of 1 point or more (2+ calls in each of two 14-day periods); 3+ overdue follow-ups | Call scores, `customer_tasks` |
| Finance Intelligence | Quotations awaiting a decision (7 to 60 days old); agreed quotations earning under 5% after vendor costs, high priority if any is at a loss (`low_margin_quotes`); vendor bills past their due date with money still owed, high priority if any is 30+ days late (`overdue_bills`) | Quotations; Vendor Profitability's own calculation for the last 90 days (only quotations whose vendor costs are all known); Finance AI vendor bills by the dashboard's rules (the organisation's own day, what is still owed, no repeats or unread files) |
| Action & Execution | Runs approved actions | `ai_actions` |

Deals and quotations are read inside each business's default CRM (its data-source scope), as the Dashboard reads them, so the figures match.

Margin and vendor-bill findings are shown only to owners, admins and people given Finance or Vendor Profitability. Revenue & Analytics alone does not open them. The rule is in `insight-access.ts` and applies to the Command Center, the briefing, the chat context and the Python `business_insights` tool. Amounts are given per currency and never added across currencies.

## Lifecycle of a finding (`ai_insights`)

- There is one record per issue per business. The unique key is `{organizationId, key}`.
- Finding the same issue again updates the record. It does not create a second one.
- A finding of a kind its agent looked for, but did not find this time, is set to `resolved`. If the agent failed to read its records, its findings are left as they were.
- A resolved finding that is found again is reopened.
- A dismissed finding stays dismissed until its `fingerprint` changes, meaning the situation changed materially.
- Feedback is kept as one "useful / not useful" answer per person.
- Closed findings expire after 60 days.

## Events and scheduling

Producers call `IntelligenceEventsService.publish()`. The service lives in a global module, so producers need no new imports, and it never throws.

| Event | Published by | Agents woken |
| --- | --- | --- |
| `call.scored` | `CallCopilotService.runCoaching` | calls, employee |
| `email.synced` | `EmailIntelligenceSyncService.syncMyMailbox` (new or answered mail) | customer, orchestrator |
| `crm.synced` | `WebhookSourcesService` (records stored) | business, sales, customer, finance, orchestrator |
| `task.changed` | `TeamActivityService.giveTask` / `moveTask` | employee |
| `manual.scan` | `POST /intelligence/scan` ("Look now") | all |

How events are processed (`IntelligenceOrchestratorService`):

- Events are claimed atomically and grouped by business. Each business gets one look per batch.
- A failed look is retried with backoff (2^attempts minutes). After 5 attempts the event is set to `dead`.
- An idempotency key makes the same event count once.
- Every business is looked at by every agent every 30 minutes, which catches what no event shows, such as a deal going quiet.
- A lease in `ai_scan_locks` lets only one server look at a business at a time.
- CRM syncs run by python-agent (not webhooks) are picked up by the 30-minute look.
- Each agent's look is logged in `ai_agent_runs` (kept 30 days). Agent Workforce and "Active AI operations" read this log.
- Open pages are told over the existing `/chat` socket with the event `intelligence:update`. The event names no figures; pages refetch through the normal, permission-checked routes.

## Who sees what

Visibility uses the same rule as every team view (`TeamScopeService`):

- Owners and admins (and anyone given Revenue & Analytics) see their whole business. The Main Account owner sees every business.
- A store manager sees findings about the people of their store.
- Everyone else sees only findings about themselves, such as their own calls and tasks.

The rule is applied in the queries themselves, in `IntelligenceAccessService`. The python tools apply the same rule from the database (`team_visibility.py`).

## Actions and approval (`ai_actions`)

The policy is in `action-policy.ts` and is shown on the Action Center:

| Level | Meaning | Examples |
| --- | --- | --- |
| 1 | Runs on its own, within the person's access | Reading data, background checks |
| 2 | Haive prepares, a person uses it | Email drafts, coaching plans (in conversation) |
| 3 | Runs only after a person approves this exact action | Deal follow-up task, giving a team member a task, a reminder for yourself |
| 4 | Never done by Haive | Sending email to customers, changing deals, deleting records, payments, bulk messages |

How actions are prepared and run:

- For new critical or high findings, the orchestrator prepares the finding's suggested actions. A person can also prepare one with "Prepare".
- Approval is claimed atomically, so a double click or two people run it once.
- Approved actions run through the app's own services: `DealInsightService.runAction` and `TeamActivityService.giveTask`. Those services check the approver's permission again at that moment.
- Every step is recorded on the action (`audit`) and in the audit log (`ai-action:<kind>`).
- A "Not now" is remembered for that situation.
- Prepared actions whose issue cleared before anyone approved them are set to `expired`.

## Talking about a call

Endpoints:

- `GET /call-copilot/sessions/:id/discussion` reads the caller's thread for that call.
- `POST /call-copilot/sessions/:id/discussion` with `{question}` asks a question.
- `DELETE /call-copilot/sessions/:id/discussion` starts over.

Access:

- The person whose call it is can use these endpoints.
- So can anyone who may open it under the `TeamScopeService.canSee` rule.

Each answer:

- is one Claude call, billed to the person asking (`call-discussion`: reserve, then settle or release);
- is answered from the call's numbered transcript, the saved report, the person's earlier scores and the thread so far;
- has every quote checked against the transcript in code. A quote that isn't there is dropped and the answer says so. Quoted words inside the answer that aren't in the transcript are flagged.

Threads are stored in `call_discussions`, one per person per call, keeping the last 40 messages.

In the UI this is the "Ask Haive" tab of a call. The tab can:

- show citations that play the recording;
- take questions by voice (the existing transcription);
- read answers to spoken questions aloud;
- let a tap interrupt.

## Page context in chat

- The frontend sends `{kind, id, label}` of what is open with each chat message, from `pageContextStore`. The kinds are a call, a finding, a deal or a customer.
- `ChatContextService` reads that record only if the person may open it, and describes it in a few lines.
- Those lines go to python as `page_context`, which is added to the system prompt for that turn.
- The assistant window shows "Looking at: …" with a button to drop it.

## API

All routes need sign-in and belong to the `ai_agent` permission module.

| Method and path | What it does |
| --- | --- |
| `GET /intelligence/overview` | Everything the Command Center shows |
| `GET /intelligence/insights?status=open\|resolved\|dismissed\|all` | Findings |
| `GET /intelligence/insights/:id` | One finding |
| `POST /intelligence/insights/:id/dismiss` | Dismiss a finding |
| `POST /intelligence/insights/:id/restore` | Restore a dismissed finding |
| `POST /intelligence/insights/:id/feedback` | Body: `{useful, note?}` |
| `POST /intelligence/insights/:id/actions/:index` | Prepare a suggested action |
| `GET /intelligence/actions?status=proposed\|history\|…` | Actions |
| `POST /intelligence/actions/:id/approve` | Body: `{title?, dueDate?}` |
| `POST /intelligence/actions/:id/reject` | Body: `{note?}` |
| `GET /intelligence/agents` | Agents, their stats, recent runs and event queue health |
| `GET /intelligence/policy` | The action policy table |
| `POST /intelligence/scan` | "Look now" (owners and admins), answers 202 |

## Switches and operations

- `INTELLIGENCE_ENABLED=false` stops the background agents and event processing. Pages still show earlier findings.
- `ASSISTANT_PROACTIVE_ENABLED=false` stops all proactive notifications, including the new-finding alerts.
- No migration is needed. The new collections and their indexes are created on start-up: `ai_insights`, `ai_actions`, `ai_events`, `ai_agent_runs`, `ai_scan_locks` and `call_discussions`.
- A new-finding alert follows each person's AI Conversations settings (quiet hours, daily limit, followed topics). It is sent once per finding and situation, only for critical or high findings first seen in the last 24 hours. Enquiries and connections are skipped because the existing alerts already cover them.

## Tests

| Area | File |
| --- | --- |
| Detectors (pure) | `backend/src/intelligence/detectors.spec.ts` |
| Lifecycle, visibility, events (retry, dead letter, lease), approval (real Mongo) | `backend/src/intelligence/intelligence.spec.ts` |
| Call discussion: report summary, thread, billing, failure | `backend/src/call-copilot/call-discussion.spec.ts` |
| Page context: shape, access | `backend/src/chat/chat-context.spec.ts` |
| New-finding alerts | `backend/src/assistant/insight-alerts.spec.ts` |
| Quote checks and prompt contents | `python-agent/tests/test_call_discussion.py` |
| Chat tools' visibility (real Mongo) | `python-agent/tests/test_insights_tools.py` |
