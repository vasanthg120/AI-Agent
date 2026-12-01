"""The MongoDB writes behind app.observability.monitoring. Everything here runs
on the writer thread, one operation at a time.

Two collections, both read by backend/src/agent-monitoring:
* agent_monitor_runs: one record per execution (its lifecycle, its agents and
  the newest events). Usage and billing stay in agent_executions and
  credit_reservations; nothing here is added up for a charge.
* agent_monitor_failures: one record per distinct failure of an execution.

No prompt, reply, tool input or tool result is stored.
"""

import hashlib
import logging
import uuid
from datetime import datetime, timedelta, timezone

from pymongo.errors import DuplicateKeyError

from app.memory.mongo_client import get_db
from app.observability.monitoring import config, errors

logger = logging.getLogger(__name__)

QUEUED, RUNNING, PLANNING, DELEGATING = "queued", "running", "planning", "delegating"
WAITING_APPROVAL, VERIFYING = "waiting_for_approval", "verifying"
COMPLETED, PARTIAL, FAILED = "completed", "partially_completed", "failed"
CANCELLED, TIMED_OUT, INTERRUPTED = "cancelled", "timed_out", "interrupted"
STATUSES = (
    QUEUED, RUNNING, PLANNING, DELEGATING, WAITING_APPROVAL, VERIFYING,
    COMPLETED, PARTIAL, FAILED, CANCELLED, TIMED_OUT, INTERRUPTED,
)
TERMINAL = (COMPLETED, PARTIAL, FAILED, CANCELLED, TIMED_OUT)

_AGENT_STATUS = {
    "queued": QUEUED, "waiting": "waiting", "running": RUNNING, "retrying": "retrying",
    "done": COMPLETED, "partial": PARTIAL, "failed": FAILED,
}
_AGENT_FINISHED = (COMPLETED, PARTIAL, FAILED, CANCELLED, INTERRUPTED)

_indexes_ready = False


def _now() -> datetime:
    return datetime.now(timezone.utc)


def when(epoch: float | None) -> datetime | None:
    return None if epoch is None else datetime.fromtimestamp(epoch, tz=timezone.utc)


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _ms(start: datetime | None, end: datetime) -> int | None:
    return None if start is None else max(int((end - _aware(start)).total_seconds() * 1000), 0)


def _expiry(now: datetime) -> datetime:
    return now + timedelta(days=config.RETENTION_DAYS)


def ensure_indexes() -> None:
    global _indexes_ready
    if _indexes_ready:
        return
    _indexes_ready = True  # tried once per process, whatever happens
    try:
        runs = get_db()[config.RUNS]
        runs.create_index([("organizationId", 1), ("executionId", 1)], unique=True)
        runs.create_index("executionId")
        runs.create_index([("createdAt", -1)])
        runs.create_index([("organizationId", 1), ("createdAt", -1)])
        runs.create_index([("organizationId", 1), ("status", 1), ("createdAt", -1)])
        runs.create_index([("organizationId", 1), ("agentId", 1), ("createdAt", -1)])
        runs.create_index([("specialists", 1), ("createdAt", -1)])
        runs.create_index([("status", 1), ("createdAt", -1)])
        runs.create_index("parentExecutionId")
        runs.create_index("expireAt", expireAfterSeconds=0)
        failures = get_db()[config.FAILURES]
        failures.create_index([("createdAt", -1)])
        failures.create_index([("organizationId", 1), ("createdAt", -1)])
        failures.create_index([("organizationId", 1), ("executionId", 1)])
        failures.create_index("executionId")
        failures.create_index([("category", 1), ("createdAt", -1)])
        failures.create_index("expireAt", expireAfterSeconds=0)
        # An existing collection, read by date for retry-call usage. Adds an
        # index only.
        get_db().delegated_executions.create_index([("completedAt", -1)])
    except Exception as exc:
        logger.warning("Could not create monitoring indexes: %s", type(exc).__name__)


def _runs():
    ensure_indexes()
    return get_db()[config.RUNS]


def _failures():
    ensure_indexes()
    return get_db()[config.FAILURES]


def _key(organization_id: str, execution_id: str) -> dict:
    if not organization_id or not execution_id:
        raise ValueError("organization and execution are both required")
    return {"organizationId": organization_id, "executionId": execution_id}


