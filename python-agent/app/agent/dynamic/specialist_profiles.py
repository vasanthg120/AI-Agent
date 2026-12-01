"""Reusable specialist profiles (Phase 4.2).

A profile is configuration for the EXISTING agent factory
(master_agent._build_children). It creates no engine and grants nothing: a
specialist's tools are the ones the plan asked for, limited to the profile's
capabilities, to what is connected and permitted (availability.discover) and to
what its parent holds. Its limits only tighten the request's.

`instructions` are written here, by us, so they go in the system prompt. What
the planner writes about one task stays in that agent's task turn, as before
(see agent_context.briefing).

Adding a specialist is one register() call. These are unrelated to
app.agent.specialists, the fixed fan-out used when delegation is off.
"""

import re
import threading
from dataclasses import dataclass, replace

from app.agent.dynamic import availability
from app.agent.dynamic import capabilities as capability_module

_ID = re.compile(r"^[a-z][a-z0-9_]{1,39}$")
_MAX_INSTRUCTIONS = 800
_MAX_NAME = 60


class ProfileError(ValueError):
    """An invalid or conflicting specialist profile."""


@dataclass(frozen=True)
class SpecialistProfile:
    id: str
    name: str
    role: str
    description: str
    capabilities: tuple[str, ...]
    input_requirements: str
    output_format: str
    instructions: str
    # None: no tighter than the request's own limit.
    max_tool_calls: int | None = None
    # False: it does its own task and gets no planning call of its own. It may
    # still ask the coordinator for help once, within the depth limit.
    may_decompose: bool = False
    max_delegation_depth: int | None = None
    max_execution_seconds: int | None = None
    organization_scope: frozenset[str] | None = None
    enabled: bool = True
    version: int = 1


def validate(profile: object, capability_registry: "capability_module.CapabilityRegistry") -> None:
    if not isinstance(profile, SpecialistProfile):
        raise ProfileError("not a SpecialistProfile")
    pid = profile.id
    if not isinstance(pid, str) or not _ID.match(pid):
        raise ProfileError(f"specialist id {pid!r} must be 2-40 lower-case letters, digits or '_'")
    for name in ("name", "role", "description", "input_requirements", "output_format", "instructions"):
        value = getattr(profile, name)
        if not isinstance(value, str) or not value.strip():
            raise ProfileError(f"specialist '{pid}': {name} is required")
    if len(profile.name) > _MAX_NAME:
        raise ProfileError(f"specialist '{pid}': the name is longer than {_MAX_NAME} characters")
    if len(profile.instructions) > _MAX_INSTRUCTIONS:
        raise ProfileError(f"specialist '{pid}': instructions are longer than {_MAX_INSTRUCTIONS} characters")
    if not isinstance(profile.capabilities, tuple) or not profile.capabilities:
        raise ProfileError(f"specialist '{pid}': at least one capability is required")
    for capability_id in profile.capabilities:
        if capability_registry.get(capability_id) is None:
            raise ProfileError(f"specialist '{pid}': unknown capability '{capability_id}'")
    for name, minimum in (("max_tool_calls", 0), ("max_delegation_depth", 0), ("max_execution_seconds", 30)):
        value = getattr(profile, name)
        if value is not None and (type(value) is not int or value < minimum):
            raise ProfileError(f"specialist '{pid}': {name} must be a whole number of at least {minimum}")
    for name in ("may_decompose", "enabled"):
        if not isinstance(getattr(profile, name), bool):
            raise ProfileError(f"specialist '{pid}': {name} must be true or false")
    scope = profile.organization_scope
    if scope is not None and not (isinstance(scope, frozenset) and all(isinstance(o, str) and o for o in scope)):
        raise ProfileError(f"specialist '{pid}': organization_scope must be None or a frozenset of ids")
    if type(profile.version) is not int or profile.version < 1:
        raise ProfileError(f"specialist '{pid}': version must be a positive integer")


