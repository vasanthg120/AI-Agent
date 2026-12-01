"""Agent execution monitoring (Phase 7). The only module the rest of the app
calls.

Every function does nothing unless AGENT_MONITORING_ENABLED is on, never
raises, and only queues its write (app.observability.monitoring.writer).
Monitoring observes an execution; nothing here changes what one does.
"""

import functools
import logging
import threading
import uuid
from collections import OrderedDict
from contextlib import contextmanager
from datetime import datetime, timezone

from app.observability.monitoring import config, errors, recorder, writer
from app.observability.monitoring.recorder import (  # noqa: F401  (the status names)
    CANCELLED, COMPLETED, DELEGATING, FAILED, INTERRUPTED, PARTIAL, PLANNING, QUEUED, RUNNING, TIMED_OUT,
    VERIFYING, WAITING_APPROVAL,
)

logger = logging.getLogger(__name__)

_MAX_KNOWN = 2000

_lock = threading.Lock()
# What this process knows about a running execution, by request id. Used to
# attach calls made on pool threads, and to label Langfuse spans.
_known: "OrderedDict[str, dict]" = OrderedDict()
_ambient = threading.local()


def enabled() -> bool:
    return config.ENABLED


def _safely(operation):
    """Off: nothing. On: whatever goes wrong stays here."""

    @functools.wraps(operation)
    def wrapper(*args, **kwargs):
        if not config.ENABLED:
            return None
        try:
            return operation(*args, **kwargs)
        except Exception as exc:
            logger.warning("Monitoring failed in %s: %s", operation.__name__, type(exc).__name__)
            return None

    return wrapper


def _now() -> datetime:
    return datetime.now(timezone.utc)


def flush(timeout: float = 5.0) -> bool:
    return writer.flush(timeout)


def execution_info(organization_id: str | None, request_id: str) -> dict:
    with _lock:
        info = _known.get(request_id)
    if info is None or (organization_id and info["organizationId"] != organization_id):
        return {}
    return dict(info)


def agent_info(execution_id: str, agent_id: str) -> dict:
    with _lock:
        info = _known.get(execution_id)
        return dict(((info or {}).get("agents") or {}).get(agent_id) or {})


def _resolve(organization_id: str | None, request_id: str) -> tuple[str, str] | None:
    """Which execution a call belongs to. A known execution of another
    organization is never matched."""
    if request_id:
        info = execution_info(organization_id, request_id)
        if info:
            return info["organizationId"], info["executionId"]
    else:
        current = getattr(_ambient, "execution", None)
        if current and (not organization_id or current[0] == organization_id):
            return current
    if organization_id and request_id:
        return organization_id, request_id
    return None


# ---- lifecycle --------------------------------------------------------------------------


@_safely
def start(
    execution_id: str, organization_id: str | None, *, user_id: str = "", execution_type: str = "chat",
    parent_id: str | None = None, workflow_id: str | None = None, conversation_id: str = "",
    agent_id: str | None = None, status: str = RUNNING,
) -> None:
    if not execution_id or not organization_id:
        return
    info = {
        "organizationId": organization_id, "executionId": execution_id, "userId": user_id or "",
        "executionType": execution_type, "parentExecutionId": parent_id, "workflowId": workflow_id,
        "agentId": agent_id or "default", "agents": {},
    }
    with _lock:
        _known[execution_id] = info
        while len(_known) > _MAX_KNOWN:
            _known.popitem(last=False)
    at = _now()
    writer.submit(lambda: recorder.start(
        organization_id, execution_id, user_id=user_id or "", execution_type=execution_type, parent_id=parent_id,
        workflow_id=workflow_id, conversation_id=conversation_id or "", agent_id=agent_id or "default",
        status=status, started_at=at,
    ))


@_safely
def set_status(execution_id: str, organization_id: str | None, status: str, current_task: str | None = None) -> None:
    if not execution_id or not organization_id:
        return
    at = _now()
    writer.submit(lambda: recorder.set_status(organization_id, execution_id, status, current_task, at))


