# Dynamic delegation: Phase 3 audit and completion

**No paid Claude call, preflight, deployment or commit was made, and no feature flag or credential was changed.**
Delegation is still off unless `DYNAMIC_AGENTS_ENABLED` is set **and** the organization has opted in. Every test fakes
the model. Nothing here shows how Claude uses the new planner fields.

## 1. Original Phase 3 requirements

Two sources define "Phase 3". Neither was in this repository before this document.

| Source | Phase 3 |
|---|---|
| Roadmap prompt, 2026-11-16 (nine phases) | "Agent Factory and Master Agent implementation": its section 2 (Master Agent) and section 4 (Agent Factory) |
| Approved implementation plan (`warm-herding-creek.md`, outside the repository) | Connect the engine to live chat on `delegate` requests, behind the flags |

The plan's version was already delivered. The roadmap asked for the OpenAI Agents SDK (its sections 3 and 7). The plan
records the decision to build on the Anthropic SDK instead, after the package conflicted with pinned dependencies, so
those sections are not Phase 3 gaps.

## 2. Audit of the existing implementation

### Master Agent (roadmap section 2)

| Requirement | State | Where |
|---|---|---|
| Understand, analyse complexity, plan | Present | `plan_dynamic_delegation`, `task_plan.py` |
| Create task-specific agents; none for simple tasks; no fixed set | Present | `master_agent._build_children` |
| Delegate, run in parallel, respect dependencies | Present | `_run_children` |
| Controlled recursion | Present | `_run_agent`, `limits.py` |
| Collect and validate results | Present, with two accuracy defects (section 3) | `_close_container`, `verification.py` |
| Final response | Present, with one defect (section 3) | `orchestrator._finish_dynamic` |

### Agent Factory (roadmap section 4)

| Per-agent attribute | Before |
|---|---|
| Instance id, name, task, tools, model and provider, input context, output schema, parent id, status | Present |
| Conversation id, organization id | Present. Held once per request and passed into every agent's state, so a plan can't alter them. Unchanged |
| System instructions | **Missing.** All agents shared the persona prompt; none had guidance of its own |
| Maximum execution time | **Partial.** One deadline for the request |
| Maximum delegation depth | **Partial.** One limit for the request |

### Other areas in scope

Collaboration, tool policy, spend ledger and execution budgets, parent and child tracking, streaming, the agent panel
and the two feature gates are present, as the 2.7 to 2.9.1 documents describe. Approval for sensitive actions is
preview-only: a sub-agent can't commit a write, and there is no pause-and-approve workflow.

## 3. Defects found and fixed

Each was reproduced before the fix, with the real engine and LangGraph loop and a fake model. All are on the delegation
path only.

| | Defect | Now |
|---|---|---|
| A | A sub-agent stopped at the tool-round limit, still asking for lookups, was `done`. A reply such as "Let me check one more page." counted as a finished result | `partial`, with the reason |
| B | A sub-agent whose lookups were refused by a tool-call or time limit was `done` | `partial`, with the reason |
| C | When the only agent failed, the user was shown the internal marker (`[agent 'agent-depth0' failed ...]`) | A plain sentence; partial text is kept if the user stopped it |
| C2 | In that case, an unsatisfied reply critic ran the whole request again, against the 2.8 rule | No further model call |
| D | A failed reviewer rerun erased the agent's earlier open issues, such as an escalated conflict | Kept |

**Behaviour change to note:** because of A and B, replies can now carry "Only partly completed" where they previously
claimed success, and the panel shows those agents as partial. One 2.7 test asserted `done` for B
(`test_parallel_agents_never_exceed_the_tool_call_limit`); it now asserts `partial` and the reason.

An agent that was cut off and then completes a collaboration turn stays `partial`. A reviewer rerun that succeeds
replaces its earlier issues, as before.

## 4. Agent Factory completion

Three optional fields per planned sub-agent. When the planner omits them, execution is as before.

| Field | Rule |
|---|---|
| `instructions` | At most 600 characters. Sent to that agent with its task, **not as system prompt**: the planner is a model reading conversation text, and a requested specialist's task comes from another agent's report. Grants no tools. Not streamed or saved in `delegated_executions` |
| `max_delegation_depth` | Further levels the agent may delegate; 0 skips its planning call. Applies to its whole branch, including requested specialists. Can only lower the inherited and organization limits |
| `max_execution_seconds` | Counted from when the agent starts, not while it waits for prerequisites. Applies to its branch. Can only shorten the request's deadline. Values under 30 are raised to 30. As soft as the request deadline: a call in flight isn't interrupted. The reviewer doesn't rerun an agent whose time is over |

The "system instructions" requirement is met as per-agent instructions in the task turn. This is a deliberate
difference from the roadmap's wording.