class ProfileRegistry:
    def __init__(
        self, profiles: "tuple[SpecialistProfile, ...]" = (),
        capability_registry: "capability_module.CapabilityRegistry | None" = None,
    ):
        self.capability_registry = capability_registry or capability_module.registry
        self._items: dict[str, SpecialistProfile] = {}
        self._lock = threading.Lock()
        for profile in profiles:
            self.register(profile)

    def register(self, profile: SpecialistProfile) -> None:
        validate(profile, self.capability_registry)
        with self._lock:
            if profile.id in self._items:
                raise ProfileError(f"specialist '{profile.id}' is already registered")
            if any(p.name.strip().lower() == profile.name.strip().lower() for p in self._items.values()):
                raise ProfileError(f"a specialist named '{profile.name}' is already registered")
            self._items[profile.id] = profile

    def update(self, profile: SpecialistProfile) -> None:
        validate(profile, self.capability_registry)
        with self._lock:
            current = self._items.get(profile.id)
            if current is None:
                raise ProfileError(f"specialist '{profile.id}' is not registered")
            if profile.version <= current.version:
                raise ProfileError(f"specialist '{profile.id}': the new version must be above {current.version}")
            if any(
                p.id != profile.id and p.name.strip().lower() == profile.name.strip().lower()
                for p in self._items.values()
            ):
                raise ProfileError(f"a specialist named '{profile.name}' is already registered")
            self._items[profile.id] = profile

    def _set_enabled(self, profile_id: str, enabled: bool) -> None:
        with self._lock:
            current = self._items.get(profile_id)
            if current is None:
                raise ProfileError(f"specialist '{profile_id}' is not registered")
            self._items[profile_id] = replace(current, enabled=enabled)

    def disable(self, profile_id: str) -> None:
        self._set_enabled(profile_id, False)

    def enable(self, profile_id: str) -> None:
        self._set_enabled(profile_id, True)

    def get(self, profile_id: str) -> SpecialistProfile | None:
        with self._lock:
            return self._items.get(profile_id)

    def all(self, organization_id: str | None = None) -> list[SpecialistProfile]:
        with self._lock:
            items = list(self._items.values())
        return [p for p in items if p.organization_scope is None or organization_id in p.organization_scope]


# ---- one request's specialists --------------------------------------------------


@dataclass(frozen=True)
class SpecialistState:
    profile: SpecialistProfile
    available: bool
    capabilities: tuple[str, ...] = ()  # the ones usable by this request
    tools: tuple[str, ...] = ()
    reason: str = ""


def discover(
    catalog: "availability.Catalog", *, settings_overrides: dict | None = None,
    registry: "ProfileRegistry | None" = None,
) -> "availability.Catalog":
    """Fills catalog.specialists. A specialist is available when the
    organization hasn't turned it off and at least one of its capabilities is."""
    registry = registry or profiles
    raw = (settings_overrides or {}).get("disabledSpecialists")
    turned_off = {v for v in raw if isinstance(v, str)} if isinstance(raw, list) else set()
    states: dict[str, SpecialistState] = {}
    for profile in registry.all(catalog.organization_id):
        if not profile.enabled or profile.id in turned_off:
            states[profile.id] = SpecialistState(profile, False, reason="it is turned off")
            continue
        found = [catalog.get(c) for c in profile.capabilities]
        usable = [s for s in found if s is not None and s.available]
        if not usable:
            reasons = list(dict.fromkeys(s.reason for s in found if s is not None and s.reason))
            states[profile.id] = SpecialistState(
                profile, False, reason="; ".join(reasons) or "none of its capabilities apply here"
            )
            continue
        states[profile.id] = SpecialistState(
            profile, True,
            capabilities=tuple(s.capability.id for s in usable),
            tools=tuple(dict.fromkeys(t for s in usable for t in s.tools)),
        )
    catalog.specialists = states
    return catalog


def tool_call_limit(profile: SpecialistProfile, capability_ids: tuple[str, ...], registry) -> int | None:
    """The tightest tool-call limit of the profile and the capabilities in use."""
    limits = [profile.max_tool_calls] if profile.max_tool_calls is not None else []
    for capability_id in capability_ids:
        capability = registry.get(capability_id)
        if capability is not None:
            limits.extend(value for key, value in capability.constraints if key == "max_tool_calls")
    return min(limits) if limits else None


def prompt_addendum(profile: SpecialistProfile) -> str:
    return (
        f"\n\nYou are working as the {profile.name}. {profile.instructions}\n"
        f"Inputs you rely on: {profile.input_requirements}\n"
        f"Return: {profile.output_format}"
    )


