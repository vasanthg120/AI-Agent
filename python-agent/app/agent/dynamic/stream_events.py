"""The dynamic engine's user-facing streaming contract.

master_agent's events are INTERNAL: they carry full unredacted sub-agent
results, the planner's reasoning and task details. None is ever forwarded
as-is. Each is rebuilt here from an explicit list of safe fields, and anything
not listed (including a future event type) is dropped.

Each internal event produces at most one outgoing event, so nothing is shown
twice:

  internal                      sent to the client
  delegation_started            plan            {agents}
  understanding                 reasoning       {text}  (fixed text only)
  tool_execution                progress        {tool, agent_id?}  (registered names only)
  agent_progress: done          agent_done      {agent, agent_id?}
  agent_created                 agent_created   {agent, agent_id, depth, parent_id?, depends_on?, summary?}
  agent_progress: waiting       agent_progress  {agent, agent_id, status}   (on prerequisites or specialists)
  agent_progress: running       agent_progress  {agent, agent_id, status}   ("agent started")
  agent_progress: retrying      agent_progress  {agent, agent_id, status, attempt}
  agent_progress: partial       agent_progress  {agent, agent_id, status}
  agent_progress: failed        agent_progress  {agent, agent_id, status, attempt?}
  validation                    validation      {agent, agent_id, status}
  collaboration                 agent_collaboration {agent, agent_id, kind, status}
  stage                         agent_stage     {stage}
  verification_summary          agent_verification  {completed, partial, failed}
  budget                        agent_budget    {percent_used, tokens_used, token_limit, model_calls,
                                                 model_call_limit, input_tokens, output_tokens,
                                                 elapsed_ms, exceeded}  (never money)
  execution_report              agent_report    {agents: [{agent, agent_id, status, ...}]}  (final states,
                                                 sent once, so a missed event can't leave a wrong one)
  agent_completed               nothing (agent_done already reports it)
  catalog                       agent_catalog   {specialists: [{name, capabilities}]}  (Phase 4 only:
                                                 the ones available to this user)

Phase 4 adds optional fields, absent without it: agent_created and each
agent_report entry may carry {specialist, selection, confidence};
agent_verification may carry {conflicts, unresolved_conflicts,
approvals_pending, unavailable}.

A failed agent_progress may carry `reason`: budget_exceeded, timed_out,
cancelled or dependency_failed.

A task description, a result, a reviewer's finding and a request's reason are
never sent. `summary` is the planner's short label of an agent's
responsibility, redacted and length-limited like an agent name.

Final completion is app.routes.chat's own "done" frame.

backend/src/chat/stream-events.ts mirrors the fields;
tests/fixtures/dynamic_stream_contract.json pins the exact output and is read
by the NestJS tests.
"""

import re

from app.observability.guardrails import redact_secrets

_MAX_LABEL = 80
_MAX_SUMMARY = 160
_MAX_DEPENDENCIES = 20
_AGENT_ID = re.compile(r"^dyn-[0-9a-f]{1,32}$")
_PROGRESS_STATUSES = {"waiting", "running", "retrying", "partial", "failed"}
_COLLABORATION_KINDS = {"specialist", "additional_context", "retry", "resolve_conflict"}
_COLLABORATION_STATUSES = {"granted", "declined", "escalated"}
_STAGES = {"planning", "verifying", "synthesizing", "restricted_fallback"}
_VALIDATION_STATUSES = {"passed", "failed"}
# Why a task failed, for the failures a user can act on. Any other failure is
# reported without a reason, as before.
_FAILURE_REASONS = {
    "budget_exhausted": "budget_exceeded",
    "timed_out": "timed_out",
    "cancelled": "cancelled",
    "dependency_failed": "dependency_failed",
}
_BUDGET_COUNTS = (
    "tokens_used", "token_limit", "model_calls", "model_call_limit", "input_tokens", "output_tokens", "elapsed_ms",
)
_REPORT_STATUSES = {"done", "partial", "failed"}
_SELECTION_KINDS = {"planner", "matched"}
_CONFIDENCE_LABELS = {"high", "medium", "low"}
_MAX_SPECIALISTS = 30
_MAX_CAPABILITIES = 12
# Sent with agent_verification only when results were aggregated (Phase 4.5).
_AGGREGATION_COUNTS = ("conflicts", "unresolved_conflicts", "approvals_pending", "unavailable")
_MAX_REPORT_AGENTS = 100
PLANNING_TEXT = "Planning…"


def _label(value: object) -> str:
    """An agent name is written by the planner model: one short, redacted line."""
    text = " ".join(str(value or "").split())
    return redact_secrets(text)[:_MAX_LABEL] or "sub-agent"


def _valid_id(value: object) -> bool:
    return isinstance(value, str) and _AGENT_ID.match(value) is not None


def _optional_id(event: dict, key: str = "agent_id") -> dict:
    return {key: event[key]} if _valid_id(event.get(key)) else {}


def _identity(event: dict) -> dict:
    return {"agent": _label(event.get("agent")), **_optional_id(event)}