**Cost:** the planner's tool schema is longer, so each planning call has a few hundred more input tokens and a slightly
larger worst-case hold. The effect on Claude's planning is unmeasured. Include it in staging validation.

## 5. Files

| File | Change |
|---|---|
| `python-agent/app/agent/dynamic/master_agent.py` | Per-agent limits and instructions; defects A, B, D |
| `python-agent/app/agent/dynamic/task_plan.py` | Parses and bounds the three fields |
| `python-agent/app/agent/dynamic/dynamic_agent.py` | The fields, also in the in-memory task record |
| `python-agent/app/agent/dynamic/agent_context.py` | Instructions in the sub-agent briefing |
| `python-agent/app/agent/anthropic_client.py` | Planner tool schema |
| `python-agent/app/agent/orchestrator.py` | Defects C, C2 |
| `python-agent/app/agent/graph.py` | The tool-refusal text became a constant; text and behaviour unchanged |
| `python-agent/tests/test_dynamic_agents_phase3.py` | New, 26 tests |
| `python-agent/tests/test_dynamic_agents_hardening.py` | One assertion (section 3) |

No backend, frontend, schema, API, streaming contract, billing or configuration change.

## 6. Tests

Run on 2026-11-30 on Windows against a throwaway local MongoDB (port 27099, deleted afterwards). SMTP was blanked for
Jest; Python had no API key and an unreachable backend URL.

| Check | Before | After |
|---|---|---|
| Python | 544 passed | 570 passed (26 new); 6 further full runs also passed |
| NestJS | 1703 passed, 7 skipped | not rerun: no backend file changed |
| Frontend | 72 passed | not rerun: no frontend file changed |
| Type checks, backend and frontend | | passed |
| Production builds, to a temporary directory | | both passed (frontend warns about chunks over 500 kB) |
| Python `compileall`; harness `--simulate` | | passed; completed |

The 7 skipped NestJS tests are the live-AI and live-email specs. One further full Python run, after restoring line
endings in `anthropic_client.py`, passed.

| Area asked for | Covered by |
|---|---|
| Normal chat with delegation off | feature flag and 2.9 tests (Python); chat and billing specs (NestJS) |
| Delegation on, parent and child, parallel, dependencies, collaboration, verification | master, 2.8 and Phase 3 tests, flags patched in the test only |
| Budgets and billing | 2.9 and 2.9.1 tests; `execution-budget.spec.ts` |
| Cancellation, streaming, organization isolation | hardening, prestaging, stream contract and isolation tests; gateway specs |
| Agent panel | `executionView`, `executionBudget` and chat store tests |

**Backward compatibility:** normal chat loads `graph.py`, `orchestrator.py` and `anthropic_client.py`. In its path,
only `graph.py` changed, and only to name an existing string. The other edits are the delegation planner's schema, with
the import it needs, and a reply path reached only after delegation. The existing normal-chat tests pass unchanged.

## 7. Remaining risks

Found in this audit by reading code; not tested or changed:

1. **`POST /billing/credits/reserve-execution` accepts a normal user's token** and trusts the model rates in the
   request. A signed-in member could send very low rates and have their own organization's whole available balance
   held until the reservation sweep frees it (about 10 minutes). It can't reach another organization or charge
   anything. `reserve` already lets a member hold credits, in smaller steps. A fix needs service-only authentication
   between python-agent and the backend. Resolve it before enabling delegation, or accept it explicitly: the route
   exists whether or not the flag is on.
2. **`tool_backed` evidence is generous.** A lookup that returns text such as "not connected" counts as one that
   returned data.
3. **Failed lookups are cached** for 90 seconds like successful ones (`working_memory.py`), so a retry within that
   time can get the same failure. This also affects normal chat.
4. Sub-agents hold `web_search` with business-data reads, so injected text could try to put data into a search query.

Still open from earlier phases: no real-model validation; normal chat can overdraw a wallet and can hang after a
reconnect; Haiku charging and cached-token pricing need a business decision; classification isn't capped; the `error`
frame carries raw exception text; `delegated_executions` has no reader or retention rule; the panel hasn't been viewed
in a browser. See the 2.9 and 2.9.1 documents.

## 8. Next phase

The roadmap's phases 4 to 8 appear largely built by the 2.5 to 2.9.1 work; this audit didn't check them requirement by
requirement. Phase 9, the flagged rollout, has its two gates but no real-model evidence. Suggested order:

1. Decide risk 1 above.
2. With separate approval to spend, run the 2.9.1 staging procedure. The harness calls the engine, so it exercises the
   new planner fields. Check how often Claude sets the two limits, and whether they cause timeouts or shallow plans.
3. Only then plan a one-organization pilot with a low cost limit.
4. Audit roadmap phases 4 to 8 item by item before adding features.
