"""What governance adds to an autonomous workflow's writes.

The owner's approval of the exact input stays as it was. Where an organization
rule also asks for a manager or admin, that central approval is needed as well,
and is used up immediately before the call. Nothing here can approve anything.
"""

import logging
import uuid

from app.agent.governance import approvals, context, policy

logger = logging.getLogger(__name__)

_LEVEL = {"admin": "an admin", "manager": "a manager or admin"}


def access_refusal(organization_id: str, user_id: str, agent_id: str | None, tool: str) -> tuple[str, str] | None:
    """(code, reason) why policy doesn't let this user's workflow use this
    action now, else None. Read each time, so a revocation applies at once."""
    try:
        governance = policy.load(organization_id)
        if governance is None:
            return None
        subject = policy.load_subject(user_id, organization_id)
        if subject is None:
            return "not_permitted", "this account can't act for the organization"
        agent = context.agent_key(agent_id, organization_id)
        decision = policy.check_tool(governance, subject, tool, {}, (agent,))
    except policy.GovernanceUnavailable:
        return "not_permitted", "your organization's policy couldn't be checked"
    return None if decision.allowed else ("not_permitted", decision.reason)


def _requirement(organization_id: str, tool: str, payload: dict) -> dict | None:
    governance = policy.load(organization_id)
    if governance is None:
        return None
    return policy.approval_requirement(governance, tool, {**payload, "confirmed": True})


def _request(workflow: dict, step: dict, payload: dict, requirement: dict) -> dict:
    return approvals.open_request(
        organization_id=workflow["organizationId"], requested_by=workflow["userId"],
        tool=step["action"]["tool"], payload=payload, requirement=requirement,
        workflow_id=workflow["_id"], step_id=step["id"], correlation_id=workflow["_id"],
        agent_id=context.agent_key(workflow.get("agentId"), workflow["organizationId"]),
    )


def _waiting_text(request: dict) -> str:
    who = _LEVEL.get(request["approverLevel"], "an admin")
    if request["status"] == approvals.PENDING:
        return f"Your organization also requires approval from {who}. It is waiting."
    if request["status"] == approvals.APPROVED:
        return f"{who.capitalize()} has approved this. Your own approval runs it."
    verb = "rejected" if request["status"] == approvals.REJECTED else "asked for changes to"
    comment = f" Their note: {request['comment']}" if request.get("comment") else ""
    return f"An approver {verb} this action.{comment}"


def approval_notice(workflow: dict, step: dict, payload: dict) -> str | None:
    """Called when a step starts waiting for its owner: opens the central
    request if a rule asks for one, so approvers see it at once."""
    try:
        requirement = _requirement(workflow["organizationId"], step["action"]["tool"], payload)
        if requirement is None:
            return None
        return _waiting_text(_request(workflow, step, payload, requirement))
    except Exception as exc:
        # The step still can't run: the same check is made again before the call.
        logger.error("Could not open a central approval request: %s", type(exc).__name__)
        return "Your organization's approval rules couldn't be checked. They are checked again before this runs."


def decision_blocker(workflow: dict, step: dict) -> tuple[str, str] | None:
    """(code, message) when the owner can't approve yet because the central
    approval is missing."""
    action = step["action"]
    try:
        requirement = _requirement(workflow["organizationId"], action["tool"], action["input"])
        if requirement is None:
            return None
        request = _request(workflow, step, action["input"], requirement)
    except Exception as exc:
        logger.error("Could not check a central approval: %s", type(exc).__name__)
        return "policy_unavailable", "Your organization's approval rules couldn't be checked. Try again shortly."
    if request["status"] == approvals.APPROVED:
        return None
    code = "policy_approval_pending" if request["status"] == approvals.PENDING else "policy_approval_refused"
    return code, _waiting_text(request)


def take_approval(workflow: dict, step: dict, tool: str, payload: dict) -> tuple[dict, str | None]:
    """Immediately before the call: (what the tool context needs, None), or
    ({}, why it may not run). Uses the approval up."""
    try:
        requirement = _requirement(workflow["organizationId"], tool, payload)
        if requirement is None:
            return {}, None
        reference = f"wf:{workflow['_id']}:{step['id']}:{uuid.uuid4().hex}"
        approval, why = approvals.consume(
            organization_id=workflow["organizationId"], requested_by=workflow["userId"], tool=tool,
            payload=payload, requirement=requirement, execution_ref=reference,
            workflow_id=workflow["_id"], step_id=step["id"],
        )
    except Exception as exc:
        logger.error("Could not use a central approval: %s", type(exc).__name__)
        return {}, "Your organization's approval rules couldn't be checked, so it wasn't performed."
    if approval is None:
        return {}, f"It still needs your organization's approval: {why}."
    return {"governance_approval": approval["_id"], "governance_execution_ref": reference}, None


def close_requests(organization_id: str, workflow_id: str, step_id: str | None = None) -> None:
    """A cancelled workflow or a rejected step leaves nothing to approve."""
    try:
        if policy.load(organization_id) is None:
            return
        query = {"organizationId": organization_id, "workflowId": workflow_id, "open": True}
        if step_id:
            query["stepId"] = step_id
        approvals._collection().update_many(
            query, {"$set": {"status": approvals.CANCELLED, "open": False, "decidedAt": approvals.now()}}
        )
    except Exception as exc:
        logger.warning("Could not close approval requests: %s", type(exc).__name__)