@_safely
def cancelled(execution_id: str, organization_id: str | None) -> None:
    if execution_id and organization_id:
        writer.submit(lambda: recorder.cancel_requested(organization_id, execution_id))


def _failure_of(error: BaseException, source: str, default: str) -> dict:
    return {**errors.classify(error, default), "message": errors.safe_message(error), "source": source}


@_safely
def finish(
    execution_id: str, organization_id: str | None, *, status: str | None = None,
    error: BaseException | None = None, source: str = "execution", default_category: str = errors.INTERNAL,
    reason: str | None = None,
) -> None:
    """Ends an execution. With no status: failed or timed out for an error,
    cancelled if that was asked for, else what delegation found, else completed."""
    if not execution_id or not organization_id:
        return
    at = _now()
    failure = None if error is None else _failure_of(error, source, default_category)

    def operation() -> None:
        if failure is not None:
            recorder.record_failure(
                organization_id, execution_id, failure, at, event_id=f"{execution_id}:{source}"
            )
        final = recorder.finish(organization_id, execution_id, status, failure, at, reason)
        if final is not None:
            from app.observability.monitoring import traces

            traces.finish(organization_id, execution_id, final)

    writer.submit(operation)


@_safely
def refused(execution_id: str, organization_id: str | None, *, user_id: str, agent_id: str | None, message: str) -> None:
    """A request the organization's policy refused before anything ran."""
    if not execution_id or not organization_id:
        return
    at = _now()
    failure = {
        "category": errors.PERMISSION_DENIED, "errorType": "AgentNotPermitted", "errorCode": "agent_not_permitted",
        "message": errors.safe_message(message), "source": "agent_policy", "agentInstanceId": None,
    }
    writer.submit(lambda: recorder.record_failure(
        organization_id, execution_id, failure, at, event_id=execution_id, recovery="unresolved"
    ))


@_safely
def failure(
    execution_id: str, organization_id: str | None, error: BaseException, *, source: str,
    category: str = errors.INTERNAL,
) -> None:
    """A failure that doesn't by itself end the execution."""
    if not execution_id or not organization_id:
        return
    at = _now()
    details = _failure_of(error, source, category)
    event_id = uuid.uuid4().hex
    writer.submit(lambda: recorder.record_failure(organization_id, execution_id, details, at, event_id=event_id))


@_safely
def job_failure(
    source: str, error: BaseException, *, organization_id: str | None = None, category: str = errors.SCHEDULED,
) -> None:
    """A scheduled job that failed with no execution to attach it to.
    organization_id comes from the job's own records, never from a request."""
    at = _now()
    details = _failure_of(error, str(source)[:80], category)
    writer.submit(lambda: recorder.system_failure(details, at, organization_id=str(organization_id or "")))


def organization_of(organization_id: str | None, user_id: str) -> str | None:
    """The organization a job belongs to, for monitoring only: the caller's
    token, else the user's own account record. None with monitoring off."""
    if not config.ENABLED or organization_id:
        return organization_id
    try:
        from bson import ObjectId

        from app.memory.mongo_client import get_db

        if not ObjectId.is_valid(user_id):
            return None
        user = get_db().users.find_one({"_id": ObjectId(user_id)}, {"organizationId": 1})
        value = (user or {}).get("organizationId")
        return str(value) if value else None
    except Exception as exc:
        logger.warning("Monitoring couldn't read a job's organization: %s", type(exc).__name__)
        return None


