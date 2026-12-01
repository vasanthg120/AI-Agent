"""The questions the rest of the service asks governance, at the moment it
matters. Every function is inert unless governance applies to the organization.

`authorize_tool` is called from app.tools.registry.execute_tool, the one
boundary every tool call crosses (chat, sub-agents, workflows, reports, MCP).
It refuses when it can't tell.
"""

import logging
from dataclasses import dataclass

from app.agent.governance import approvals, audit, catalog, config, context, policy
from app.memory.mongo_client import get_db

logger = logging.getLogger(__name__)

_UNAVAILABLE_REASON = "your organization's policy couldn't be checked, so nothing was done"


def _refused_text(tool: str, reason: str) -> str:
    # This opening is how app.agent.autonomy.actions knows nothing was written.
    return f"Tool '{tool}' is not permitted in this context: {reason}."


def _event_fields(tool_context: dict, tool: str, chain: tuple[str, ...]) -> dict:
    specialists = [a for a in chain if a.startswith(policy.SPECIALIST_PREFIX)]
    request_id = tool_context.get("request_id", "")
    instance = tool_context.get("agent_instance_id") or ""
    return {
        "actorUserId": tool_context.get("user_id", ""),
        "correlationId": request_id,
        "parentExecutionId": request_id if instance else "",
        "executionId": instance or request_id,
        "agentId": chain[0] if chain else "",
        "specialistId": specialists[-1].removeprefix(policy.SPECIALIST_PREFIX) if specialists else "",
        "tool": tool,
    }


@dataclass
class Ticket:
    """The answer for one tool call. `refusal` is what the model is told instead
    of a result. Call `finished` after the handler ran."""

    refusal: str | None = None
    organization_id: str | None = None
    write: bool = False
    fields: dict | None = None
    details: dict | None = None

    def finished(self, success: bool) -> None:
        if self.organization_id is None or self.refusal is not None:
            return
        audit.record(
            self.organization_id,
            "external_write_finished" if self.write else "data_access",
            outcome="completed" if success else "failed", details=self.details, **self.fields,
        )


_NOT_GOVERNED = Ticket()

_UNKNOWN_AGENT_REASON = "that AI agent doesn't exist or isn't active"


def governing_organization(tool_context: dict) -> str | None:
    """Whose policy applies. Background work (To-Do, EOD, reports, document
    summaries) may run its tools with no organization: the policy then comes from
    `governance_organization_id`, set by server code, or the user's own account
    record. Governance only: which data a tool reaches still follows
    `organization_id` alone. Raises GovernanceUnavailable."""
    if not config.ENABLED:
        return None
    explicit = tool_context.get("organization_id") or tool_context.get("governance_organization_id")
    return explicit or policy.organization_of(tool_context.get("user_id", ""))


def _chain(tool_context: dict, organization_id: str) -> tuple[str, ...]:
    """The bound agents of a chat turn or workflow. Anything else (MCP,
    background work) runs as the assistant it names, else the default one."""
    bound = context.chain(
        tool_context.get("request_id", ""), tool_context.get("agent_instance_id"),
        tool_context.get("parent_agent_id"),
    )
    return bound or (context.agent_key(tool_context.get("governance_agent_id"), organization_id),)


def _unknown_agent(agent_id: str | None, organization_id: str) -> bool:
    """An id that names no agent would run as the unrestricted default one."""
    if not agent_id or agent_id == policy.DEFAULT_AGENT:
        return False
    return context.agent_key(agent_id, organization_id) == policy.DEFAULT_AGENT


def _evaluate(governance, tool: str, tool_input: dict, tool_context: dict, chain: tuple[str, ...]):
    """(decision, subject, is a write) for access and business hours."""
    subject = policy.load_subject(tool_context.get("user_id", ""), governance.organization_id)
    write = catalog.is_write(tool, tool_input)
    if subject is None:
        return policy.deny("account_not_permitted", "this account can't act for the organization"), None, write
    if _unknown_agent(tool_context.get("governance_agent_id"), governance.organization_id):
        return policy.deny("unknown_agent", _UNKNOWN_AGENT_REASON), subject, write
    decision = policy.check_tool(governance, subject, tool, tool_input, chain)
    if decision.allowed:
        decision = policy.check_business_hours(governance, write=write)
    return decision, subject, write


