"""The audit events of whole executions: who ran what, the parent and child
ids, which specialist did each task, and how it ended. No task text, result or
tool input."""

import logging

from app.agent.governance import gate

logger = logging.getLogger(__name__)


def _specialist_of(task: dict) -> str:
    selected = task.get("selection")
    value = selected.get("specialist") if isinstance(selected, dict) else None
    return value if isinstance(value, str) else ""


def record_delegated(document: dict) -> None:
    """One event for the parent execution and one for each child, from the
    delegated execution record."""
    try:
        organization_id = document.get("organizationId")
        if not gate.active(organization_id):
            return
        parent = document["requestId"]
        actor = document.get("userId", "")
        budget = document.get("budget") or {}
        gate.record(
            organization_id, "delegated_execution", actorUserId=actor, correlationId=parent, executionId=parent,
            outcome=document.get("status", ""),
            details={"childAgents": document.get("childAgentCount"), "tokens": budget.get("spentTokens"),
                     "modelCalls": budget.get("modelCalls")},
        )
        for task in document.get("tasks") or []:
            gate.record(
                organization_id, "agent_task", actorUserId=actor, correlationId=parent,
                parentExecutionId=task.get("parentTaskId") or parent, executionId=task.get("taskId", ""),
                specialistId=_specialist_of(task), outcome=task.get("status", ""),
                reason=task.get("failureReason") or "",
                details={
                    "agentRole": task.get("agentRole"),
                    "tools": ",".join(sorted({s["tool"] for s in task.get("lookups") or []})),
                },
            )
    except Exception as exc:
        logger.error("Could not audit a delegated execution: %s", type(exc).__name__)
