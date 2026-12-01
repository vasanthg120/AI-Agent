"""Turns the planner's `sub_agents` list into validated task specs, before
anything runs. The planner writes this data, so nothing in it is trusted.

A spec that fails validation is not dropped: it carries `invalid`, and
master_agent shows it as a failed task. Nothing is ever run in a guessed order.

Dependencies are between SIBLINGS only (tasks of the same parent). That keeps
the graph at each level small and acyclic, and means a waiting task can never
depend on something in another branch, so branches can't deadlock each other.
"""

from dataclasses import dataclass, field

HISTORY_LEVELS = ("none", "recent", "full")
MODEL_TIERS = ("fast", "standard")
DEFAULT_PRIORITY = 3  # 1 is the most urgent, 5 the least
# A planner can't give an agent less time than this: too little to finish even
# one model call would only turn useful work into a timeout.
MIN_AGENT_SECONDS = 30

_MAX_TEXT = 600
_MAX_LIST = 10


@dataclass
class TaskSpec:
    index: int
    key: str
    name: str
    task: str
    requested_tools: list[str] = field(default_factory=list)
    depends_on: list[str] = field(default_factory=list)  # sibling keys
    priority: int = DEFAULT_PRIORITY
    required_capabilities: list[str] = field(default_factory=list)
    expected_output: str = ""
    completion_criteria: str = ""
    summary: str = ""  # a short, user-facing description of the responsibility
    output_schema: dict | None = None
    # None: the planner didn't say, so the defaults in context.py apply.
    needs_memory: bool | None = None
    needs_documents: bool | None = None
    history: str | None = None
    model_tier: str | None = None
    max_tool_calls: int | None = None
    instructions: str = ""  # how this agent should go about its task
    max_delegation_depth: int | None = None  # further levels it may delegate
    max_execution_seconds: int | None = None
    # Phase 4.3: the planner's choice, enforced by app.agent.dynamic.selection.
    specialist: str = ""
    selection_confidence: float | None = None
    selection_reason: str = ""
    invalid: str | None = None


def _text(value: object, limit: int = _MAX_TEXT) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def _names(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    return list(dict.fromkeys(v.strip()[:80] for v in value if isinstance(v, str) and v.strip()))[:_MAX_LIST]


def _flag(value: object) -> bool | None:
    return value if isinstance(value, bool) else None


def _confidence(value: object) -> float | None:
    if type(value) not in (int, float) or not 0 <= value <= 1:  # also refuses NaN
        return None
    return float(value)


def parse(entries: list, parent_task: str) -> list[TaskSpec]:
    specs: list[TaskSpec] = []
    keys: set[str] = set()
    for index, entry in enumerate(entries):
        raw = entry if isinstance(entry, dict) else {}
        name = raw.get("name") if isinstance(raw.get("name"), str) and raw.get("name") else "sub-agent"
        task = raw.get("task_description") or parent_task
        key = _text(raw.get("id"), 40) or f"t{index + 1}"
        priority = raw.get("priority")
        limit = raw.get("max_tool_calls")
        depth = raw.get("max_delegation_depth")
        seconds = raw.get("max_execution_seconds")
        context = raw.get("context") if isinstance(raw.get("context"), dict) else {}
        spec = TaskSpec(
            index=index,
            key=key,
            name=name,
            task=task if isinstance(task, str) else "",
            requested_tools=_names(raw.get("tools")) if raw.get("tools") is not None else [],
            depends_on=_names(raw.get("depends_on")),
            priority=priority if type(priority) is int and 1 <= priority <= 5 else DEFAULT_PRIORITY,
            required_capabilities=_names(raw.get("required_capabilities")),
            expected_output=_text(raw.get("expected_output")),
            completion_criteria=_text(raw.get("completion_criteria")),
            summary=_text(raw.get("summary"), 160),
            output_schema=raw.get("output_schema"),
            needs_memory=_flag(context.get("memory")),
            needs_documents=_flag(context.get("documents")),
            history=context.get("conversation") if context.get("conversation") in HISTORY_LEVELS else None,
            model_tier=raw.get("model_tier") if raw.get("model_tier") in MODEL_TIERS else None,
            max_tool_calls=limit if type(limit) is int and limit >= 0 else None,
            instructions=_text(raw.get("instructions")),
            max_delegation_depth=depth if type(depth) is int and depth >= 0 else None,
            max_execution_seconds=max(seconds, MIN_AGENT_SECONDS) if type(seconds) is int and seconds > 0 else None,
            specialist=_text(raw.get("specialist"), 40),
            selection_confidence=_confidence(raw.get("selection_confidence")),
            selection_reason=_text(raw.get("selection_reason"), 300),
        )
        if raw.get("depends_on") is not None and not isinstance(raw.get("depends_on"), list):
            spec.invalid = "invalid plan: depends_on is not a list"
        if not isinstance(entry, dict) or not isinstance(task, str) or not task.strip():
            spec.task = ""
            spec.invalid = "invalid sub-agent specification"
        elif key in keys:
            spec.invalid = "invalid plan: duplicate task id"
        keys.add(key)
        specs.append(spec)
    return specs


def validate_dependencies(specs: list[TaskSpec]) -> None:
    """Marks every task whose dependencies can't be honoured: an unknown id, a
    self-dependency, or membership of (or dependence on) a cycle."""
    known = {s.key for s in specs}
    for spec in specs:
        if spec.invalid:
            continue
        if spec.key in spec.depends_on:
            spec.invalid = "invalid plan: task depends on itself"
        elif any(dep not in known for dep in spec.depends_on):
            spec.invalid = "invalid plan: unknown dependency"

    ordered = {s.key for s in execution_order(specs)}
    for spec in specs:
        if not spec.invalid and spec.key not in ordered:
            spec.invalid = "invalid plan: circular dependency"


def execution_order(specs: list[TaskSpec]) -> list[TaskSpec]:
    """Valid specs with every dependency before its dependents, then by
    priority, then as the planner listed them. Tasks in a cycle are left out. A
    dependency on an invalid task doesn't block ordering: it fails at run time,
    where it is reported."""
    invalid_keys = {s.key for s in specs if s.invalid}
    remaining = [s for s in specs if not s.invalid]
    placed: set[str] = set()
    result: list[TaskSpec] = []
    while remaining:
        ready = [s for s in remaining if all(d in placed or d in invalid_keys for d in s.depends_on)]
        if not ready:
            break
        chosen = min(ready, key=lambda s: (s.priority, s.index))
        result.append(chosen)
        placed.add(chosen.key)
        remaining.remove(chosen)
    return result
