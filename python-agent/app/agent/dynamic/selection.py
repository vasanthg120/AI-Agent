"""Intelligent selection (Phase 4.3).

The planner model proposes: what the request needs, which specialist does each
task and how sure it is. This module decides, in code, what is actually used.
The planner is a model reading conversation text, so nothing it names is
trusted: a choice can only narrow what an agent holds.

  named, available, confident      that specialist
  named, confidence below LOW      an ordinary sub-agent (no profile)
  named, not a registered id       an ordinary sub-agent
  named, not available             the task is not run; the reason is reported
  none named                       matched on the capability ids the task needs,
                                   when a specialist covers one and holds every
                                   tool asked for; else an ordinary sub-agent

Capabilities the request needs but can't have are worked out from the registry,
so the limitation is reported whatever the planner or the synthesis model says.
"""

from dataclasses import dataclass

from app.agent.dynamic import availability, specialist_profiles
from app.observability.guardrails import redact_secrets

# Below this the planner isn't sure enough for a profile's narrowing to help.
MIN_CONFIDENCE = 0.5
HIGH_CONFIDENCE = 0.8
COMPLEXITIES = ("simple", "moderate", "complex")

PLANNER, MATCHED, GENERIC = "planner", "matched", "generic"
LOW_CONFIDENCE = "low_confidence"
UNKNOWN_SPECIALIST = "unknown_specialist"
UNAVAILABLE = "specialist_unavailable"
NO_MATCH = "no_match"

_MAX_REASON = 300


@dataclass(frozen=True)
class Decision:
    how: str  # PLANNER | MATCHED | GENERIC
    specialist: "specialist_profiles.SpecialistState | None" = None
    requested: str = ""
    confidence: float | None = None
    code: str = ""  # why not the requested specialist
    explanation: str = ""  # the planner's own reason; model text, never stored in the trace
    blocked: str = ""  # set: the task must not run

    @property
    def confidence_label(self) -> str:
        if self.confidence is None:
            return ""
        return "high" if self.confidence >= HIGH_CONFIDENCE else "medium" if self.confidence >= MIN_CONFIDENCE else "low"

    def record(self) -> dict:
        """Ids and codes only, safe for the execution trace."""
        return {
            "how": self.how,
            "specialist": self.specialist.profile.id if self.specialist else None,
            "requested": self.requested[:40] or None,
            "confidence": self.confidence,
            "code": self.code or None,
        }


def choose(spec, catalog: "availability.Catalog") -> Decision:
    """`spec` is a task_plan.TaskSpec."""
    requested = spec.specialist
    base = dict(requested=requested, confidence=spec.selection_confidence,
                explanation=redact_secrets(spec.selection_reason)[:_MAX_REASON])
    if requested:
        state = catalog.specialists.get(requested)
        if state is None:
            return Decision(GENERIC, code=UNKNOWN_SPECIALIST, **base)
        if not state.available:
            return Decision(
                GENERIC, code=UNAVAILABLE, blocked=f"{state.profile.name} is unavailable: {state.reason}", **base
            )
        if spec.selection_confidence is not None and spec.selection_confidence < MIN_CONFIDENCE:
            return Decision(GENERIC, code=LOW_CONFIDENCE, **base)
        return Decision(PLANNER, state, **base)
    match = _match(spec, catalog)
    if match is not None:
        return Decision(MATCHED, match, **base)
    return Decision(GENERIC, code=NO_MATCH, **base)


def _match(spec, catalog) -> "specialist_profiles.SpecialistState | None":
    wanted = {c for c in spec.required_capabilities if catalog.get(c) is not None}
    if not wanted:
        return None
    candidates = [
        (len(wanted & set(state.capabilities)), len(state.capabilities), position, state)
        for position, state in enumerate(catalog.specialists.values())
        # Matching must never take away a tool the plan asked for.
        if state.available and wanted & set(state.capabilities) and set(spec.requested_tools) <= set(state.tools)
    ]
    if not candidates:
        return None
    # Most of what is needed, then the narrowest, then registration order.
    return min(candidates, key=lambda c: (-c[0], c[1], c[2]))[3]


def runs_directly(plan: dict, entries: list) -> bool:
    """A request the planner itself calls simple isn't worth one sub-agent."""
    analysis = plan.get("task_analysis")
    return (
        isinstance(analysis, dict) and analysis.get("complexity") == "simple"
        and len(entries) == 1 and isinstance(entries[0], dict) and not entries[0].get("depends_on")
    )


def analyse(plan: dict, catalog: "availability.Catalog") -> dict:
    """{"complexity", "required": [ids], "unmet": [{id, name, code, reason}]}.
    Only registered ids count; the names and reasons come from the registry."""
    analysis = plan.get("task_analysis") if isinstance(plan.get("task_analysis"), dict) else {}
    named: list = []
    for source in [analysis, *(plan.get("sub_agents") if isinstance(plan.get("sub_agents"), list) else [])]:
        value = source.get("required_capabilities") if isinstance(source, dict) else None
        if isinstance(value, list):
            named.extend(value)
    required = list(dict.fromkeys(v for v in named if isinstance(v, str) and catalog.get(v) is not None))
    complexity = analysis.get("complexity")
    return {
        "complexity": complexity if complexity in COMPLEXITIES else None,
        "required": required,
        "unmet": unmet(required, catalog),
    }


def unmet(required: list[str], catalog: "availability.Catalog") -> list[dict]:
    out = []
    for capability_id in required:
        state = catalog.get(capability_id)
        if state is not None and not state.available:
            out.append({
                "id": capability_id, "name": state.capability.name, "code": state.code, "reason": state.reason,
            })
    return out


def planner_note(catalog: "availability.Catalog", allowed_tools: list[str]) -> str:
    """The capability discovery the planner sees before it assigns anything.
    Tool names are only listed where the agent being planned holds them."""
    held = set(allowed_tools)
    lines = ["Specialists you can assign (put the id in `specialist`):"]
    for state in catalog.specialists.values():
        if not state.available:
            continue
        tools = [t for t in state.tools if t in held]
        names = ", ".join(f"{c} ({catalog.get(c).capability.description})" for c in state.capabilities)
        lines.append(
            f"- {state.profile.id}: {state.profile.name}. {state.profile.description} "
            f"Capabilities: {names}. Tools: {', '.join(tools) or 'none; it works from other tasks’ results'}."
        )
    if len(lines) == 1:
        lines.append("- none")
    missing = catalog.unavailable()
    if missing:
        lines.append(
            "Not available for this request. Never plan work that depends on one; if the request needs one, list "
            "its id in task_analysis.required_capabilities so the user is told:"
        )
        lines.extend(f"- {s.capability.id} ({s.capability.name}): {s.reason}" for s in missing)
    unverified = [s.capability.id for s in catalog.available() if s.unverified]
    if unverified:
        lines.append(f"Connection not verified, results may be missing: {', '.join(unverified)}.")
    return "\n".join(lines)


def schema_options(catalog: "availability.Catalog") -> dict:
    """The ids the planner tool's enums allow."""
    return {
        "specialists": [s.profile.id for s in catalog.specialists.values() if s.available],
        "capabilities": list(catalog.states),
    }


def public_catalog(catalog: "availability.Catalog") -> list[dict]:
    """What the user may be shown: available specialists and capability names."""
    return [
        {"name": s.profile.name, "capabilities": [catalog.get(c).capability.name for c in s.capabilities]}
        for s in catalog.specialists.values() if s.available
    ]