def authorize_tool(tool: str, tool_input: dict, tool_context: dict) -> Ticket:
    try:
        organization_id = governing_organization(tool_context)
        governance = policy.load(organization_id)
        if governance is None:
            return _NOT_GOVERNED
        chain = _chain(tool_context, organization_id)
        fields = _event_fields(tool_context, tool, chain)
        details = {
            "integration": catalog.integration_of(tool),
            "dataCategory": catalog.data_category_of(tool),
            "capabilities": ",".join(catalog.capabilities_of(tool, organization_id)),
            # Names only: an input's values can be personal data.
            "inputFields": ",".join(sorted(str(k) for k in tool_input)),
        }
        decision, subject, write = _evaluate(governance, tool, tool_input, tool_context, chain)
        if not decision.allowed:
            audit.record(
                organization_id, "tool_blocked", outcome="blocked", reason=decision.reason,
                category=decision.code, details=details, **fields,
            )
            return Ticket(refusal=_refused_text(tool, decision.reason))
        if write:
            refusal = _approval_gate(governance, subject, tool, tool_input, tool_context, chain, details)
            if refusal is not None:
                audit.record(
                    organization_id, "tool_blocked", outcome="blocked", reason=refusal,
                    category="approval_required", details=details, **fields,
                )
                return Ticket(refusal=_refused_text(tool, refusal))
            # A write that can't be recorded doesn't happen.
            audit.require(organization_id, "external_write_started", outcome="started", details=details, **fields)
        return Ticket(organization_id=organization_id, write=write, fields=fields, details=details)
    except Exception as exc:
        # The type only: a driver message can carry the address.
        logger.error("Governance check failed for tool %s: %s", tool, type(exc).__name__)
        return Ticket(refusal=_refused_text(tool, _UNAVAILABLE_REASON))


def _approval_gate(governance, subject, tool, tool_input, tool_context, chain, details) -> str | None:
    """Why this write may not run yet, else None. An approval is used up here,
    unless a workflow already used it for this very execution."""
    requirement = policy.approval_requirement(governance, tool, tool_input)
    if requirement is None:
        return None
    organization_id = governance.organization_id
    level = "an admin" if requirement["approverLevel"] == "admin" else "a manager or admin"
    if subject.system:
        return f"this needs approval from {level}, and no person asked for it"
    held = tool_context.get("governance_approval")
    if held:
        if approvals.verify_consumed(
            organization_id, held, tool_context.get("governance_execution_ref", ""), tool, tool_input
        ):
            details["approvalId"] = held
            return None
        return "its approval doesn't match this execution"
    user_id = tool_context.get("user_id", "")
    request_id = tool_context.get("request_id", "")
    ref = f"tool:{request_id}:{tool_context.get('agent_instance_id') or ''}"
    approval, _ = approvals.consume(
        organization_id=organization_id, requested_by=user_id, tool=tool, payload=tool_input,
        requirement=requirement, execution_ref=ref,
    )
    if approval is not None:
        details["approvalId"] = approval["_id"]
        return None
    request = approvals.open_request(
        organization_id=organization_id, requested_by=user_id, tool=tool, payload=tool_input,
        requirement=requirement, correlation_id=request_id, agent_id=chain[0] if chain else "",
    )
    if request["status"] in (approvals.REJECTED, approvals.CHANGES_REQUESTED):
        asked = "was rejected" if request["status"] == approvals.REJECTED else "was sent back for changes"
        note = f" The approver wrote: {request['comment']}" if request.get("comment") else ""
        return f"this exact action {asked} (request {request['_id']}).{note}"
    return (
        f"it needs approval from {level} before it can run. Approval request {request['_id']} is waiting. "
        "Nothing was done. After it is approved, ask again with exactly the same details"
    )


