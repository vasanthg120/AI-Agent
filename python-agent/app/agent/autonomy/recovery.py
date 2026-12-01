"""Phase 5.4: what a failure means, what the user is told, and how a workflow
whose process stopped is made safe to resume.

User messages are fixed text chosen by category. A raw error message only goes,
redacted, into the workflow's diagnostics, which the owner's view never
includes (see views.py and the diagnostics route).

Within a run, transient model and tool-loop failures are already retried by the
engine (app.agent.dynamic.retry_policy, master_agent._execute_leaf_with_retry)
and approved writes by executor._execute_action. This module decides what may be
tried again LATER.
"""

import logging
import time
import uuid

from app.agent.autonomy import actions, store
from app.agent.dynamic import usage_tracker
from app.billing import client as billing_client
from app.observability.guardrails import redact_secrets

logger = logging.getLogger(__name__)

# category -> (can another attempt help, what the user is told)
FAILURES: dict[str, tuple[bool, str]] = {
    "timeout": (True, "A service took too long to answer."),
    "timed_out": (True, "This step ran out of time."),
    "network": (True, "A service couldn't be reached."),
    "rate_limit": (True, "A service is busy. Try again shortly."),
    "provider_5xx": (True, "The AI provider had a temporary problem."),
    "infrastructure": (True, "A temporary problem on our side stopped this step."),
    "internal_error": (True, "An unexpected problem stopped this step."),
    "unclassified": (True, "An unexpected problem stopped this step."),
    "provider_error": (True, "The AI provider couldn't complete this step."),
    "interrupted": (True, "The run was interrupted before this step finished."),
    "budget_exhausted": (True, "A spending or usage limit was reached."),
    "authentication": (False, "A connection's sign-in failed. Reconnect it, then retry."),
    "permission_denied": (False, "Your access doesn't allow this step."),
    "not_found": (False, "Something this step needs wasn't found."),
    "invalid_request": (False, "The request for this step wasn't valid."),
    "configuration": (False, "A service isn't configured correctly."),
    "invalid_structured_output": (False, "This step's result wasn't in the required format."),
    "invalid_tool_arguments": (False, "A lookup was asked for incorrectly."),
    "integration_unavailable": (False, "An integration this step needs isn't available."),
    "specialist_unavailable": (False, "The specialist this step needs isn't available."),
    "dependency_failed": (False, "A step this one depends on didn't finish."),
    "children_failed": (True, "Every part of this step failed."),
    "action_failed": (False, "The action wasn't performed."),
}
_DEFAULT = (False, "This step couldn't be completed.")
UNKNOWN_OUTCOME_MESSAGE = (
    "This action may or may not have happened. Check the destination before allowing it to run again."
)
_MAX_DIAGNOSTICS = 100


def transient(category: str | None) -> bool:
    return FAILURES.get(category or "", _DEFAULT)[0]


def failure(category: str | None) -> dict:
    retryable, message = FAILURES.get(category or "", _DEFAULT)
    return {"category": category or "unknown", "transient": retryable, "message": message}


def diagnose(workflow: dict, step_id: str | None, category: str | None, detail: object) -> None:
    """Internal detail for an owner or admin troubleshooting. Redacted and
    bounded."""
    workflow["diagnostics"] = (workflow["diagnostics"] + [{
        "at": time.time(), "stepId": step_id, "category": category,
        "detail": redact_secrets(str(detail or ""))[:800],
    }])[-_MAX_DIAGNOSTICS:]


def note(workflow: dict, step_id: str | None, kind: str, detail: str) -> None:
    workflow["recovery"] = (workflow["recovery"] + [
        {"at": time.time(), "stepId": step_id, "kind": kind, "detail": detail[:300]}
    ])[-_MAX_DIAGNOSTICS:]


def is_stale(workflow: dict) -> bool:
    run = workflow.get("run") or {}
    return (
        workflow["status"] in (store.RUNNING, store.PLANNING)
        and run.get("leaseExpiresAt", 0) < time.time()
    )


def recover(workflow: dict) -> dict:
    """Makes a workflow whose run died resumable from its last checkpoint.
    Finished steps are untouched. A read step that was running is run again. A
    write that was in progress is resolved from the ledger, and is never
    repeated automatically."""
    if not is_stale(workflow) or workflow.get("run") is None:
        return workflow
    run_id = uuid.uuid4().hex
    if not store.take_over_stale(workflow, run_id):
        return store.get(workflow["organizationId"], workflow["userId"], workflow["_id"]) or workflow

    for step in workflow["steps"]:
        if step["status"] != "running":
            continue
        if step["kind"] == "action":
            _resolve_interrupted_action(workflow, step)
        else:
            step["status"] = "pending"
            note(workflow, step["id"], "requeued", "A read step was running when the run stopped; it will run again.")

    _account_for_lost_segment(workflow)
    if workflow["steps"]:
        workflow["status"], workflow["statusReason"] = store.PAUSED, "interrupted"
    else:
        workflow["status"], workflow["statusReason"] = store.FAILED, "interrupted"
    workflow["run"] = None
    store.save_run(workflow, run_id)
    return workflow


def _resolve_interrupted_action(workflow: dict, step: dict) -> None:
    record = actions.step_record(workflow["organizationId"], workflow["_id"], step["id"])
    if record is None:
        # Claimed nothing, so the call was never made. Approval is asked again.
        step["status"] = "pending"
        step["approval"] = None
        step["action"]["state"] = "not_prepared"
        note(workflow, step["id"], "requeued", "The action had not started; it needs approval again.")
    elif record["state"] == actions.SUCCEEDED:
        step.update(status="completed", verified=True, evidence="action_confirmed", result=record["message"])
        step["action"].update(state="done", outcome=actions.SUCCEEDED)
        note(workflow, step["id"], "reconciled", "The action had succeeded before the run stopped.")
    else:
        mark_unknown(step)
        note(workflow, step["id"], "outcome_unknown", "The run stopped while the action was in progress.")


def mark_unknown(step: dict) -> None:
    step["status"] = "unknown"
    step["verified"] = False
    step["failure"] = {"category": "unknown_outcome", "transient": False, "message": UNKNOWN_OUTCOME_MESSAGE}
    step["action"].update(state="done", outcome=actions.UNKNOWN)


def _account_for_lost_segment(workflow: dict) -> None:
    """Counts what the dead run spent against the workflow's budget, and closes
    its billing hold. The backend settles a request id once, so repeating it is
    safe."""
    segment = next((s for s in reversed(workflow["segments"]) if s.get("endedAt") is None), None)
    if segment is None:
        return
    tokens, cost = usage_tracker.current_usage(segment["requestId"])
    segment.update(endedAt=time.time(), status="interrupted", costUsd=cost, tokens=tokens)
    workflow["budget"]["spentUsd"] += cost
    workflow["budget"]["tokensUsed"] += tokens
    try:
        if tokens:
            billing_client.settle(workflow["organizationId"], workflow["userId"], segment["requestId"])
        else:
            billing_client.release(workflow["organizationId"], workflow["userId"], segment["requestId"])
    except Exception:
        # The backend's expiry sweep closes a hold nobody closed.
        logger.exception("Could not close an interrupted run's billing hold: %s", segment["requestId"])
