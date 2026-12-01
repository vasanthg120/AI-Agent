"""The record of one delegated execution (Phase 2.9): one document per request in
the `delegated_executions` collection.

request_id is the parent execution id and the billing reference; each task's id
is its child execution id. Every document carries organizationId, and any reader
must filter on it. Nothing in the app reads this collection over HTTP yet.

It holds identifiers, names, statuses, timings, token counts and the provider
cost estimate. It never holds task text, results, tool input, reviewer findings,
prompts or credentials. It is a trace, not the bill: settlement still adds up
agent_executions (backend/src/billing/reservation.service.ts).
"""

import logging
from datetime import datetime, timezone

from app.agent.dynamic import aggregation
from app.agent.governance import config as governance_config
from app.memory.mongo_client import get_db
from app.observability import monitoring
from app.observability.guardrails import redact_secrets

logger = logging.getLogger(__name__)


def _when(epoch: float | None) -> datetime | None:
    return None if epoch is None else datetime.fromtimestamp(epoch, tz=timezone.utc)


def _label(name: object) -> str:
    return redact_secrets(" ".join(str(name or "").split()))[:80] or "sub-agent"


def overall_status(result: dict | None, ledger, *, cancelled: bool) -> str:
    """completed | partial | failed | cancelled | budget_exceeded"""
    if cancelled:
        return "cancelled"
    if ledger.denials:
        return "budget_exceeded"
    if result is None:
        return "failed"
    report = result.get("verification")
    if report is None:
        statuses = [a.status for a in result.get("agents", [])]
    else:
        statuses = [t["status"] for t in report["tasks"]] + ["failed"] * len(report["unscheduled"])
    if statuses and all(s == "done" for s in statuses):
        return "completed"
    return "partial" if any(s in ("done", "partial") for s in statuses) else "failed"


def _phase4_task_fields(record: dict, result: dict | None) -> dict:
    """Which specialist ran a task and why, and what its lookups did: tool names
    and outcomes only, never their arguments or what they returned."""
    if "selection" not in (result or {}):
        return {}
    aggregated = result.get("aggregation") or {}
    return {
        "selection": record.get("selection"),
        "lookups": [
            {"tool": s["tool"], "outcome": s["outcome"], "retrievedAt": _when(s["retrieved_at"])}
            for s in aggregated.get("sources", []) if s["task_id"] == record["task_id"]
        ],
    }


def _phase4_fields(result: dict | None) -> dict:
    """Counts and ids for later analysis; absent without Phase 4."""
    selected = (result or {}).get("selection")
    if selected is None:
        return {}
    aggregated = result.get("aggregation")
    return {
        "selection": {
            "complexity": selected["complexity"],
            "requiredCapabilities": selected["required"],
            "unmetCapabilities": [{"id": u["id"], "code": u["code"]} for u in selected["unmet"]],
        },
        "aggregation": None if aggregated is None else aggregation.counts(aggregated),
    }


def build(
    *, request_id: str, organization_id: str, user_id: str, conversation_id: str, ledger,
    result: dict | None, status: str,
) -> dict:
    snapshot = ledger.snapshot()
    report = (result or {}).get("verification")
    evidence = {t["task_id"]: t["evidence"] for t in report["tasks"]} if report else {}
    tasks = []
    for record in (result or {}).get("plan", []):
        used = ledger.agent_usage(record["task_id"])
        tasks.append({
            "taskId": record["task_id"],
            "parentTaskId": record["parent_task_id"],
            "agentRole": _label(record["assigned_agent"]),
            "depth": record.get("depth"),
            "dependencies": record["dependencies"],
            "status": record["status"],
            "failureReason": record.get("failure_category"),
            "retryCount": record.get("retry_count", 0),
            "verification": evidence.get(record["task_id"]),
            "startedAt": _when(record.get("started_at")),
            "completedAt": _when(record.get("completed_at")),
            **used,
            **_phase4_task_fields(record, result),
        })
    calls = [
        {**row, "startedAt": _when(row["startedAt"]), "completedAt": _when(row["completedAt"])}
        for row in ledger.records
    ]
    return {
        **_phase4_fields(result),
        "requestId": request_id,
        "organizationId": organization_id,
        "userId": user_id,
        "conversationId": conversation_id,
        "status": status,
        "startedAt": _when(ledger.started_at),
        "completedAt": datetime.now(timezone.utc),
        "durationMs": snapshot["durationMs"],
        # The root is the parent execution itself, so it isn't a child agent.
        "childAgentCount": sum(1 for t in tasks if t["parentTaskId"]),
        "budget": snapshot,
        "calls": calls,
        "tasks": tasks,
        "verification": None if report is None else {
            "performed": report["performed"],
            "objectiveMet": report["objective_met"],
            "completed": report["completed"],
            "partial": report["partial"],
            "failed": report["failed"],
            "neverRun": len(report["unscheduled"]),
        },
    }


def save(document: dict) -> None:
    """Writing the trace must never fail a request."""
    monitoring.delegated_report(document)  # does nothing unless monitoring is on; never raises
    if governance_config.ENABLED:
        from app.agent.governance import execution_audit

        execution_audit.record_delegated(document)  # never raises
    try:
        get_db().delegated_executions.update_one(
            {"requestId": document["requestId"], "organizationId": document["organizationId"]},
            {"$set": document},
            upsert=True,
        )
    except Exception:
        logger.exception("Could not save the delegated execution record: request_id=%s", document["requestId"])