@contextmanager
def execution(execution_type: str, organization_id: str | None, *, user_id: str = "", request_id: str = "",
              agent_id: str | None = None, category: str = errors.BACKGROUND):
    """A background or scheduled job. Calls it makes on this thread without a
    request id are attached to it. Re-raises whatever the job raises."""
    if not config.ENABLED or not organization_id:
        yield None
        return
    execution_id = request_id or f"{execution_type}-{uuid.uuid4().hex}"
    start(execution_id, organization_id, user_id=user_id, execution_type=execution_type, agent_id=agent_id)
    previous = getattr(_ambient, "execution", None)
    _ambient.execution = (organization_id, execution_id)
    try:
        yield execution_id
    except BaseException as exc:
        finish(execution_id, organization_id, error=exc, source=execution_type, default_category=category)
        raise
    else:
        finish(execution_id, organization_id)
    finally:
        _ambient.execution = previous


# ---- model and tool calls ------------------------------------------------------------------


@_safely
def llm_call(
    organization_id: str | None, request_id: str, *, name: str, provider: str, model: str, success: bool,
    error: BaseException | None, latency_ms: float, input_tokens: int, output_tokens: int,
    agent_instance_id: str | None = None, delegation_depth: int | None = None, trace_id: str | None = None,
    trace_url: str | None = None,
) -> None:
    target = _resolve(organization_id, request_id)
    if target is None:
        return
    org, execution_id = target
    at = _now()
    call = {
        "name": str(name)[:80], "provider": provider or "", "model": model or "", "success": success,
        "latencyMs": round(latency_ms), "inputTokens": input_tokens, "outputTokens": output_tokens,
        "agentId": agent_instance_id, "depth": delegation_depth or 0, "traceId": trace_id, "traceUrl": trace_url,
    }
    failure = None
    if not success and error is not None:
        failure = {
            **_failure_of(error, "llm", errors.LLM_PROVIDER), "provider": provider, "model": model,
            "agentInstanceId": agent_instance_id, "langfuseTraceId": trace_id,
        }
    event_id = uuid.uuid4().hex

    def operation() -> None:
        recorder.llm_call(org, execution_id, call, at)
        if failure is not None:
            recorder.record_failure(org, execution_id, failure, at, event_id=event_id)

    writer.submit(operation)


def _tool_category(name: str, blocked: bool, reason: str) -> str:
    if blocked:
        return errors.APPROVAL if "approval" in reason.lower() else errors.PERMISSION_DENIED
    from app.agent.governance import catalog

    return errors.TOOL if catalog.integration_of(name) in ("internal", "unknown") else errors.INTEGRATION


@_safely
def tool_call(
    organization_id: str | None, request_id: str, *, name: str, success: bool, blocked: bool = False,
    block_reason: str | None = None, error: object = None, latency_ms: float = 0.0,
    agent_instance_id: str | None = None, delegation_depth: int | None = None,
) -> None:
    target = _resolve(organization_id, request_id)
    if target is None:
        return
    org, execution_id = target
    at = _now()
    call = {
        "name": str(name)[:80], "success": success, "blocked": blocked, "latencyMs": round(latency_ms),
        "agentId": agent_instance_id, "depth": delegation_depth or 0,
    }
    failure = None
    if blocked or not success:
        category = _tool_category(name, blocked, block_reason or "")
        details = (
            errors.classify(error, category) if isinstance(error, BaseException)
            else {"errorType": "ToolBlocked" if blocked else "ToolError",
                  "errorCode": "tool_blocked" if blocked else "tool_failed", "statusCode": None}
        )
        failure = {
            **details, "category": category,
            # A block reason is written by this service. A tool's own error can
            # quote the data it was working on, so only its type is kept.
            "message": errors.safe_message(block_reason) if blocked else f"The tool '{name}' failed.",
            "source": "tool", "tool": name, "agentInstanceId": agent_instance_id,
        }
    event_id = uuid.uuid4().hex

    def operation() -> None:
        recorder.tool_call(org, execution_id, call, at)
        if failure is not None:
            recorder.record_failure(org, execution_id, failure, at, event_id=event_id)

    writer.submit(operation)


# ---- delegation --------------------------------------------------------------------------------


_STAGES = {"planning": PLANNING, "verifying": VERIFYING, "synthesizing": RUNNING}