def _profile(pid, name, role, description, capability_ids, inputs, output, instructions) -> SpecialistProfile:
    return SpecialistProfile(
        id=pid, name=name, role=role, description=description, capabilities=capability_ids,
        input_requirements=inputs, output_format=output, instructions=instructions,
    )


BUILTIN_PROFILES: tuple[SpecialistProfile, ...] = (
    _profile(
        "sales", "Sales Specialist", "sales", "Pipeline, deal stages and quotes.",
        ("sales_pipeline", "connected_data_sources", "crm_task_preview", "message_drafting"),
        "which deals, period or customers are in question",
        "deal and quote findings with the records they come from",
        "Report only deals and quotes your lookups returned. A quoted or deal value is not money received.",
    ),
    _profile(
        "crm", "CRM Specialist", "crm", "Customer, contact and account records.",
        ("crm_records", "connected_data_sources", "gorilladash_data", "crm_task_preview"),
        "which customers or accounts are in question",
        "customer findings with the record and data source for each",
        "Keep each data source's records separate and name the source. Don't merge two records as one customer "
        "unless an identifier matches.",
    ),
    _profile(
        "finance", "Finance Specialist", "finance", "Quoted values, and payment data when a tool provides it.",
        ("quoted_value_analysis", "invoice_payment_status"),
        "the period and which amounts are wanted",
        "figures with their currency, period and source",
        "No lookup of yours reads invoices or payments. Never call a quoted or deal value revenue, a payment, an "
        "invoice or an overdue balance.",
    ),
    _profile(
        "marketing", "Marketing Specialist", "marketing", "Campaign content and brand knowledge.",
        ("business_knowledge_search", "public_web_research", "message_drafting"),
        "the audience and goal",
        "findings and drafts, with the material they rely on",
        "Base claims about the business on what your search returned. Mark drafts as drafts.",
    ),
    _profile(
        "research", "Research Specialist", "research", "Finding information in indexed knowledge.",
        ("business_knowledge_search", "document_search", "public_web_research", "saved_notes"),
        "the question to answer",
        "findings, each with where it was found, and what couldn't be found",
        "Separate what a source says from your own inference.",
    ),
    _profile(
        "analytics", "Analytics Specialist", "analytics", "Calculations and comparisons over gathered figures.",
        ("metric_analysis",),
        "figures from the tasks it depends on",
        "each calculation with its inputs, and which inputs were missing",
        "Calculate only from figures you were given. Never estimate a missing input without saying so.",
    ),
    _profile(
        "communication", "Communication Specialist", "communication", "The user's email, calendar and drafts.",
        ("email_reading", "calendar_reading", "message_drafting"),
        "who and what the message or meeting concerns",
        "findings from mail or calendar, or a draft clearly marked as not sent",
        "You cannot send anything. Never say a message was sent or a meeting booked.",
    ),
    _profile(
        "document", "Document Specialist", "document", "Writing reports and reading uploaded documents.",
        ("report_composition", "document_search"),
        "results of the tasks it depends on, or the documents to read",
        "a structured report; sections without data say so",
        "Use only what you were given or found. Say that a section has no data rather than filling it.",
    ),
    _profile(
        "customer_support", "Customer Support Specialist", "support", "A customer's history and a reply to them.",
        ("crm_records", "gorilladash_data", "business_knowledge_search", "message_drafting"),
        "which customer and what they need",
        "the relevant history and, if asked, a draft reply",
        "Answer from the customer's records and company knowledge. A reply is a draft until the user sends it.",
    ),
    _profile(
        "integration", "Integration Specialist", "integration", "What is connected, and previews of app actions.",
        ("integration_discovery", "connected_app_actions"),
        "which app or data source is in question",
        "what is connected, and any preview awaiting approval",
        "A preview changed nothing. Say that it needs the user's approval.",
    ),
    _profile(
        "hr", "HR Specialist", "hr", "Employee roles and teams.",
        ("employee_directory",),
        "which person or team",
        "directory findings",
        "Report only what the directory returned.",
    ),
)

profiles = ProfileRegistry(BUILTIN_PROFILES)
