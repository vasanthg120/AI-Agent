"""The organization's policy and permission rules, and the decisions made from
them (6.1 and 6.4).

Rules can only restrict. A resource is permitted when NO applicable rule denies
it and EVERY applicable rule that has an allow list names it. Adding a rule, a
role or a parent agent can therefore only remove access, so there is nothing to
escalate. The applicable rules are those of the organization, each of the
user's roles, the user, the selected agent and every specialist between that
agent and the one acting.

Nothing is cached: a revoked permission applies to the very next check.

A rule document is one per subject:
  {_id: "<org>:<type>:<id>", organizationId, subjectType, subjectId,
   allow: {agents: null|[...], capabilities, tools, integrations},
   deny:  {agents: [...], capabilities, tools, integrations}}
`null` (or absent) allow means no restriction; an empty list allows nothing.
"""

import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from bson import ObjectId

from app.agent.governance import catalog, config
from app.memory.mongo_client import get_db

logger = logging.getLogger(__name__)

AGENTS, CAPABILITIES, TOOLS, INTEGRATIONS = "agents", "capabilities", "tools", "integrations"
RESOURCE_TYPES = (AGENTS, CAPABILITIES, TOOLS, INTEGRATIONS)
SUBJECT_TYPES = ("organization", "role", "user", "agent")
DEFAULT_AGENT = "default"
SPECIALIST_PREFIX = "specialist:"
# Work no person asked for (scheduled reports). Only organization and agent
# rules apply to it.
SYSTEM_USERS = ("*", "", "system")

_KIND = {AGENTS: "agent", CAPABILITIES: "capability", TOOLS: "tool", INTEGRATIONS: "integration"}


class GovernanceUnavailable(RuntimeError):
    """The policy couldn't be read. Callers refuse rather than guess."""


@dataclass(frozen=True)
class Decision:
    allowed: bool
    code: str = ""
    reason: str = ""


ALLOW = Decision(True)


def deny(code: str, reason: str) -> Decision:
    return Decision(False, code, reason)


@dataclass
class Governance:
    """One organization's policy and rules, as read just now."""

    organization_id: str
    policy: dict
    rules: dict = field(default_factory=dict)  # (subjectType, subjectId) -> rule

    @property
    def autonomy(self) -> str:
        level = self.policy.get("autonomyLevel")
        if level is None:
            return "standard"
        return level if level in config.AUTONOMY_LEVELS else "disabled"


def load(organization_id: str | None) -> "Governance | None":
    """None when governance doesn't apply to this organization. Raises
    GovernanceUnavailable when it can't be told."""
    if not config.ENABLED or not organization_id:
        return None
    try:
        db = get_db()
        policy = db.agent_governance_policies.find_one({"_id": organization_id})
        if not policy or policy.get("enabled") is not True:
            return None
        rows = db.agent_permission_rules.find({"organizationId": organization_id})
        rules = {(r.get("subjectType"), r.get("subjectId")): r for r in rows}
    except Exception as exc:
        logger.error("The governance policy couldn't be read: %s", type(exc).__name__)
        raise GovernanceUnavailable("the organization's policy couldn't be read") from exc
    return Governance(organization_id, policy, rules)


@dataclass(frozen=True)
class Subject:
    user_id: str
    roles: tuple[str, ...] = ()
    system: bool = False


def load_subject(user_id: str, organization_id: str) -> "Subject | None":
    """The account as it is now. None when it may not act in this organization:
    unknown, another organization's, or deactivated."""
    if user_id in SYSTEM_USERS:
        return Subject(user_id, system=True)
    if not ObjectId.is_valid(user_id or ""):
        return None
    try:
        doc = get_db().users.find_one(
            {"_id": ObjectId(user_id)},
            {"roles": 1, "organizationId": 1, "active": 1, "aiAccessEnabled": 1},
        )
    except Exception as exc:
        raise GovernanceUnavailable("the user's account couldn't be read") from exc
    if (
        not doc or str(doc.get("organizationId") or "") != organization_id
        or doc.get("active") is False or doc.get("aiAccessEnabled") is False
    ):
        return None
    return Subject(user_id, tuple(r for r in doc.get("roles") or () if isinstance(r, str)))


def organization_of(user_id: str) -> str | None:
    """The organization on the user's own account record, for work whose context
    carries none. None for system work and for ids with no account."""
    if user_id in SYSTEM_USERS or not ObjectId.is_valid(user_id or ""):
        return None
    try:
        doc = get_db().users.find_one({"_id": ObjectId(user_id)}, {"organizationId": 1})
    except Exception as exc:
        raise GovernanceUnavailable("the user's account couldn't be read") from exc
    return str((doc or {}).get("organizationId") or "") or None


# ---- permission rules ----------------------------------------------------------


def _subject_keys(governance: Governance, subject: Subject, agent_chain: tuple[str, ...]) -> list[tuple[str, str]]:
    keys = [("organization", governance.organization_id)]
    keys += [("role", role) for role in subject.roles]
    if not subject.system:
        keys.append(("user", subject.user_id))
    keys += [("agent", agent) for agent in agent_chain]
    return keys


def _names(value: object) -> set[str]:
    return {v for v in value if isinstance(v, str)} if isinstance(value, list) else set()


