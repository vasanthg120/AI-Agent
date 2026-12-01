# Dynamic delegation: Phase 2.8 orchestration

The feature stays off unless `DYNAMIC_AGENTS_ENABLED` is set **and** the organization has opted in. This phase did not
change either gate. It has been tested only with faked model calls and has **not** run against the real Anthropic API.

The repository also uses the name "Phase 2.8" for the earlier pre-staging safety fixes
(`test_dynamic_agents_prestaging.py`). This document covers the orchestration work built after them.

## 1. What Phase 2.7 already had

Recursive planning; depth, agent, retry and execution-time limits; hard model-call and tool-call counters; a
default-deny tool policy; tool inheritance; transient-only retry; cancellation; duplicate and circular-task checks
(ancestors and siblings); optional structured output; a sanitised streaming contract; one billing reservation and
settlement per request.

## 2. What was missing

- No task dependencies: all sibling agents ran at once.
- A parent was marked `done` even when every child failed.
- Tasks that didn't fit the agent budget could disappear without a marker.
- No collaboration and no verification stage. Nothing in code made the reply admit a failure.
- Every sub-agent got all memories and the whole conversation. The planner saw no conversation context.
- Any dynamic failure, even during synthesis, re-ran the request on the old paths with their wider tools.
- The UI showed one status line.

## 3. What was added

| Area | Behaviour | Code |
|---|---|---|
| Task plan | Id, parent, description, capabilities, tools, unavailable tools, agent, dependencies, priority, expected output, completion criteria, status. Unknown, self and circular dependencies fail the task; it is never run in a guessed order. | `task_plan.py` |
| Factory | Per-agent model tier (a tier fixed by the selected role wins), optional tool-call cap, output schema, context access. An agent with an output schema is not decomposed. | `master_agent.py` |
| Clarification | The root planner may ask the user one question before any agent runs. | `master_agent.py` |
| Collaboration | A sub-agent can report blockers or partial results, or ask for a specialist, more context, a retry or conflict resolution. One extra turn at most. | `collaboration.py` |
| Context | See section 7. | `agent_context.py` |
| Verification | See section 8. | `verification.py` |
| Errors | See section 9. | `orchestrator.py` |
| UI | Agent panel inside the existing chat bubble. | `AgentExecutionPanel.tsx`, `executionView.ts` |

"Required capabilities" is recorded on each task. Agents are created for a task; there is no pool of existing agents to
match capabilities against.

## 4. Architecture

```
orchestrator._run_dynamic_delegation
  runner.run                      both feature gates
    master_agent.run_task         the only coordinator
      plan (task_plan validates)
      run children by dependency  -> app.agent.graph (existing LangGraph loop, existing tools)
      answer collaboration reports
      verification.assess + reviewer model call
  synthesis -> reflection -> suggestions -> "not completed" note added by code
```

It is the same engine, graph and tool registry. No framework was added, and `graph.py`, `registry.py`, wallet and
billing code are unchanged.

## 5. Recursive delegation and collaboration

1. Each agent below the maximum depth is planned: run directly, or split into children.
2. A parent receives every child's result and status. It is `done` only if all its children are.
3. A leaf sub-agent may end its reply with a `<coordinator_report>` block. The block is removed from the result.
4. A requested specialist becomes the requester's child. It costs an agent slot, obeys the depth limit and gets only
   tools the requester holds. Additional context comes only from what the requester's parent holds. A retry counts
   against the retry limit. A conflict is passed to verification.
5. The requester gets **one** more turn with the outcome. Requests made in that turn are recorded, not acted on. If the
   turn fails, the earlier result is kept and marked partial.

## 6. Dependencies and parallel execution

- Dependencies are between siblings only. This keeps branches from deadlocking each other.
- A task starts as soon as all its prerequisites finish; unrelated tasks run concurrently (up to 8 per level).
- Prerequisite **failed**: the dependent is not run and is reported as blocked. Prerequisite **partial**: it runs, and
  is told the input is incomplete.
- Agent slots go to prerequisites first. Tasks that don't fit are listed as never run.
- Identical self-contained tasks in different branches run once.
- Cancellation and the deadline are checked before each task starts. Calls already in flight are not interrupted.

## 7. Context passing

The chat route now passes instructions, memories and documents separately. Each sub-agent gets the instructions, the
original request, its parent task, expected output, completion criteria and prerequisite results. Memories and
documents are given only if the plan asks for them. History defaults to the last 6 earlier messages (`none`, `recent`
or `full`). A child can never hold more than its parent.

This **differs from 2.7**, where every sub-agent received everything. A caller that supplies only a finished prompt
keeps the 2.7 behaviour. The root agent, when it runs a task itself, is not narrowed. Memory retrieval and extraction
are unchanged.

## 8. Verification and synthesis