def _plan_fields(event: dict) -> dict:
    """Where a new agent sits in the plan. Empty values are left out."""
    out = _optional_id(event, "parent_id")
    depends_on = event.get("depends_on")
    ids = [d for d in depends_on if _valid_id(d)][:_MAX_DEPENDENCIES] if isinstance(depends_on, list) else []
    if ids:
        out["depends_on"] = ids
    summary = event.get("summary")
    if isinstance(summary, str) and summary.strip():
        # Redacted before it is cut, so a secret can't survive as a fragment.
        out["summary"] = redact_secrets(" ".join(summary.split()))[:_MAX_SUMMARY]
    out.update(_selection_fields(event))
    return out


def _selection_fields(event: dict) -> dict:
    """Phase 4: the specialist chosen for an agent (a registry name) and how.
    The planner's own reason is never sent."""
    specialist = event.get("specialist")
    if not isinstance(specialist, str) or not specialist.strip():
        return {}
    out = {"specialist": _label(specialist)}
    if event.get("selection") in _SELECTION_KINDS:
        out["selection"] = event["selection"]
    if event.get("confidence") in _CONFIDENCE_LABELS:
        out["confidence"] = event["confidence"]
    return out


def _catalog(event: dict) -> dict:
    """The specialists available to this user for this request: names only."""
    entries = event.get("specialists") if isinstance(event.get("specialists"), list) else []
    return {
        "type": "agent_catalog",
        "specialists": [
            {
                "name": _label(e["name"]),
                "capabilities": [_label(c) for c in (e.get("capabilities") or [])[:_MAX_CAPABILITIES]],
            }
            for e in entries[:_MAX_SPECIALISTS]
            if isinstance(e, dict) and isinstance(e.get("name"), str) and e["name"].strip()
        ],
    }


def _count(event: dict, key: str) -> dict:
    value = event.get(key)
    return {key: value} if type(value) is int and 0 <= value <= 100 else {}


def _is_registered_tool(name: object) -> bool:
    from app.tools.registry import TOOL_DEFINITIONS

    return any(d["name"] == name for d in TOOL_DEFINITIONS)


def _failure_reason(category: object) -> dict:
    reason = _FAILURE_REASONS.get(category) if isinstance(category, str) else None
    return {"reason": reason} if reason else {}


def _budget(event: dict) -> dict:
    """Shares, token counts and call counts only: money is never sent."""
    out = {k: event[k] for k in _BUDGET_COUNTS if type(event.get(k)) is int and event[k] >= 0}
    out.update(_count(event, "percent_used"))
    out["exceeded"] = event.get("exceeded") is True
    return out


def _report_entry(entry: dict) -> dict:
    """One agent's final state, complete enough to rebuild a row whose
    earlier events were missed."""
    out = {**_identity(entry), **_plan_fields(entry), **_count(entry, "attempt")}
    status = entry.get("status")
    out["status"] = status if status in _REPORT_STATUSES else "failed"
    if out["status"] == "failed":
        out.update(_failure_reason(entry.get("reason")))
    return out


def to_client_event(event: dict) -> dict | None:
    kind = event.get("type")
    status = event.get("status")
    if kind == "delegation_started":
        return {"type": "plan", "agents": [_label(name) for name in event.get("agents") or []]}
    if kind == "understanding":
        return {"type": "reasoning", "text": PLANNING_TEXT}
    if kind == "tool_execution":
        tool = event.get("tool")
        return {"type": "progress", "tool": tool, **_optional_id(event)} if _is_registered_tool(tool) else None
    if kind == "agent_created":
        return {"type": "agent_created", **_identity(event), **_count(event, "depth"), **_plan_fields(event)}
    if kind == "agent_progress":
        if status == "done":
            return {"type": "agent_done", **_identity(event)}
        if status in _PROGRESS_STATUSES:
            out = {"type": "agent_progress", **_identity(event), "status": status, **_count(event, "attempt")}
            if status == "failed":
                out.update(_failure_reason(event.get("reason")))
            return out
        return None
    if kind == "budget":
        return {"type": "agent_budget", **_budget(event)}
    if kind == "execution_report":
        entries = event.get("agents") if isinstance(event.get("agents"), list) else []
        return {
            "type": "agent_report",
            "agents": [
                _report_entry(e) for e in entries[:_MAX_REPORT_AGENTS]
                if isinstance(e, dict) and _valid_id(e.get("agent_id"))
            ],
        }
    if kind == "validation" and status in _VALIDATION_STATUSES:
        return {"type": "validation", **_identity(event), "status": status}
    if kind == "collaboration" and status in _COLLABORATION_STATUSES and event.get("kind") in _COLLABORATION_KINDS:
        return {"type": "agent_collaboration", **_identity(event), "kind": event["kind"], "status": status}
    if kind == "stage" and event.get("stage") in _STAGES:
        return {"type": "agent_stage", "stage": event["stage"]}
    if kind == "verification_summary":
        out = {
            "type": "agent_verification",
            **_count(event, "completed"), **_count(event, "partial"), **_count(event, "failed"),
        }
        for key in _AGGREGATION_COUNTS:
            out.update(_count(event, key))
        return out
    if kind == "catalog":
        return _catalog(event)
    return None