def check_cached_read(tool: str, tool_input: dict, tool_context: dict, *, cached: bool = True) -> str | None:
    """A cached result answers without the tool running, so permission is
    checked here too: a revoked one must not be served from the cache. Also for
    the few reads that call a tool's code directly (`cached=False`). None when
    it may be read, else what to say instead."""
    ticket_fields = None
    try:
        organization_id = governing_organization(tool_context)
        governance = policy.load(organization_id)
        if governance is None:
            return None
        chain = _chain(tool_context, organization_id)
        ticket_fields = _event_fields(tool_context, tool, chain)
        decision, _, _ = _evaluate(governance, tool, tool_input, tool_context, chain)
    except Exception as exc:
        logger.error("Governance check failed for a cached result of %s: %s", tool, type(exc).__name__)
        return _refused_text(tool, _UNAVAILABLE_REASON)
    details = {"dataCategory": catalog.data_category_of(tool), "cached": "true" if cached else ""}
    if not decision.allowed:
        audit.record(
            organization_id, "tool_blocked", outcome="blocked", reason=decision.reason, category=decision.code,
            details=details, **ticket_fields,
        )
        return _refused_text(tool, decision.reason)
    audit.record(organization_id, "data_access", outcome="completed", details=details, **ticket_fields)
    return None


def check_agent(organization_id: str | None, user_id: str, agent_id: str | None) -> str | None:
    """Why this user may not run this agent now, else None. A refusal is
    recorded."""
    try:
        governance = policy.load(organization_id)
        if governance is None:
            return None
        subject = policy.load_subject(user_id, organization_id)
        if subject is None:
            decision = policy.deny("account_not_permitted", "your account can't use this")
        elif _unknown_agent(agent_id, organization_id):
            decision = policy.deny("unknown_agent", _UNKNOWN_AGENT_REASON)
        else:
            decision = policy.check_agent_chain(
                governance, subject, (context.agent_key(agent_id, organization_id),)
            )
            if decision.allowed and (governance.policy.get("businessHours") or {}).get("scope") == "all":
                decision = policy.check_business_hours(governance, write=False)
    except policy.GovernanceUnavailable:
        return _UNAVAILABLE_REASON
    if decision.allowed:
        return None
    audit.record(
        organization_id, "agent_blocked", actorUserId=user_id,
        agentId=context.agent_key(agent_id, organization_id),
        outcome="blocked", reason=decision.reason, category=decision.code,
    )
    return decision.reason


_UNMETERED_REASON = (
    "your organization has a hard AI spending limit, and this background job can't be counted against it"
)


def unattended_refusal(
    organization_id: str | None, user_id: str, agent_id: str | None, *, metered: bool
) -> str | None:
    """Why a scheduled or background job may not start for this organization,
    else None. `metered` means the backend holds credits for it, so budgets were
    already applied there. An unmetered job can't keep a hard limit."""
    if not config.ENABLED or not organization_id:
        return None
    reason = check_agent(organization_id, user_id, agent_id)
    if reason is not None or metered:
        return reason
    try:
        if policy.load(organization_id) is None:
            return None
        limited = get_db().governance_budgets.find_one(
            {"organizationId": organization_id, "enabled": True, "hardLimit": True, "scope": {"$ne": "workflow"}},
            {"_id": 1},
        )
    except Exception as exc:
        logger.error("Could not tell whether a budget applies: %s", type(exc).__name__)
        return _UNAVAILABLE_REASON
    if not limited:
        return None
    audit.record(
        organization_id, "agent_blocked", actorUserId=user_id,
        agentId=context.agent_key(agent_id, organization_id),
        outcome="blocked", reason=_UNMETERED_REASON, category="unmetered_background_job",
    )
    return _UNMETERED_REASON


def active(organization_id: str | None) -> bool:
    """For recording. False when it can't be told."""
    try:
        return policy.load(organization_id) is not None
    except policy.GovernanceUnavailable:
        return False


def record(organization_id: str | None, event_type: str, **fields) -> None:
    """An event for a governed organization. Never raises."""
    try:
        if active(organization_id):
            audit.record(organization_id, event_type, **fields)
    except Exception as exc:
        logger.error("Could not record a governance event: %s", type(exc).__name__)


# ---- autonomy and limits --------------------------------------------------------


