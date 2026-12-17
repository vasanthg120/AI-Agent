"""The capability registry (Phase 4.1): what delegated agents can actually do.

A capability is a statement about REAL tools. Registration refuses a tool that
isn't in app.tools.registry, or that app.agent.dynamic.tool_policy would never
let a sub-agent hold, so a capability can describe access but never add to it.

status:
  available    may be offered, subject to availability.discover (connections,
               the user's permissions, the organization's settings)
  disabled     turned off in the registry
  unsupported  something users ask for that no tool here can do. Registered so
               the limitation can be named instead of guessed around.

The built-in definitions below name no organization, user or agent. A new
capability is one register() call; nothing else has to change.
"""

import re
import threading
from dataclasses import dataclass, replace

from app.agent.dynamic import tool_policy

AVAILABLE, DISABLED, UNSUPPORTED = "available", "disabled", "unsupported"
STATUSES = (AVAILABLE, DISABLED, UNSUPPORTED)

_ID = re.compile(r"^[a-z][a-z0-9_]{2,59}$")
# "module:action", as users hold them (backend/src/common/permissions/app-modules.ts)
_PERMISSION = re.compile(r"^[a-z_]{2,40}:(view|create|edit|delete|export|manage)$")
_CONSTRAINT_KEYS = ("max_tool_calls",)


class CapabilityError(ValueError):
    """An invalid or conflicting capability definition."""


@dataclass(frozen=True)
class Capability:
    id: str
    name: str
    description: str
    agent_role: str
    task_types: tuple[str, ...]
    tools: tuple[str, ...] = ()
    required_inputs: tuple[str, ...] = ()
    expected_outputs: tuple[str, ...] = ()
    # Every one of these is needed by a user whose access is a permission list.
    required_permissions: tuple[str, ...] = ()
    # None: every organization. Otherwise only the listed organization ids.
    organization_scope: frozenset[str] | None = None
    constraints: tuple[tuple[str, int], ...] = ()
    status: str = AVAILABLE
    unsupported_reason: str = ""
    version: int = 1

    def in_scope(self, organization_id: str | None) -> bool:
        return self.organization_scope is None or organization_id in self.organization_scope


def _tool_names() -> set[str]:
    from app.tools.registry import TOOL_DEFINITIONS  # lazy: the registry imports the tool policy

    return {d["name"] for d in TOOL_DEFINITIONS}


def _text_tuple(value: object, field_name: str, capability_id: str) -> None:
    if not isinstance(value, tuple) or not all(isinstance(v, str) and v.strip() for v in value):
        raise CapabilityError(f"capability '{capability_id}': {field_name} must be a tuple of non-empty strings")


def validate(capability: object) -> None:
    if not isinstance(capability, Capability):
        raise CapabilityError("not a Capability")
    cid = capability.id
    if not isinstance(cid, str) or not _ID.match(cid):
        raise CapabilityError(f"capability id {cid!r} must be 3-60 lower-case letters, digits or '_'")
    for name in ("name", "description", "agent_role"):
        value = getattr(capability, name)
        if not isinstance(value, str) or not value.strip():
            raise CapabilityError(f"capability '{cid}': {name} is required")
    for name in ("task_types", "tools", "required_inputs", "expected_outputs", "required_permissions"):
        _text_tuple(getattr(capability, name), name, cid)
    if not capability.task_types:
        raise CapabilityError(f"capability '{cid}': at least one task type is required")
    if len(set(capability.tools)) != len(capability.tools):
        raise CapabilityError(f"capability '{cid}': a tool is listed twice")
    registered = _tool_names()
    for tool in capability.tools:
        if tool not in registered:
            raise CapabilityError(f"capability '{cid}': unknown tool '{tool}'")
        if not tool_policy.is_grantable(tool):
            raise CapabilityError(f"capability '{cid}': the tool policy never lets a sub-agent hold '{tool}'")
    for permission in capability.required_permissions:
        if not _PERMISSION.match(permission):
            raise CapabilityError(f"capability '{cid}': '{permission}' is not a 'module:action' permission")
    scope = capability.organization_scope
    if scope is not None and not (isinstance(scope, frozenset) and all(isinstance(o, str) and o for o in scope)):
        raise CapabilityError(f"capability '{cid}': organization_scope must be None or a frozenset of ids")
    for entry in capability.constraints:
        if not (
            isinstance(entry, tuple) and len(entry) == 2 and entry[0] in _CONSTRAINT_KEYS
            and type(entry[1]) is int and entry[1] >= 0
        ):
            raise CapabilityError(f"capability '{cid}': unknown or invalid constraint {entry!r}")
    if capability.status not in STATUSES:
        raise CapabilityError(f"capability '{cid}': status must be one of {', '.join(STATUSES)}")
    if capability.status == UNSUPPORTED:
        if capability.tools:
            raise CapabilityError(f"capability '{cid}': an unsupported capability has no tools")
        if not capability.unsupported_reason.strip():
            raise CapabilityError(f"capability '{cid}': an unsupported capability needs a reason")
    if type(capability.version) is not int or capability.version < 1:
        raise CapabilityError(f"capability '{cid}': version must be a positive integer")


