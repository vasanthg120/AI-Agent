"""What can be offered for ONE request (Phase 4.1): the registry, narrowed by
what this organization has connected, what this user is permitted, what the
organization turned off, and the tools the request already holds.

Checks only read MongoDB. They never call a provider, refresh a token or
decrypt anything that isn't needed to see whether a connection exists. A check
that fails is "unverified", never "connected".

Discovery only ever removes. `Catalog.tool_scope` is always a subset of the
tools passed in.
"""

import logging
from dataclasses import dataclass, field
from typing import NamedTuple

from bson import ObjectId

from app.agent.dynamic import capabilities as capability_module
from app.config import settings
from app.memory.mongo_client import get_db

logger = logging.getLogger(__name__)

OK, UNAVAILABLE, UNVERIFIED = "ok", "unavailable", "unverified"

# Why a capability can't be used. Codes are safe to store and test against.
DISABLED = "disabled"
UNSUPPORTED = "unsupported"
NOT_PERMITTED = "not_permitted"
OUT_OF_SCOPE = "tools_not_allowed"
NOT_CONNECTED = "not_connected"

_REASON_TEXT = {
    DISABLED: "it is turned off",
    NOT_PERMITTED: "your access doesn't include it",
    OUT_OF_SCOPE: "the selected agent isn't allowed its tools",
}


# ---- the user's own access -----------------------------------------------------


class UserAccess(NamedTuple):
    """Mirrors accessModeOf (backend/src/common/permissions/account-type.ts):
    owners and admins have everything; an AI-role account with its own
    permission list is held to it; older accounts have no list to apply.
    "unknown" (no readable user record) holds no permission."""

    mode: str  # "full" | "permissions" | "older" | "unknown"
    permissions: frozenset = frozenset()

    def holds(self, required: tuple[str, ...]) -> bool:
        if self.mode in ("full", "older"):
            return True
        return all(p in self.permissions for p in required)


UNKNOWN_ACCESS = UserAccess("unknown")


def load_user_access(user_id: str, organization_id: str | None) -> UserAccess:
    if not organization_id or not ObjectId.is_valid(user_id or ""):
        return UNKNOWN_ACCESS
    try:
        doc = get_db().users.find_one(
            {"_id": ObjectId(user_id)}, {"roles": 1, "permissions": 1, "organizationId": 1}
        )
    except Exception as exc:
        logger.warning("Could not read the user's access (%s); permissioned capabilities are withheld", type(exc).__name__)
        return UNKNOWN_ACCESS
    # A record from another organization says nothing about access in this one.
    if not doc or str(doc.get("organizationId") or "") != organization_id:
        return UNKNOWN_ACCESS
    roles = doc.get("roles") or []
    if "owner" in roles or "admin" in roles:
        return UserAccess("full")
    permissions = doc.get("permissions")
    if "agent_user" in roles and isinstance(permissions, list):
        return UserAccess("permissions", frozenset(p for p in permissions if isinstance(p, str)))
    return UserAccess("older")


# ---- connections ---------------------------------------------------------------


def _always(organization_id, user_id):
    return OK, ""


def _needs_organization(organization_id, user_id):
    return (OK, "") if organization_id else (UNAVAILABLE, "no organization context")


def _crm_data_sources(organization_id, user_id):
    if get_db().crm_data_sources.find_one({"organizationId": organization_id}, {"_id": 1}):
        return OK, ""
    return UNAVAILABLE, "no CRM data source exists for this organization"


def _crm_task_sources(organization_id, user_id):
    found = get_db().integration_credentials.find_one(
        {
            "organizationId": organization_id, "provider": {"$in": ["zoho", "salesforce"]},
            "authType": "oauth2", "status": {"$ne": "needs_reauth"},
        },
        {"_id": 1},
    )
    return (OK, "") if found else (UNAVAILABLE, "no CRM that supports task creation is connected")


def _gorilladash(organization_id, user_id):
    from app.integrations import gorilladash

    if gorilladash.credentials_for(organization_id):
        return OK, ""
    return UNAVAILABLE, "Gorilla Dash isn't connected"


def _zapier(organization_id, user_id):
    from app.integrations import zapier_mcp

    return (OK, "") if zapier_mcp.connection_token(organization_id) else (UNAVAILABLE, "Zapier isn't connected")


def _outlook(organization_id, user_id):
    from app.memory import outlook_store

    # With no app client id the Outlook tools return sample data, not the user's.
    if not outlook_store.app_configured():
        return UNAVAILABLE, "Outlook isn't set up on this server"
    if outlook_store.get_connection(user_id):
        return OK, ""
    return UNAVAILABLE, "you haven't connected Outlook"


def _gmail(organization_id, user_id):
    from app.memory import gmail_store

    if not settings.google_client_id:
        return UNAVAILABLE, "Gmail isn't set up on this server"
    if gmail_store.get_connection(user_id):
        return OK, ""
    return UNAVAILABLE, "you haven't connected Gmail"


def _zoho_mail(organization_id, user_id):
    from app.memory import zoho_mail_store

    if not zoho_mail_store.app_configured():
        return UNAVAILABLE, "Zoho Mail isn't set up on this server"
    if zoho_mail_store.get_connection(user_id, organization_id=organization_id):
        return OK, ""
    return UNAVAILABLE, "you haven't connected Zoho Mail"


def _web_search(organization_id, user_id):
    # app.tools.search_tool answers "not configured" or "not yet implemented".
    return UNAVAILABLE, "web search isn't implemented yet"


def _employee_directory(organization_id, user_id):
    # app.tools.employee_tool returns hard-coded sample people.
    return UNAVAILABLE, "no employee directory is connected (the lookup only holds sample data)"