def _autonomy(organization_id: str | None) -> str:
    """"disabled" when it can't be told."""
    try:
        governance = policy.load(organization_id)
    except policy.GovernanceUnavailable:
        return "disabled"
    return "standard" if governance is None else governance.autonomy


def delegation_allowed(organization_id: str | None) -> bool:
    return _autonomy(organization_id) != "disabled"


def workflows_allowed(organization_id: str | None) -> bool:
    return _autonomy(organization_id) in ("supervised", "standard")


def plan_review_forced(organization_id: str | None) -> bool:
    return _autonomy(organization_id) == "supervised"


def _whole(value: object, minimum: int) -> int | None:
    return value if type(value) is int and value >= minimum else None


def tighten_limits(organization_id: str | None, resolved):
    """The policy's delegation depth and run time. Only ever lowers them. If the
    policy can't be read, delegation is already refused (delegation_allowed)."""
    try:
        governance = policy.load(organization_id)
    except policy.GovernanceUnavailable:
        return resolved
    if governance is None:
        return resolved
    depth = _whole(governance.policy.get("maxDelegationDepth"), 0)
    seconds = _whole(governance.policy.get("maxExecutionSeconds"), 1)
    if depth is not None:
        resolved = resolved._replace(max_depth=min(resolved.max_depth, depth))
    if seconds is not None:
        resolved = resolved._replace(max_execution_seconds=min(resolved.max_execution_seconds, seconds))
    return resolved


def restrict_overrides(overrides: dict, organization_id: str | None, user_id: str, agent_id: str | None) -> dict:
    """Adds the capabilities and specialists this user and agent may not use to
    the ones the organization turned off, so a planner is never offered them.
    Execution is still checked call by call."""
    try:
        governance = policy.load(organization_id)
        if governance is None:
            return overrides
        subject = policy.load_subject(user_id, organization_id)
        from app.agent.dynamic import capabilities, specialist_profiles

        chain = (context.agent_key(agent_id, organization_id),)
        all_capabilities = [c.id for c in capabilities.registry.all(organization_id)]
        all_specialists = [p.id for p in specialist_profiles.profiles.all(organization_id)]
        blocked_capabilities = [
            c for c in all_capabilities
            if subject is None or policy.refusal(governance, subject, policy.CAPABILITIES, c, chain)
        ]
        blocked_specialists = [
            s for s in all_specialists
            if subject is None
            or policy.refusal(governance, subject, policy.AGENTS, policy.SPECIALIST_PREFIX + s, chain)
        ]
    except Exception as exc:
        logger.error("Could not apply governance to capability discovery: %s", type(exc).__name__)
        return overrides

    def merged(key: str, extra: list[str]) -> list[str]:
        current = overrides.get(key)
        return [*(current if isinstance(current, list) else []), *extra]

    return {
        **overrides,
        "disabledCapabilities": merged("disabledCapabilities", blocked_capabilities),
        "disabledSpecialists": merged("disabledSpecialists", blocked_specialists),
    }


# ---- billing --------------------------------------------------------------------


def billing_context(
    agent_id: str | None = None, workflow_id: str = "", organization_id: str | None = None
) -> dict:
    """The extra fields a credit reservation carries so agent and workflow
    budgets can apply. Empty with the platform switch off, so the request is
    exactly what it was."""
    if not config.ENABLED:
        return {}
    fields = {"agent_id": context.agent_key(agent_id, organization_id)}
    if workflow_id:
        fields["workflow_id"] = workflow_id
    return fields


def requires_metering(organization_id: str | None) -> bool:
    """True when this organization has a hard budget, so work may not run
    unmetered. True as well when that can't be told."""
    if not config.ENABLED or not organization_id:
        return False
    try:
        if policy.load(organization_id) is None:
            return False
        if get_db().governance_budgets.find_one(
            {"organizationId": organization_id, "enabled": True, "hardLimit": True}, {"_id": 1}
        ):
            return True
        governance_policy = get_db().agent_governance_policies.find_one({"_id": organization_id}) or {}
        return bool(governance_policy.get("maxWorkflowCredits"))
    except Exception as exc:
        logger.error("Could not tell whether a budget applies: %s", type(exc).__name__)
        return True