class CapabilityRegistry:
    """Thread-safe. Definitions are immutable; a change replaces one."""

    def __init__(self, capabilities: "tuple[Capability, ...]" = ()):
        self._items: dict[str, Capability] = {}
        self._lock = threading.Lock()
        for capability in capabilities:
            self.register(capability)

    def register(self, capability: Capability) -> None:
        validate(capability)
        with self._lock:
            if capability.id in self._items:
                raise CapabilityError(f"capability '{capability.id}' is already registered")
            if any(c.name.strip().lower() == capability.name.strip().lower() for c in self._items.values()):
                raise CapabilityError(f"a capability named '{capability.name}' is already registered")
            self._items[capability.id] = capability

    def update(self, capability: Capability) -> None:
        """Replaces a registered definition; the version must go up."""
        validate(capability)
        with self._lock:
            current = self._items.get(capability.id)
            if current is None:
                raise CapabilityError(f"capability '{capability.id}' is not registered")
            if capability.version <= current.version:
                raise CapabilityError(f"capability '{capability.id}': the new version must be above {current.version}")
            if any(
                c.id != capability.id and c.name.strip().lower() == capability.name.strip().lower()
                for c in self._items.values()
            ):
                raise CapabilityError(f"a capability named '{capability.name}' is already registered")
            self._items[capability.id] = capability

    def _set_status(self, capability_id: str, status: str) -> None:
        with self._lock:
            current = self._items.get(capability_id)
            if current is None:
                raise CapabilityError(f"capability '{capability_id}' is not registered")
            if current.status == UNSUPPORTED:
                raise CapabilityError(f"capability '{capability_id}' has no tool to enable or disable")
            self._items[capability_id] = replace(current, status=status)

    def disable(self, capability_id: str) -> None:
        self._set_status(capability_id, DISABLED)

    def enable(self, capability_id: str) -> None:
        self._set_status(capability_id, AVAILABLE)

    def get(self, capability_id: str) -> Capability | None:
        with self._lock:
            return self._items.get(capability_id)

    def all(self, organization_id: str | None = None) -> list[Capability]:
        """Every definition in this organization's scope, whatever its status,
        in registration order."""
        with self._lock:
            items = list(self._items.values())
        return [c for c in items if c.in_scope(organization_id)]


def _capability(cid, name, role, description, task_types, **fields) -> Capability:
    return Capability(id=cid, name=name, agent_role=role, description=description, task_types=task_types, **fields)


_CUSTOMERS = ("customers:view",)