def _activity(entry: dict) -> dict:
    return {"activity": {"$each": [entry], "$slice": -config.MAX_ACTIVITY}}


def _label(value: object, limit: int = 160) -> str:
    return errors.safe_message(value, limit)


# ---- lifecycle -----------------------------------------------------------------------


def new_fields(now: datetime) -> dict:
    return {
        "statusReason": None, "currentTask": None, "progress": None, "endedAt": None, "durationMs": None,
        "provider": None, "model": None, "lastTool": None, "providers": [], "models": [], "specialists": [],
        "counts": {"llmCalls": 0, "llmFailures": 0, "toolCalls": 0, "toolFailures": 0, "toolBlocked": 0},
        "retryCount": 0, "replanCount": 0, "delegationDepth": 0, "approvalStatus": None, "approvalWaitMs": 0,
        "waitingSince": None, "budget": None, "error": None, "verification": None, "feedback": None,
        "outcome": None, "cancelRequested": False, "agents": {}, "activity": [],
        "langfuseTraceId": None, "langfuseTraceUrl": None, "createdAt": now,
    }


def start(
    organization_id: str, execution_id: str, *, user_id: str, execution_type: str, parent_id: str | None,
    workflow_id: str | None, conversation_id: str, agent_id: str, status: str, started_at: datetime,
) -> None:
    """Creates the record once. Starting it again changes nothing."""
    document = {
        **new_fields(started_at),
        "userId": user_id,
        "executionType": execution_type,
        "parentExecutionId": parent_id,
        "workflowId": workflow_id,
        "conversationId": conversation_id,
        "agentId": agent_id,
        "status": status,
        "startedAt": started_at,
        "lastEventAt": started_at,
        "expireAt": _expiry(started_at),
    }
    try:
        _runs().update_one(_key(organization_id, execution_id), {"$setOnInsert": document}, upsert=True)
    except DuplicateKeyError:
        pass


def set_status(
    organization_id: str, execution_id: str, status: str, current_task: str | None, at: datetime
) -> None:
    changes = {"status": status, "lastEventAt": at}
    if current_task is not None:
        changes["currentTask"] = _label(current_task)
    _runs().update_one({**_key(organization_id, execution_id), "endedAt": None}, {"$set": changes})


def cancel_requested(organization_id: str, execution_id: str) -> None:
    _runs().update_one(
        {**_key(organization_id, execution_id), "endedAt": None}, {"$set": {"cancelRequested": True}}
    )


def finish(
    organization_id: str, execution_id: str, status: str | None, failure: dict | None, at: datetime,
    reason: str | None = None,
) -> str | None:
    """Closes the record once and settles its failures' recovery status. A
    failed execution is never turned into a successful one."""
    query = _key(organization_id, execution_id)
    run = _runs().find_one({**query, "endedAt": None})
    if run is None:
        return None
    if status is None:
        if failure is not None:
            status = TIMED_OUT if failure["category"] == errors.MODEL_TIMEOUT else FAILED
        elif run.get("cancelRequested"):
            status = CANCELLED
        else:
            # A run with a sub-agent that failed isn't recorded as a plain
            # success, whether or not a final delegation report arrived.
            failed_agent = any(a.get("status") == FAILED for a in (run.get("agents") or {}).values())
            status = run.get("outcome") or (PARTIAL if failed_agent else COMPLETED)
    changes = {
        "status": status, "endedAt": at, "lastEventAt": at, "currentTask": None,
        "durationMs": _ms(run.get("startedAt"), at), "waitingSince": None,
        "approvalWaitMs": (run.get("approvalWaitMs") or 0) + (_ms(run.get("waitingSince"), at) or 0),
    }
    if reason:
        changes["statusReason"] = reason[:80]
    if failure is not None:
        changes["error"] = {k: failure[k] for k in ("category", "errorCode", "errorType", "message")}
    # An agent still shown as working when its execution ends didn't finish.
    leftover = CANCELLED if status == CANCELLED else INTERRUPTED
    for agent_id, agent in (run.get("agents") or {}).items():
        if agent.get("status") not in _AGENT_FINISHED:
            changes[f"agents.{agent_id}.status"] = leftover
    _runs().update_one({**query, "endedAt": None}, {"$set": changes})
    for agent in (run.get("agents") or {}).values():
        if agent.get("status") == FAILED:
            task_failure(organization_id, execution_id, agent, at)
    resolve_failures(organization_id, execution_id, status, run.get("agents") or {})
    return status