- Code always records each task's status, open issues, unscheduled tasks and evidence: `tool_backed`,
  `from_prerequisites` or `unsupported`.
- For delegated requests, one reviewer call reports contradictions, missing evidence and assumptions. It may ask for up
  to 2 results to be redone, once, followed by one more review. It cannot turn a failed task into a success.
- If the review can't run (budget, error, cancellation), synthesis is told the results are unreviewed.
- Code appends "Not completed" or "Only partly completed" with the task names, whatever the synthesis model wrote.

Evidence labels say where a result came from. They do **not** check individual facts: `tool_backed` means at least one
lookup returned data.

## 9. Error handling

| Failure | Result |
|---|---|
| Planning call fails | That agent runs directly with its permitted tools (unchanged). |
| Agent creation, child, tool or timeout failure | Recorded on that task; siblings continue; dependents are blocked. |
| Engine fails before any sub-agent works | The older paths answer with the sub-agent tool policy kept (no writes without confirmation, no `remember`), and the UI says so. |
| Engine, review or synthesis fails after work started | Nothing is run again. The reply lists what was gathered and what failed. |
| User cancels | No review or synthesis call. The reply holds the finished results. |
| Feature off or organization not opted in | Normal chat paths, unchanged. |

## 10. Frontend

Inside the existing assistant bubble: master agent stage, agent tree, names and short responsibilities, queued,
waiting, running, retrying, completed, partial and failed states, what a task is waiting for, tool labels, retries,
collaboration requests, "N of M finished, K running", and result counts. Simple requests show no panel. The panel is
live only; it is not saved with conversation history.

New socket data travels on the existing `agentActivity`, `agentDone` and `progress` events. Task text, results,
reviewer findings, request reasons and tool arguments are never sent. Agent names and summaries are written by the
model; secret patterns are redacted and length is limited, but the instruction to leave out names and figures is only
a prompt instruction.

## 11. Limits and billing

> Superseded in part by [Phase 2.9](dynamic-agents-phase-2.9.md): token and cost limits are now enforced before each
> delegated call, and billing code has changed.

Billing code is unchanged: one reservation and one settlement per request, summed over every usage row with the
request id, with no per-agent wallet charge. A test runs the real client call sites and graph over a fake Anthropic
client and checks that every call is recorded under that id.

- Recorded token and cost usage is now also checked before each sub-agent round. Both limits are still **soft**.
- The review call counts against the model-call limit. Classify, synthesis, reflection and suggestions still don't.
- **Cost goes up:** one review call per delegated request (plus up to 2 reruns and a second review), a larger planner
  prompt with conversation excerpts, and a planner output limit raised from 1536 to 3072 tokens.
- **Changed outcome:** a request whose synthesis fails after agents ran now returns a partial reply, so it settles and
  is charged for the calls made.

## 12. Tests

| Suite | Before | After |
|---|---|---|
| Python | 390 passed | 438 passed (48 new) |
| NestJS | 1654 passed, 7 skipped | 1661 passed, 7 skipped |
| Frontend | 42 passed, `tsc -b` clean | 49 passed, `tsc -b` clean |

NestJS ran against a throwaway local database with SMTP blanked, because some specs wipe collections.

Expected changes to existing tests: the two stream-contract fixtures were regenerated, and the assertions that pin them
were updated in `test_dynamic_agents_stream_contract.py`, `chat-streaming.spec.ts` and `chatService.stream.test.ts`.

During development, one retry-backoff test in `test_dynamic_agents_hardening.py` failed once. It did not recur in
later repeated runs. It patches `time.sleep` for the whole process, which may be the cause; this is not confirmed.

## 13. Remaining limitations

1. No real-model validation. Plan quality, use of the report block, reviewer judgement and under-requested context are
   unmeasured. The panel has not been checked visually in a browser.
2. A conversation with attachments is routed to the single agent before delegation, so document scoping never runs in
   live chat today.
3. No cross-branch dependencies.
4. After a reviewer retry, tasks that already used the old result are not rerun.
5. Verification doesn't fact-check individual claims.
6. Deadline, token and cost limits don't interrupt calls in flight.
7. The plan and verification report aren't persisted.
8. The three billing risks in the 2.7 document remain.
9. The classifier's `reasoning` text and the reflection reason still reach the browser (the UI shows fixed labels), and
   the chat `error` frame still carries raw exception text.

## 14. Recommended Phase 2.9

1. Staging validation with the real model on a fixed set of requests, measuring plan quality, cost and latency against
   the single agent. Keep the feature off until it passes.
2. Make token and cost limits hard by reserving a worst-case amount before each call.
3. Fix the billing risks separately, since they also affect normal chat.
4. Persist the plan and report, and show them in Command Center and conversation history.
5. Rerun dependents after a reviewer retry.
6. Allow delegation for conversations with attachments, once context scoping is validated.