def refusal(
    governance: Governance, subject: Subject, resource_type: str, resource_id: str,
    agent_chain: tuple[str, ...] = (),
) -> str | None:
    """Which kind of rule refuses this resource, else None. A parent agent's
    rules apply to everything below it."""
    for subject_type, subject_id in _subject_keys(governance, subject, agent_chain):
        rule = governance.rules.get((subject_type, subject_id))
        if rule is None:
            continue
        # An agent's own rule says what that agent may use, not whether it exists.
        if subject_type == "agent" and resource_type == AGENTS and resource_id == subject_id:
            continue
        denied = (rule.get("deny") or {}).get(resource_type)
        if resource_id in _names(denied):
            return subject_type
        allowed = (rule.get("allow") or {}).get(resource_type)
        if allowed is not None and resource_id not in _names(allowed):
            # An allow list of integrations names kinds; a "custom:<provider>"
            # id is covered by "custom_integrations" unless denied above.
            if resource_type == INTEGRATIONS and resource_id.startswith("custom:"):
                continue
            return subject_type
    return None


def check_resource(
    governance: Governance, subject: Subject, resource_type: str, resource_id: str,
    agent_chain: tuple[str, ...] = (),
) -> Decision:
    kind = refusal(governance, subject, resource_type, resource_id, agent_chain)
    if kind is None:
        return ALLOW
    return deny(
        f"{_KIND[resource_type]}_not_permitted",
        f"this {_KIND[resource_type]} is blocked by a {kind} permission rule",
    )


def check_agent_chain(governance: Governance, subject: Subject, agent_chain: tuple[str, ...]) -> Decision:
    for position, agent in enumerate(agent_chain):
        decision = check_resource(governance, subject, AGENTS, agent, agent_chain[:position])
        if not decision.allowed:
            return decision
    return ALLOW


def check_tool(
    governance: Governance, subject: Subject, tool: str, tool_input: dict, agent_chain: tuple[str, ...] = (),
) -> Decision:
    """The agents, the tool, its integration, its capabilities and the data it
    reaches. Every one must permit it."""
    decision = check_agent_chain(governance, subject, agent_chain)
    if not decision.allowed:
        return decision
    decision = check_resource(governance, subject, TOOLS, tool, agent_chain)
    if not decision.allowed:
        return decision
    for integration in catalog.integrations_of(tool, tool_input):
        decision = check_resource(governance, subject, INTEGRATIONS, integration, agent_chain)
        if not decision.allowed:
            return decision
    covering = catalog.capabilities_of(tool, governance.organization_id)
    # A tool several capabilities cover stays usable while one of them is.
    if covering and all(
        refusal(governance, subject, CAPABILITIES, c, agent_chain) is not None for c in covering
    ):
        return deny("capability_not_permitted", "every capability that uses this tool is blocked")
    return check_data_access(governance, subject, catalog.data_category_of(tool))


# ---- organization policy -------------------------------------------------------


def check_data_access(governance: Governance, subject: Subject, category: str) -> Decision:
    """A rule names who may reach one kind of data. Anyone it doesn't name may
    not. Several rules for a category must all be satisfied."""
    for rule in governance.policy.get("dataAccessRules") or []:
        if not isinstance(rule, dict) or rule.get("category") != category:
            continue
        if subject.user_id in _names(rule.get("allowedUserIds")):
            continue
        if _names(rule.get("allowedRoles")) & set(subject.roles):
            continue
        return deny("data_access_denied", f"your organization restricts access to {category} data")
    return ALLOW


def _minutes(text: object) -> int:
    hours, minutes = str(text).split(":")
    value = int(hours) * 60 + int(minutes)
    if not 0 <= value <= 24 * 60:
        raise ValueError(text)
    return value


def within_business_hours(hours: dict, now: datetime) -> bool:
    """`days` are ISO weekdays, 1 (Monday) to 7. A window that ends before it
    starts runs overnight and belongs to the day it started. A setting that
    can't be read is closed."""
    try:
        local = now.astimezone(ZoneInfo(hours.get("timezone") or "UTC"))
        start, end = _minutes(hours["start"]), _minutes(hours["end"])
        days = {int(d) for d in hours["days"]}
    except Exception:
        return False
    minute = local.hour * 60 + local.minute
    if start <= end:
        return local.isoweekday() in days and start <= minute < end
    if minute >= start:
        return local.isoweekday() in days
    return minute < end and ((local.isoweekday() - 2) % 7) + 1 in days


def check_business_hours(governance: Governance, *, write: bool, now: datetime | None = None) -> Decision:
    hours = governance.policy.get("businessHours")
    if not isinstance(hours, dict) or hours.get("enabled") is not True:
        return ALLOW
    if hours.get("scope") != "all" and not write:
        return ALLOW
    if within_business_hours(hours, now or datetime.now(timezone.utc)):
        return ALLOW
    return deny("outside_business_hours", "your organization only allows this during its business hours")


def approval_requirement(governance: Governance, tool: str, tool_input: dict) -> dict | None:
    """The strictest of the rules that match this write, else None: the highest
    approver level, the shortest expiry, and self-approval only if every
    matching rule allows it."""
    categories = catalog.approval_categories(tool, tool_input)
    matched = []
    for rule in governance.policy.get("approvalRules") or []:
        if not isinstance(rule, dict):
            continue
        if rule.get("tool") and rule["tool"] != tool:
            continue
        wanted = rule.get("category") or "any"
        if wanted != "any" and wanted not in categories:
            continue
        matched.append(rule)
    if not matched:
        return None
    levels = [
        r.get("approverLevel") if r.get("approverLevel") in config.APPROVER_LEVELS else "admin" for r in matched
    ]
    hours = [
        r["expiresInHours"] for r in matched
        if isinstance(r.get("expiresInHours"), (int, float)) and r["expiresInHours"] >= 1
    ]
    category = "financial" if "financial" in categories else categories[0]
    return {
        "approverLevel": max(levels, key=config.APPROVER_LEVELS.index),
        "expiresInHours": min([*hours, config.MAX_APPROVAL_HOURS]) if hours else config.DEFAULT_APPROVAL_HOURS,
        "allowSelfApproval": all(r.get("allowSelfApproval") is True for r in matched),
        "category": category,
    }