def resolve_failures(organization_id: str, execution_id: str, status: str, agents: dict) -> None:
    pending = {**_key(organization_id, execution_id), "recoveryStatus": "pending"}
    done = [agent_id for agent_id, a in agents.items() if a.get("status") == COMPLETED]
    if status == COMPLETED:
        _failures().update_many(pending, {"$set": {"recoveryStatus": "recovered", "taskCompleted": True}})
        return
    if done:
        _failures().update_many(
            {**pending, "agentInstanceId": {"$in": done}},
            {"$set": {"recoveryStatus": "recovered", "taskCompleted": True}},
        )
    _failures().update_many(pending, {"$set": {"recoveryStatus": "unresolved", "taskCompleted": False}})


# ---- activity --------------------------------------------------------------------------


def llm_call(organization_id: str, execution_id: str, call: dict, at: datetime) -> None:
    query = _key(organization_id, execution_id)
    changes = {"lastEventAt": at}
    if call["provider"]:
        changes["provider"] = call["provider"]
    if call["model"]:
        changes["model"] = call["model"]
    update = {
        "$set": changes,
        "$inc": {"counts.llmCalls": 1, "counts.llmFailures": 0 if call["success"] else 1},
        "$push": _activity({
            "at": at, "kind": "llm", "name": call["name"], "provider": call["provider"], "model": call["model"],
            "status": "ok" if call["success"] else "error", "agentId": call["agentId"],
            "latencyMs": call["latencyMs"], "inputTokens": call["inputTokens"],
            "outputTokens": call["outputTokens"],
        }),
    }
    added = {k: call[k] for k in ("provider", "model") if call[k]}
    if added:
        update["$addToSet"] = {f"{k}s": v for k, v in added.items()}
    if call["depth"]:
        update["$max"] = {"delegationDepth": call["depth"]}
    _runs().update_one(query, update)
    if call["traceId"]:
        _runs().update_one(
            {**query, "langfuseTraceId": None},
            {"$set": {"langfuseTraceId": call["traceId"], "langfuseTraceUrl": call["traceUrl"]}},
        )
    # Shown as the current task only while nothing more specific is known.
    _runs().update_one(
        {**query, "endedAt": None, "agents": {}}, {"$set": {"currentTask": f"Model call: {call['name']}"}}
    )


def tool_call(organization_id: str, execution_id: str, call: dict, at: datetime) -> None:
    outcome = "blocked" if call["blocked"] else "ok" if call["success"] else "error"
    update = {
        "$set": {"lastEventAt": at, "lastTool": call["name"]},
        "$inc": {
            "counts.toolCalls": 1,
            "counts.toolFailures": 1 if outcome == "error" else 0,
            "counts.toolBlocked": 1 if call["blocked"] else 0,
        },
        "$push": _activity({
            "at": at, "kind": "tool", "name": call["name"], "status": outcome, "agentId": call["agentId"],
            "latencyMs": call["latencyMs"],
        }),
    }
    if call["depth"]:
        update["$max"] = {"delegationDepth": call["depth"]}
    _runs().update_one(_key(organization_id, execution_id), update)


# ---- agents ------------------------------------------------------------------------------


def agent_created(organization_id: str, execution_id: str, agent: dict, at: datetime) -> None:
    query = {**_key(organization_id, execution_id), "endedAt": None}
    path = f"agents.{agent['agentId']}"
    run = _runs().find_one(query, {"agents": 1})
    if run is None:
        return
    known = run.get("agents") or {}
    if agent["agentId"] in known or len(known) >= config.MAX_AGENTS:
        return
    entry = {
        # Parents are announced before their children, so one that isn't known is
        # the root: the execution itself.
        **agent, "parentId": agent.get("parentId") if agent.get("parentId") in known else None, "name": _label(agent.get("name") or "sub-agent", 80), "task": _label(agent.get("task") or ""),
        "status": QUEUED, "attempt": 0, "createdAt": at, "startedAt": None, "endedAt": None,
    }
    update = {
        "$set": {path: entry, "lastEventAt": at},
        "$push": _activity({"at": at, "kind": "agent", "name": entry["name"], "status": QUEUED,
                            "agentId": agent["agentId"]}),
    }
    if agent.get("depth"):
        update["$max"] = {"delegationDepth": agent["depth"]}
    if agent.get("specialist"):
        update["$addToSet"] = {"specialists": agent["specialist"]}
    _runs().update_one(query, update)