BUILTIN_CAPABILITIES: tuple[Capability, ...] = (
    _capability(
        "crm_records", "CRM records", "crm",
        "Contacts, accounts, notes and tags held in the CRM.",
        ("lookup", "research"), tools=("crm_contact", "crm_account", "crm_note", "crm_tag"),
        required_permissions=_CUSTOMERS, expected_outputs=("customer records",),
    ),
    _capability(
        "sales_pipeline", "Sales pipeline", "sales",
        "Deals, quotes and products: stages, quoted values and status.",
        ("lookup", "analysis"), tools=("crm_deal", "crm_quote", "crm_product"),
        required_permissions=_CUSTOMERS, expected_outputs=("deal and quote findings",),
    ),
    _capability(
        "connected_data_sources", "Connected CRM data sources", "crm",
        "Synced records of one connected data source at a time (deals, contacts, accounts, quotes).",
        ("lookup", "analysis"), tools=("crm_source_records", "crm_pipeline_summary"), required_permissions=_CUSTOMERS,
    ),
    _capability(
        "gorilladash_data", "Gorilla Dash data", "crm",
        "Enquiries, people, locations, reviews and content held in Gorilla Dash.",
        ("lookup", "research"), tools=("gorilladash_lookup",), required_permissions=_CUSTOMERS,
    ),
    _capability(
        "crm_task_preview", "CRM follow-up preview", "crm",
        "Prepare a follow-up task or CRM change as a preview. Nothing is created: the user must approve it.",
        ("draft",), tools=("crm_create_task", "gorilladash_action"),
        required_permissions=("customers:view", "customers:create"),
    ),
    _capability(
        "quoted_value_analysis", "Quoted and deal value analysis", "finance",
        "Totals and comparisons of quoted amounts and deal values. These are not invoices or payments received.",
        ("analysis",), tools=("crm_quote", "crm_deal", "crm_source_records", "crm_pipeline_summary"), required_permissions=_CUSTOMERS,
    ),
    _capability(
        "invoice_payment_status", "Invoices and payments", "finance",
        "Invoice status, overdue balances and payments received.",
        ("lookup", "analysis"), status=UNSUPPORTED,
        unsupported_reason="no tool available to agents reads invoices or payments",
    ),
    _capability(
        "email_reading", "Email reading", "communication",
        "Read the signed-in user's own recent email and contacts.",
        ("lookup", "research"), tools=("outlook_lookup", "gmail_lookup", "zoho_mail_lookup"), required_permissions=("email:view",),
    ),
    _capability(
        "calendar_reading", "Calendar reading", "communication",
        "List the signed-in user's upcoming meetings.",
        ("lookup",), tools=("calendar_tool",),
    ),
    _capability(
        "connected_app_actions", "Connected app actions (preview)", "integration",
        "Apps connected through Zapier. Sub-agents only receive previews: nothing is read or changed.",
        ("draft",), tools=("zapier",), required_permissions=("integrations:view",),
    ),
    _capability(
        "integration_discovery", "Connected integrations overview", "integration",
        "Which data sources and apps are connected, and what each one offers.",
        ("lookup",), tools=("integration_capabilities",), required_permissions=("integrations:view",),
    ),
    _capability(
        "business_knowledge_search", "Business knowledge search", "research",
        "Search indexed business records, shared documents and company knowledge.",
        ("research", "lookup"), tools=("search_business_context",),
    ),
    _capability(
        "document_search", "Uploaded document search", "document",
        "Search the user's own uploaded documents.",
        ("research", "lookup"), tools=("search_documents",),
    ),
    _capability(
        "public_web_research", "Public web research", "research",
        "Search the public web.",
        ("research",), tools=("web_search",),
    ),
    _capability(
        "saved_notes", "Saved notes and preferences", "research",
        "The signed-in user's saved notes and preferences.",
        ("lookup",), tools=("query_database",),
    ),
    _capability(
        "employee_directory", "Employee directory", "hr",
        "Employee roles, teams and managers.",
        ("lookup",), tools=("employee_lookup",),
    ),
    _capability(
        "metric_analysis", "Metric analysis", "analytics",
        "Calculate and compare figures that other tasks gathered. It reads no data of its own.",
        ("analysis",), required_inputs=("results of the tasks it depends on",),
        expected_outputs=("calculations with their inputs",),
    ),
    _capability(
        "report_composition", "Report composition", "document",
        "Write a report, summary or table from other tasks' results. It produces text, not a file.",
        ("writing",), required_inputs=("results of the tasks it depends on",),
        expected_outputs=("a structured report",),
    ),
    _capability(
        "message_drafting", "Message drafting", "communication",
        "Draft an email or message for the user to review. Nothing is sent.",
        ("writing", "draft"), expected_outputs=("a draft",),
    ),
)

registry = CapabilityRegistry(BUILTIN_CAPABILITIES)