def _remember_agent(execution_id: str, agent: dict) -> None:
    with _lock:
        info = _known.get(execution_id)
        if info is not None and len(info["agents"]) < config.MAX_AGENTS:
            info["agents"][agent["agentId"]] = agent


@_safely
def agent_event(request_id: str, organization_id: str | None, event: dict) -> None:
    """One of app.agent.dynamic's internal progress events. Only identifiers,
    names, statuses and the planner's short summary are read from it."""
    target = _resolve(organization_id, request_id)
    if target is None or not isinstance(event, dict):
        return
    org, execution_id = target
    kind, at = event.get("type"), _now()
    if kind == "delegation_started":
        info = execution_info(org, execution_id)
        changes = {"executionType": "delegated_chat"} if info.get("executionType") == "chat" else {}

        def delegating() -> None:
            recorder.set_status(org, execution_id, DELEGATING, "Delegating to sub-agents", at)
            if changes:
                recorder.patch(org, execution_id, changes)

        writer.submit(delegating)
    elif kind == "stage":
        stage = event.get("stage")
        if stage in _STAGES:
            writer.submit(lambda: recorder.set_status(org, execution_id, _STAGES[stage], stage.capitalize(), at))
        elif stage == "restricted_fallback":
            failure = {
                "category": errors.DELEGATION, "errorType": "DelegationFallback",
                "errorCode": "restricted_fallback", "source": "delegation",
                "message": "Delegation failed before any sub-agent did work; the main agent answered instead.",
            }
            writer.submit(lambda: recorder.record_failure(
                org, execution_id, failure, at, event_id=f"{execution_id}:fallback"
            ))
    elif kind == "agent_created" and event.get("agent_id"):
        agent = {
            "agentId": str(event["agent_id"])[:80], "name": str(event.get("agent") or "sub-agent")[:80],
            "parentId": event.get("parent_id"), "depth": event.get("depth") or 1,
            "specialist": str(event.get("specialist") or "")[:80], "task": str(event.get("summary") or "")[:160],
        }
        _remember_agent(execution_id, agent)
        writer.submit(lambda: recorder.agent_created(org, execution_id, agent, at))
    elif kind == "agent_progress" and event.get("agent_id"):
        agent_id, status = str(event["agent_id"]), str(event.get("status") or "")
        attempt, reason = event.get("attempt"), event.get("reason")
        writer.submit(lambda: recorder.agent_status(
            org, execution_id, agent_id, status, at,
            attempt=attempt if isinstance(attempt, int) else None,
            reason=reason if isinstance(reason, str) else None,
        ))
    elif kind == "validation" and event.get("status") == "failed":
        failure = {
            "category": errors.VERIFICATION, "errorType": "ValidationFailed", "errorCode": "output_invalid",
            "source": "validation", "agentInstanceId": event.get("agent_id"),
            "message": "A sub-agent's result didn't satisfy its required output.",
        }
        event_id = uuid.uuid4().hex
        writer.submit(lambda: recorder.record_failure(org, execution_id, failure, at, event_id=event_id))
    elif kind == "collaboration":
        # A specialist added after the first plan is a change of plan.
        replan = event.get("kind") == "specialist" and event.get("status") == "granted"
        entry = {
            "kind": "collaboration", "name": str(event.get("kind") or "")[:40],
            "status": str(event.get("status") or "")[:40], "agentId": event.get("agent_id"),
        }
        writer.submit(lambda: recorder.note(org, execution_id, entry, at, replan=replan))


_REPORT_STATUS = {
    "completed": None, "partial": PARTIAL, "failed": FAILED, "cancelled": CANCELLED, "budget_exceeded": PARTIAL,
}
_TASK_STATUS = {"done": COMPLETED, "partial": PARTIAL, "failed": FAILED}