def agent_status(
    organization_id: str, execution_id: str, agent_id: str, status: str, at: datetime,
    *, attempt: int | None = None, reason: str | None = None,
) -> None:
    normalized = _AGENT_STATUS.get(status)
    if normalized is None:
        return
    query = {**_key(organization_id, execution_id), "endedAt": None}
    run = _runs().find_one(query, {"agents": 1})
    agent = ((run or {}).get("agents") or {}).get(agent_id)
    if agent is None:
        return
    path = f"agents.{agent_id}"
    changes = {f"{path}.status": normalized, "lastEventAt": at}
    increments = {}
    if normalized == RUNNING:
        if not agent.get("startedAt"):
            changes[f"{path}.startedAt"] = at
        changes["status"] = RUNNING
        changes["currentTask"] = f"{agent['name']}: {agent['task']}" if agent.get("task") else agent["name"]
    if normalized in _AGENT_FINISHED:
        changes[f"{path}.endedAt"] = at
    if reason:
        changes[f"{path}.failureReason"] = reason[:80]
    if normalized == "retrying" and attempt is not None and attempt > (agent.get("attempt") or 0):
        changes[f"{path}.attempt"] = attempt
        increments["retryCount"] = attempt - (agent.get("attempt") or 0)
    update = {
        "$set": changes,
        "$push": _activity({"at": at, "kind": "agent", "name": agent["name"], "status": normalized,
                            "agentId": agent_id}),
    }
    if increments:
        update["$inc"] = increments
    _runs().update_one(query, update)


def note(organization_id: str, execution_id: str, entry: dict, at: datetime, *, replan: bool = False) -> None:
    update = {"$set": {"lastEventAt": at}, "$push": _activity({"at": at, **entry})}
    if replan:
        update["$inc"] = {"replanCount": 1}
    _runs().update_one({**_key(organization_id, execution_id), "endedAt": None}, update)


def patch(organization_id: str, execution_id: str, changes: dict) -> None:
    _runs().update_one({**_key(organization_id, execution_id), "endedAt": None}, {"$set": changes})


def get(organization_id: str, execution_id: str) -> dict | None:
    return _runs().find_one(_key(organization_id, execution_id))


def upsert_snapshot(organization_id: str, execution_id: str, snapshot: dict, insert_only: dict) -> None:
    """For an execution whose whole state is known at once (a workflow)."""
    now = snapshot["lastEventAt"]
    skip = set(snapshot) | set(insert_only)
    defaults = {k: v for k, v in new_fields(now).items() if k not in skip}
    try:
        _runs().update_one(
            _key(organization_id, execution_id),
            {"$set": snapshot, "$setOnInsert": {**defaults, **insert_only, "expireAt": _expiry(now)}},
            upsert=True,
        )
    except DuplicateKeyError:
        _runs().update_one(_key(organization_id, execution_id), {"$set": snapshot})


# ---- failures ------------------------------------------------------------------------------


def task_failure(organization_id: str, execution_id: str, agent: dict, at: datetime) -> None:
    """A delegated task that ended failed. Called from the final report and when
    the execution ends; the same task is recorded once."""
    reason = agent.get("failureReason")
    default = errors.SPECIALIST if agent.get("specialist") else errors.DELEGATION
    record_failure(organization_id, execution_id, {
        "category": errors.for_task_reason(reason, default),
        "errorType": "AgentTaskFailed", "errorCode": reason or "failed",
        "source": "delegated_task", "agentInstanceId": agent["agentId"],
        "retryCount": agent.get("attempt") or 0,
        "message": f"A delegated task failed ({reason or 'no reason given'}).",
    }, at, event_id=f"{execution_id}:{agent['agentId']}", recovery="unresolved")


def failure_id(organization_id: str, execution_id: str, failure: dict) -> str:
    parts = [organization_id, execution_id] + [
        str(failure.get(k) or "") for k in ("category", "errorCode", "provider", "model", "tool", "agentInstanceId")
    ]
    return "err-" + hashlib.sha256("\x1f".join(parts).encode("utf-8", "replace")).hexdigest()[:32]


