"""The dynamic agent instance the approved plan's Factory section asks for
— deliberately thin: it carries identity and scope, not its own execution
engine. Running one just means folding these fields into a normal
AgentState and calling app.agent.graph.get_graph().invoke() (see
master_agent._execute_leaf), so every existing protection — MAX_TOOL_ROUNDS,
the allowed_tools permission gate, rate limiting, tracing — applies
unchanged, inherited rather than reimplemented.
"""

import uuid
from dataclasses import dataclass, field


@dataclass
class DynamicAgent:
    name: str
    task_description: str
    allowed_tools: list[str]
    depth: int
    parent_id: str | None = None
    id: str = field(default_factory=lambda: f"dyn-{uuid.uuid4().hex[:12]}")
    status: str = "pending"  # pending | running | done | partial | failed
    result: str | None = None
    error: str | None = None
    # Set with `error` when an attempt raises (see retry_policy.classify).
    error_category: str | None = None
    error_retryable: bool = False
    # Populated only for an agent that actually ran as a leaf (see
    # master_agent._execute_leaf) — the real tool names its own
    # get_graph().invoke() call used, needed by app.agent.orchestrator's
    # dynamic-delegation path to aggregate tools_used across the whole
    # tree exactly like the fixed-specialist path already does.
    tools_used: list[str] = field(default_factory=list)
    # Populated only when this agent itself recursed further (see
    # master_agent._run_agent) — the sub-agents it delegated to. See
    # master_agent._flatten for why a decomposed agent is otherwise
    # transparent in a run_task() call's returned agents list.
    children: list["DynamicAgent"] = field(default_factory=list)
    # Parent agent retry (Phase 2.5, Sub-step B) — see
    # master_agent._execute_leaf_with_retry. retry_count is how many retries
    # were actually attempted (0 means it either succeeded or failed on the
    # first try); retry_history preserves each earlier attempt's error
    # string ("preserve execution history" — the final agent.error/result
    # only ever reflects the LAST attempt).
    retry_count: int = 0
    retry_history: list[str] = field(default_factory=list)
    # Structured output (Phase 2.5, Sub-step E) — set by the PARENT's own
    # decomposition decision (anthropic_client.plan_dynamic_delegation's
    # optional per-sub-agent output_schema) only when the sub-task's result
    # needs to be machine-consumed in a specific shape. None (the vast
    # majority of agents) means a normal prose answer, validated against
    # nothing — see master_agent._execute_leaf's own handling.
    expected_output_schema: dict | None = None
    # Provider-compatibility prep (Phase 2.5, Sub-step F) — a REAL field
    # now (previously hardcoded inline in master_agent._execute_leaf's
    # state dict), but still always "anthropic": app.agent.llm_client.
    # call_llm's own docstring confirms the underlying tool-calling graph is
    # Anthropic-only today (Groq has no tool-calling support — see
    # app.agent.router.choose_provider). This is architecture preparation
    # for a future provider choice, not a working multi-provider path —
    # anthropic_client.plan_dynamic_delegation's own plan tool schema
    # restricts this to the single enum value "anthropic" for the same
    # reason, never fabricating support that doesn't exist.
    provider: str = "anthropic"
    # True for a sub-agent created by a parent's decomposition. Its slot in
    # the request-wide agent budget is taken at creation, so running it must
    # never take a second one. False only for the request's root agent, which
    # takes its slot only if it executes directly.
    created_by_parent: bool = False

    # The task record (Phase 2.8, see task_plan.TaskSpec). The agent id is the
    # task id and parent_id the parent task id.
    dependencies: list[str] = field(default_factory=list)  # sibling agent ids
    priority: int = 3
    required_capabilities: list[str] = field(default_factory=list)
    expected_output: str = ""
    completion_criteria: str = ""
    summary: str = ""
    missing_tools: list[str] = field(default_factory=list)  # asked for, not permitted
    parent_task: str | None = None
    model_tier: str | None = None  # used only when the selected role pins none
    max_tool_calls: int | None = None  # this agent's own share of the request's tool calls
    # The rest of the factory's per-agent configuration (Phase 3). The two
    # limits only ever tighten the request's own (see app.agent.dynamic.limits)
    # and hold for this agent's whole branch.
    instructions: str = ""  # sent with its task, never as system prompt (see agent_context.briefing)
    max_depth: int | None = None  # deepest level its branch may reach; None = the request's
    max_execution_seconds: int | None = None  # counted from when it starts, not while it waits
    deadline: float | None = None  # the time.monotonic() value in force once it started
    # An agent_context.Access, or None for the root (not narrowed).
    # Phase 4: the specialist profile applied to this agent, and why (see
    # app.agent.dynamic.selection.Decision.record). None without Phase 4.
    specialist: str | None = None
    specialist_name: str = ""
    selection: dict | None = None
    no_decompose: bool = False  # does its own task; no planning call of its own
    # What its lookups returned and what it reported (app.agent.dynamic.aggregation).
    sources: list = field(default_factory=list)
    findings: list = field(default_factory=list)
    approvals_pending: list[str] = field(default_factory=list)
    # An agent_context.Access, or None for the root (not narrowed).
    context_access: object | None = None
    grantable_access: object | None = None  # what its parent holds
    inputs: list[tuple[str, str, str]] = field(default_factory=list)  # (name, status, result) it waited for
    clarification: str | None = None  # root only: a question the user must answer first
    tool_budget: object | None = None  # RunningTotal for max_tool_calls, shared by all attempts

    # What happened.
    started_at: float | None = None  # time.time() of its first attempt
    finished_at: float | None = None
    executed: bool = False  # ran its own tool loop (it may have children too)
    successful_tool_calls: int = 0
    failed_tool_calls: int = 0
    blockers: list[str] = field(default_factory=list)
    unresolved: list[str] = field(default_factory=list)
    pending_requests: list[dict] = field(default_factory=list)
    dropped_tasks: list[str] = field(default_factory=list)  # planned, never created
    duplicate_of: str | None = None

    def task_record(self) -> dict:
        """This agent's entry in the request's execution plan."""
        return {
            "task_id": self.id,
            "parent_task_id": self.parent_id,
            "description": self.task_description,
            "required_capabilities": self.required_capabilities,
            "required_tools": self.allowed_tools,
            "unavailable_tools": self.missing_tools,
            "assigned_agent": self.name,
            "dependencies": self.dependencies,
            "priority": self.priority,
            "expected_output": self.expected_output,
            "completion_criteria": self.completion_criteria,
            "instructions": self.instructions,
            # Further levels this task may delegate. None: only the request's limit.
            "max_delegation_depth": None if self.max_depth is None else self.max_depth - self.depth,
            "max_execution_seconds": self.max_execution_seconds,
            "status": self.status,
            "depth": self.depth,
            "retry_count": self.retry_count,
            "failure_category": self.error_category,
            "specialist": self.specialist,
            "specialist_name": self.specialist_name,
            "selection": self.selection,
            "started_at": self.started_at,
            "completed_at": self.finished_at,
        }