def _aggregate_budget(budget: dict) -> dict:
    limits = budget.get("limits") or {}
    return {
        "unit": "providerCostUsd",
        "limit": limits.get("maxCostUsd"),
        "consumed": budget.get("spentCostUsd"),
        "remaining": budget.get("remainingCostUsd"),
        "tokensUsed": budget.get("spentTokens"),
        "tokenLimit": limits.get("maxTokens"),
        "modelCalls": budget.get("modelCalls"),
        "refusedCalls": budget.get("deniedCalls"),
        "exceededLimits": budget.get("exceededLimits") or [],
    }


@_safely
def delegated_report(document: dict) -> None:
    """The final record of a delegated run (app.agent.dynamic.execution_report):
    every task's last state, the spend limits and the verification result."""
    organization_id, request_id = document.get("organizationId"), document.get("requestId")
    target = _resolve(organization_id, request_id or "")
    if target is None:
        return
    org, execution_id = target
    tasks = document.get("tasks") or []
    roots = {t["taskId"] for t in tasks if not t.get("parentTaskId")}
    status = document.get("status", "")
    budget = _aggregate_budget(document.get("budget") or {})
    verification = document.get("verification")
    agents = []
    for task in tasks:
        if task["taskId"] in roots:  # the root is the execution itself
            continue
        selected = task.get("selection") if isinstance(task.get("selection"), dict) else {}
        agents.append({
            "agentId": task["taskId"], "name": task.get("agentRole") or "sub-agent",
            "parentId": None if task.get("parentTaskId") in roots else task.get("parentTaskId"),
            "depth": task.get("depth") or 1, "specialist": str(selected.get("specialist") or ""),
            "status": _TASK_STATUS.get(task.get("status"), INTERRUPTED),
            "attempt": task.get("retryCount") or 0, "failureReason": task.get("failureReason"),
            "startedAt": task.get("startedAt"), "endedAt": task.get("completedAt"),
            "dependencies": task.get("dependencies") or [],
            "modelCalls": task.get("modelCalls"), "inputTokens": task.get("inputTokens"),
            "outputTokens": task.get("outputTokens"), "costUsd": task.get("costUsd"),
        })
    agents = agents[: config.MAX_AGENTS]
    at = _now()

    def operation() -> None:
        run = recorder.get(org, execution_id)
        if run is None or run.get("endedAt"):
            return
        known = run.get("agents") or {}
        changes = {
            "outcome": _REPORT_STATUS.get(status, PARTIAL),
            "budget": budget,
            "verification": None if verification is None else {**verification, "kind": "automated_review"},
            "retryCount": sum(a["attempt"] for a in agents),
            "delegationDepth": max([run.get("delegationDepth") or 0] + [a["depth"] for a in agents]),
            "lastEventAt": at,
        }
        if status == "budget_exceeded":
            changes["statusReason"] = "budget_exhausted"
        for agent in agents:
            before = known.get(agent["agentId"]) or {}
            changes[f"agents.{agent['agentId']}"] = {
                "task": "", **before, **{k: v for k, v in agent.items() if v is not None or k not in before},
                # None is a value here: a child of the root hangs off the execution itself.
                "parentId": agent["parentId"],
                "name": errors.safe_message(agent["name"], 80),
            }
        changes["specialists"] = sorted(
            set(run.get("specialists") or []) | {a["specialist"] for a in agents if a["specialist"]}
        )
        recorder.patch(org, execution_id, changes)
        for agent in agents:
            if agent["status"] == FAILED:
                recorder.task_failure(org, execution_id, agent, at)
        if budget["refusedCalls"]:
            recorder.record_failure(org, execution_id, {
                "category": errors.BUDGET, "errorType": "BudgetExhaustedError", "errorCode": "spend_limit",
                "source": "spend_ledger",
                "message": "The spending limit refused a model call: " + ", ".join(budget["exceededLimits"]),
            }, at, event_id=f"{execution_id}:budget")

    writer.submit(operation)


# ---- autonomous workflows ------------------------------------------------------------------