# One entry per tool a capability names; a test fails if one is missing.
PROBES = {
    "crm_contact": _needs_organization,
    "crm_account": _needs_organization,
    "crm_note": _needs_organization,
    "crm_tag": _needs_organization,
    "crm_deal": _needs_organization,
    "crm_quote": _needs_organization,
    "crm_product": _needs_organization,
    "crm_source_records": _crm_data_sources,
    "crm_pipeline_summary": _crm_data_sources,
    "crm_create_task": _crm_task_sources,
    "gorilladash_lookup": _gorilladash,
    "gorilladash_action": _gorilladash,
    "zapier": _zapier,
    "outlook_lookup": _outlook,
    "calendar_tool": _outlook,
    "gmail_lookup": _gmail,
    "zoho_mail_lookup": _zoho_mail,
    "web_search": _web_search,
    "employee_lookup": _employee_directory,
    "integration_capabilities": _needs_organization,
    "search_business_context": _always,
    "search_documents": _always,
    "query_database": _always,
}


def check_tool(tool: str, organization_id: str | None, user_id: str) -> tuple[str, str]:
    probe = PROBES.get(tool)
    if probe is None:
        return UNVERIFIED, "its connection can't be checked"
    try:
        return probe(organization_id, user_id)
    except Exception as exc:
        # The type only: a driver or decryption message can carry details.
        logger.warning("Connection check failed for tool %s: %s", tool, type(exc).__name__)
        return UNVERIFIED, "its connection could not be checked"


# ---- discovery -----------------------------------------------------------------


@dataclass(frozen=True)
class CapabilityState:
    capability: capability_module.Capability
    available: bool
    tools: tuple[str, ...] = ()  # usable by this request
    code: str = ""
    reason: str = ""
    unverified: bool = False  # a tool whose connection couldn't be checked


@dataclass
class Catalog:
    """One request's view. Built once, then read by every agent in its tree."""

    states: dict[str, CapabilityState]
    tool_scope: tuple[str, ...]  # what delegation may use, after removals
    removed_tools: tuple[str, ...] = ()
    access: UserAccess = UNKNOWN_ACCESS
    organization_id: str | None = None
    # Filled by app.agent.dynamic.specialist_profiles.discover
    specialists: dict = field(default_factory=dict)

    def available(self) -> list[CapabilityState]:
        return [s for s in self.states.values() if s.available]

    def unavailable(self) -> list[CapabilityState]:
        return [s for s in self.states.values() if not s.available]

    def get(self, capability_id: str) -> CapabilityState | None:
        return self.states.get(capability_id)


def _strings(value: object) -> frozenset:
    return frozenset(v for v in value if isinstance(v, str)) if isinstance(value, list) else frozenset()


def discover(
    organization_id: str | None,
    user_id: str,
    tool_scope: list[str],
    *,
    settings_overrides: dict | None = None,
    registry: "capability_module.CapabilityRegistry | None" = None,
    access: UserAccess | None = None,
) -> Catalog:
    """`tool_scope` is what the request may already use (the selected agent's
    tools after the tool policy). `settings_overrides` is the organization's
    dynamicAgentsSettings."""
    registry = registry or capability_module.registry
    access = access if access is not None else load_user_access(user_id, organization_id)
    turned_off = _strings((settings_overrides or {}).get("disabledCapabilities"))
    scope = list(dict.fromkeys(tool_scope))
    definitions = registry.all(organization_id)

    checked: dict[str, tuple[str, str]] = {}

    def check(tool: str) -> tuple[str, str]:
        if tool not in checked:
            checked[tool] = check_tool(tool, organization_id, user_id)
        return checked[tool]

    # A tool is withheld when it is definitely not connected, or when every
    # capability that covers it is turned off or not permitted for this user.
    governed: dict[str, bool] = {}
    for capability in definitions:
        allowed = (
            capability.status == capability_module.AVAILABLE
            and capability.id not in turned_off
            and access.holds(capability.required_permissions)
        )
        for tool in capability.tools:
            governed[tool] = governed.get(tool, False) or allowed
    removed = [
        tool for tool in scope
        if governed.get(tool) is False or (tool in governed and check(tool)[0] == UNAVAILABLE)
    ]
    usable_scope = tuple(t for t in scope if t not in removed)

    states: dict[str, CapabilityState] = {}
    for capability in definitions:
        state = _state(capability, access, turned_off, scope, usable_scope, check)
        states[capability.id] = state
    return Catalog(
        states=states, tool_scope=usable_scope, removed_tools=tuple(removed), access=access,
        organization_id=organization_id,
    )


def _state(capability, access, turned_off, scope, usable_scope, check) -> CapabilityState:
    def no(code: str, reason: str = "") -> CapabilityState:
        return CapabilityState(capability, False, code=code, reason=reason or _REASON_TEXT.get(code, code))

    if capability.status == capability_module.UNSUPPORTED:
        return no(UNSUPPORTED, capability.unsupported_reason)
    if capability.status == capability_module.DISABLED or capability.id in turned_off:
        return no(DISABLED)
    if not access.holds(capability.required_permissions):
        return no(NOT_PERMITTED)
    if not capability.tools:
        return CapabilityState(capability, True)
    in_scope = [t for t in capability.tools if t in scope]
    if not in_scope:
        return no(OUT_OF_SCOPE)
    usable = tuple(t for t in in_scope if t in usable_scope)
    if not usable:
        reasons = list(dict.fromkeys(check(t)[1] for t in in_scope if check(t)[1]))
        return no(NOT_CONNECTED, "; ".join(reasons) or "not connected")
    return CapabilityState(
        capability, True, tools=usable, unverified=any(check(t)[0] == UNVERIFIED for t in usable)
    )
