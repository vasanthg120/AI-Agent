"""Checks the finished tree before anything is synthesised.

Two layers:

assess()      Deterministic, always runs, free. Statuses, unscheduled tasks,
              blockers and what evidence each result rests on come from what
              actually happened, never from what a model says happened.
merge()       Adds the reviewer model's judgement (objective met,
              contradictions, missing evidence, assumptions). It can only add
              concerns: it can't turn a failed task into a successful one.

Evidence labels say where a result came from. They are NOT a fact check:

tool_backed         at least one of the agent's own lookups returned data
from_prerequisites  no lookup of its own; built on tool-backed results
unsupported         no lookup behind it: treat as an assumption

disclosure() is appended to the reply by code, so a failed part of a request
is reported whatever the synthesis model writes.
"""

from app.agent.dynamic.dynamic_agent import DynamicAgent
from app.observability.guardrails import redact_secrets

_BUDGET_NOTE = " (spending or call limit reached)"
_MAX_ITEMS = 10
_MAX_ITEM_CHARS = 400


def _label(name: str) -> str:
    return redact_secrets(" ".join(str(name or "").split()))[:80] or "sub-agent"


def walk(agent: DynamicAgent):
    yield agent
    for child in agent.children:
        yield from walk(child)


def _work_units(root: DynamicAgent) -> list[DynamicAgent]:
    """Every sub-agent that was meant to produce a result of its own."""
    return [a for a in walk(root) if a is not root and (a.executed or not a.children)]


def _evidence(agent: DynamicAgent, by_id: dict[str, DynamicAgent]) -> str:
    if agent.successful_tool_calls > 0:
        return "tool_backed"
    sources = [by_id[d] for d in agent.dependencies if d in by_id] + agent.children
    if any(s.status in ("done", "partial") and _evidence(s, by_id) != "unsupported" for s in sources):
        return "from_prerequisites"
    return "unsupported"


def assess(root: DynamicAgent) -> dict:
    by_id = {a.id: a for a in walk(root)}
    tasks = []
    for agent in _work_units(root):
        # A duplicate is covered when the task it repeats produced a result.
        original = by_id.get(agent.duplicate_of or "")
        if original is not None and original.status == "done":
            continue
        issues = []
        if agent.status == "failed":
            issues.append(agent.error_category or agent.error or "failed")
        issues.extend(redact_secrets(b)[:_MAX_ITEM_CHARS] for b in agent.blockers)
        issues.extend(redact_secrets(u)[:_MAX_ITEM_CHARS] for u in agent.unresolved)
        tasks.append(
            {
                "task_id": agent.id,
                "name": _label(agent.name),
                "status": agent.status,
                "evidence": _evidence(agent, by_id) if agent.status in ("done", "partial") else "none",
                "failed_tool_calls": agent.failed_tool_calls,
                "issues": issues,
                "category": agent.error_category if agent.status == "failed" else None,
            }
        )
    unscheduled = [_label(name) for a in walk(root) for name in a.dropped_tasks]
    return {
        "tasks": tasks,
        "completed": sum(t["status"] == "done" for t in tasks),
        "partial": sum(t["status"] == "partial" for t in tasks),
        "failed": sum(t["status"] not in ("done", "partial") for t in tasks),
        "unscheduled": unscheduled,
        "performed": False,  # becomes True once the reviewer model's verdict is merged
        "objective_met": None,
        "contradictions": [],
        "missing_evidence": [],
        "assumptions": [],
    }


def _strings(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    return [redact_secrets(v.strip())[:_MAX_ITEM_CHARS] for v in value if isinstance(v, str) and v.strip()][:_MAX_ITEMS]


def merge(report: dict, verdict: dict) -> dict:
    met = verdict.get("objective_met")
    incomplete = report["failed"] or report["partial"] or report["unscheduled"]
    return {
        **report,
        "performed": True,
        # Never "met" while a required part has no complete result.
        "objective_met": False if incomplete else (met if isinstance(met, bool) else None),
        "contradictions": _strings(verdict.get("contradictions")),
        "missing_evidence": _strings(verdict.get("missing_evidence")),
        "assumptions": _strings(verdict.get("assumptions")),
    }


def retry_requests(verdict: dict) -> list[tuple[str, str]]:
    """(task_id, what was wrong) pairs the reviewer asked to run again."""
    entries = verdict.get("retry") if isinstance(verdict.get("retry"), list) else []
    return [
        (e["task_id"], e["reason"].strip()[:_MAX_ITEM_CHARS])
        for e in entries
        if isinstance(e, dict) and isinstance(e.get("task_id"), str) and isinstance(e.get("reason"), str)
    ]


def for_synthesis(report: dict) -> str:
    """The verification summary the synthesis model is given."""
    lines = ["Verification report (produced by the coordinator):"]
    for task in report["tasks"]:
        line = f"- {task['name']}: status={task['status']}, evidence={task['evidence']}"
        if task["issues"]:
            line += f", open issues: {'; '.join(task['issues'])}"
        lines.append(line)
    if report["unscheduled"]:
        lines.append(f"Never run (agent budget used up): {', '.join(report['unscheduled'])}")
    for title, key in (
        ("Contradictions", "contradictions"),
        ("Missing evidence", "missing_evidence"),
        ("Assumptions, not established facts", "assumptions"),
    ):
        if report[key]:
            lines.append(f"{title}:")
            lines.extend(f"  - {item}" for item in report[key])
    if not report["performed"]:
        lines.append("No independent review of these results was performed. Do not describe them as verified.")
    return "\n".join(lines)


def disclosure(report: dict | None) -> str | None:
    """The note added to the reply when part of the request has no complete
    result. None when everything finished."""
    if not report:
        return None
    failed = [
        t["name"] + (_BUDGET_NOTE if t.get("category") == "budget_exhausted" else "")
        for t in report["tasks"]
        if t["status"] not in ("done", "partial")
    ] + report["unscheduled"]
    partial = [t["name"] for t in report["tasks"] if t["status"] == "partial"]
    lines = []
    if failed:
        lines.append(f"**Not completed:** {', '.join(failed)}")
    if partial:
        lines.append(f"**Only partly completed:** {', '.join(partial)}")
    if not lines:
        return None
    return "---\n" + "  \n".join(lines)