_WORKFLOW_STATUS = {
    "planning": PLANNING, "needs_input": QUEUED, "planned": QUEUED, "running": RUNNING,
    "awaiting_approval": WAITING_APPROVAL, "paused": INTERRUPTED, "completed": COMPLETED,
    "partially_completed": PARTIAL, "failed": FAILED, "cancelled": CANCELLED,
}
_STEP_STATUS = {
    "done": COMPLETED, "completed": COMPLETED, "partial": PARTIAL, "failed": FAILED, "running": RUNNING,
    "awaiting_approval": WAITING_APPROVAL, "cancelled": CANCELLED, "blocked": "blocked", "pending": QUEUED,
    "needs_input": "waiting",
}


def _workflow_status(status: str, reason: str | None) -> str:
    if status == "paused":
        if reason == "time_limit":
            return TIMED_OUT
        if reason == "budget_exhausted":
            return PARTIAL
    return _WORKFLOW_STATUS.get(status, RUNNING)


def _workflow_snapshot(workflow: dict) -> tuple[dict, dict, list[dict], list[dict]]:
    """(current fields, fields set once, failures, finished runs), copied now
    because the caller goes on changing the document."""
    steps = [s for s in workflow.get("steps") or [] if s.get("status") != "superseded"]
    status = _workflow_status(workflow["status"], workflow.get("statusReason"))
    done = sum(s.get("status") in ("done", "completed", "partial") for s in steps)
    agents, failures = {}, []
    approval = None
    for step in steps[: config.MAX_AGENTS]:
        action = step.get("action") or {}
        decision = step.get("approval")
        if decision is not None:
            current = decision.get("decision") or "pending"
            if approval != "pending":
                approval = current
        step_status = _STEP_STATUS.get(step.get("status"), str(step.get("status") or ""))
        attempts = step.get("attempts") or 0
        agents[str(step["id"])] = {
            "agentId": str(step["id"]), "name": errors.safe_message(step.get("title") or step["id"], 80),
            "parentId": None, "depth": 1, "specialist": str(step.get("specialistName") or "")[:80],
            "task": "", "status": step_status, "attempt": max(attempts - 1, 0),
            "dependencies": step.get("dependsOn") or [], "durationMs": step.get("durationMs"),
            "tokens": step.get("tokens"), "tool": action.get("tool") or "",
            "verified": step.get("verified"),
            "approvalStatus": None if decision is None else decision.get("decision") or "pending",
        }
        failure = step.get("failure")
        if failure:
            category = errors.for_task_reason(failure.get("category"), errors.WORKFLOW)
            recovery = (
                "recovered" if step_status in (COMPLETED, PARTIAL)
                else "unresolved" if workflow["status"] in ("completed", "partially_completed", "failed", "cancelled")
                else "pending"
            )
            failures.append({
                "eventId": f"{workflow['_id']}:{step['id']}:{attempts}", "recovery": recovery,
                "failure": {
                    "category": category, "errorType": "WorkflowStepFailed",
                    "errorCode": str(failure.get("category") or "failed")[:80], "source": "workflow_step",
                    "agentInstanceId": str(step["id"]), "tool": action.get("tool") or "",
                    "retryCount": max(attempts - 1, 0),
                    "message": f"A workflow step failed ({failure.get('category') or 'no reason given'}).",
                },
            })
    reason = workflow.get("statusReason")
    if workflow["status"] == "failed" and reason in ("invalid_plan", "planning_failed", "internal_error"):
        revised = bool(workflow.get("revisions"))
        category = (
            errors.WORKFLOW if reason == "internal_error" else errors.REPLANNING if revised else errors.PLANNING
        )
        failures.append({
            "eventId": f"{workflow['_id']}:{reason}:{workflow.get('revision', 0)}", "recovery": "unresolved",
            "failure": {
                "category": category, "errorType": "WorkflowFailed", "errorCode": reason, "source": "workflow",
                "message": f"The workflow failed ({reason}).",
            },
        })
    budget = workflow.get("budget") or {}
    limit, spent = budget.get("limitUsd") or 0, budget.get("spentUsd") or 0
    now = _now()
    terminal = workflow["status"] in ("completed", "partially_completed", "failed", "cancelled")
    running = next((s for s in steps if s.get("status") == "running"), None)
    snapshot = {
        "status": status, "statusReason": reason, "lastEventAt": now, "endedAt": now if terminal else None,
        "currentTask": None if running is None else errors.safe_message(running.get("title") or running["id"], 160),
        "progress": {"done": done, "total": len(steps), "unit": "steps"} if steps else None,
        "agents": agents, "specialists": sorted({a["specialist"] for a in agents.values() if a["specialist"]}),
        "retryCount": sum(a["attempt"] for a in agents.values()),
        "replanCount": len(workflow.get("revisions") or []), "delegationDepth": 1 if steps else 0,
        "approvalStatus": approval,
        "budget": {
            "unit": "providerCostUsd", "limit": limit, "consumed": spent, "remaining": max(limit - spent, 0),
            "tokensUsed": budget.get("tokensUsed"), "modelCalls": budget.get("modelCalls"),
        },
        # The person's own verdict, kept apart from how the run ended.
        "feedback": workflow.get("feedback") and {"accepted": bool(workflow["feedback"].get("accepted"))},
    }
    started = recorder.when(workflow.get("createdAt")) or now
    once = {
        "userId": workflow.get("userId") or "", "executionType": "workflow", "parentExecutionId": None,
        "workflowId": workflow["_id"], "conversationId": workflow.get("conversationId") or "",
        "agentId": workflow.get("agentId") or "default", "startedAt": started, "createdAt": started,
    }
    ended = [
        {"requestId": s["requestId"], "cancelled": s.get("status") == "cancelled"}
        for s in workflow.get("segments") or [] if s.get("endedAt")
    ]
    return snapshot, once, failures, ended[-1:]