def record_failure(
    organization_id: str, execution_id: str, failure: dict, at: datetime, *, event_id: str = "",
    recovery: str | None = None,
) -> None:
    """One record per distinct failure. The same event sent again is ignored;
    another occurrence of the same failure is counted on the same record."""
    run = _runs().find_one(
        _key(organization_id, execution_id),
        {"agents": 1, "agentId": 1, "executionType": 1, "parentExecutionId": 1, "status": 1, "endedAt": 1,
         "langfuseTraceId": 1, "userId": 1},
    ) or {}
    agent = (run.get("agents") or {}).get(failure.get("agentInstanceId") or "") or {}
    identity = failure_id(organization_id, execution_id, failure)
    event_id = event_id or uuid.uuid4().hex
    if recovery is None:
        status = run.get("status") if run.get("endedAt") else None
        if status is None:
            # With no execution record nothing will ever say how it ended.
            recovery = "pending" if run else "unknown"
        else:
            recovery = "recovered" if status == COMPLETED else "unresolved"
    completed = {"recovered": True, "unresolved": False}.get(recovery)
    first = {
        "errorId": identity, **_key(organization_id, execution_id),
        "parentExecutionId": run.get("parentExecutionId"), "executionType": run.get("executionType"),
        "userId": run.get("userId") or "", "agentId": run.get("agentId") or "",
        "agentInstanceId": failure.get("agentInstanceId"),
        "agentName": agent.get("name") or "", "specialist": agent.get("specialist") or "",
        "provider": failure.get("provider") or "", "model": failure.get("model") or "",
        "tool": failure.get("tool") or "", "category": failure["category"],
        "errorType": failure.get("errorType") or "", "errorCode": failure.get("errorCode") or "",
        "statusCode": failure.get("statusCode"), "source": failure.get("source") or "",
        "createdAt": at, "firstSeenAt": at, "expireAt": _expiry(at),
        "langfuseTraceId": failure.get("langfuseTraceId") or run.get("langfuseTraceId"),
    }
    try:
        _failures().update_one(
            {"_id": identity, "eventIds": {"$ne": event_id}, f"eventIds.{config.MAX_FAILURE_EVENTS - 1}": {"$exists": False}},
            {
                "$setOnInsert": first,
                "$set": {
                    "lastSeenAt": at, "message": safe(failure.get("message")),
                    "retryCount": int(failure.get("retryCount") or 0),
                    "recoveryStatus": recovery, "taskCompleted": completed,
                },
                "$addToSet": {"eventIds": event_id},
                "$inc": {"occurrences": 1},
            },
            upsert=True,
        )
    except DuplicateKeyError:
        # The record exists and this event is already on it, or it is full.
        pass


def system_failure(failure: dict, at: datetime, *, organization_id: str = "") -> None:
    """A failure with no execution behind it, such as a scheduled sync. One
    record per distinct failure, organization and hour, so an outage can't
    create records without end. backend/src/agent-monitoring/ingest writes the
    same shape."""
    reference = f"none:{failure.get('source') or ''}:{at.strftime('%Y-%m-%dT%H')}"
    identity = failure_id(organization_id, reference, failure)
    first = {
        "errorId": identity, "organizationId": organization_id, "executionId": "",
        "parentExecutionId": None, "executionType": None, "userId": "", "agentId": "",
        "agentInstanceId": None, "agentName": "", "specialist": "", "provider": "", "model": "", "tool": "",
        "category": failure["category"], "errorType": failure.get("errorType") or "",
        "errorCode": failure.get("errorCode") or "", "statusCode": failure.get("statusCode"),
        "source": failure.get("source") or "", "createdAt": at, "firstSeenAt": at, "expireAt": _expiry(at),
        "langfuseTraceId": None,
    }
    try:
        _failures().update_one(
            {"_id": identity, f"eventIds.{config.MAX_FAILURE_EVENTS - 1}": {"$exists": False}},
            {
                "$setOnInsert": first,
                "$set": {
                    "lastSeenAt": at, "message": safe(failure.get("message")), "retryCount": 0,
                    "recoveryStatus": "unknown", "taskCompleted": None,
                },
                "$addToSet": {"eventIds": uuid.uuid4().hex},
                "$inc": {"occurrences": 1},
            },
            upsert=True,
        )
    except DuplicateKeyError:
        pass  # the record is full


def safe(message: object) -> str:
    return errors.safe_message(message)