@_safely
def workflow_saved(workflow: dict) -> None:
    """After each saved change to an autonomous workflow."""
    organization_id, workflow_id = workflow.get("organizationId"), workflow.get("_id")
    if not organization_id or not workflow_id:
        return
    snapshot, once, failures, ended = _workflow_snapshot(workflow)
    # A run (planning or execution) is finished once the workflow that follows
    # it has been saved: its own status comes from where that left things.
    run_status = {
        FAILED: FAILED, CANCELLED: CANCELLED, TIMED_OUT: TIMED_OUT, INTERRUPTED: INTERRUPTED, PARTIAL: PARTIAL,
    }.get(snapshot["status"], COMPLETED)
    still_running = workflow["status"] in ("running", "planning")

    def operation() -> None:
        at = snapshot["lastEventAt"]
        before = recorder.get(organization_id, workflow_id) or {}
        waited = before.get("approvalWaitMs") or 0
        since = before.get("waitingSince")
        if snapshot["status"] == WAITING_APPROVAL:
            since = since or at
        elif since is not None:
            waited += recorder._ms(since, at) or 0
            since = None
        duration = recorder._ms(once["startedAt"], snapshot["endedAt"]) if snapshot["endedAt"] else None
        recorder.upsert_snapshot(
            organization_id, workflow_id,
            {**snapshot, "approvalWaitMs": waited, "waitingSince": since, "durationMs": duration},
            once,
        )
        for item in failures:
            recorder.record_failure(
                organization_id, workflow_id, item["failure"], at, event_id=item["eventId"],
                recovery=item["recovery"],
            )
        if snapshot["status"] == COMPLETED:
            recorder.resolve_failures(organization_id, workflow_id, COMPLETED, snapshot["agents"])
        if still_running:
            return
        for segment in ended:
            final = recorder.finish(
                organization_id, segment["requestId"], CANCELLED if segment["cancelled"] else run_status, None, at
            )
            if final is not None:
                from app.observability.monitoring import traces

                traces.finish(organization_id, segment["requestId"], final)

    writer.submit(operation)
