"""Which agents a running request belongs to: the selected agent, and for a
sub-agent the specialists between it and that agent. Server-side only, so
nothing a model writes can change it.

Kept by request id, not a thread-local: tool calls run on pool threads.
Inert while the platform switch is off.
"""

import threading

from app.agent.governance import config, policy
from app.memory.mongo_client import get_db

_lock = threading.Lock()
_requests: dict[str, dict] = {}


def agent_key(agent_id: str | None, organization_id: str | None = None) -> str:
    """The agent that will really run. app.agent.personas.resolve_persona runs
    an id it doesn't know (made up, a draft, another organization's) as the
    unrestricted default assistant, so rules and budgets must see "default" for
    it, or naming a made-up agent would step around them."""
    if not agent_id:
        return policy.DEFAULT_AGENT
    if not organization_id:
        return agent_id
    from app.agent.personas import PERSONAS

    if agent_id in PERSONAS:
        return agent_id
    try:
        known = get_db().agent_roles.find_one(
            {"slug": agent_id, "status": "active", "organizationId": organization_id}, {"_id": 1}
        )
    except Exception:
        # The policy can't be read either then, and that refuses.
        return agent_id
    return agent_id if known else policy.DEFAULT_AGENT


def bind(request_id: str, agent_id: str | None, organization_id: str | None = None) -> None:
    if config.ENABLED and request_id:
        key = agent_key(agent_id, organization_id)
        with _lock:
            _requests[request_id] = {"agent": key, "instances": {}}


def unbind(request_id: str) -> None:
    if config.ENABLED:
        with _lock:
            _requests.pop(request_id, None)


def register_instance(request_id: str, instance_id: str, specialist: str | None, parent_id: str | None) -> None:
    if not config.ENABLED:
        return
    with _lock:
        bound = _requests.get(request_id)
        if bound is not None:
            bound["instances"][instance_id] = (specialist, parent_id)


def chain(request_id: str, instance_id: str | None = None, parent_id: str | None = None) -> tuple[str, ...]:
    """Outermost first: the selected agent, then each specialist down to this
    one."""
    with _lock:
        bound = _requests.get(request_id or "")
        if bound is None:
            return ()
        instances = bound["instances"]
        current = instance_id if instance_id in instances else parent_id
        found: list[str] = []
        seen: set[str] = set()
        while current in instances and current not in seen:
            seen.add(current)
            specialist, current = instances[current]
            if specialist:
                found.append(policy.SPECIALIST_PREFIX + specialist)
        return (bound["agent"], *reversed(found))


def agent_of(request_id: str) -> str:
    with _lock:
        bound = _requests.get(request_id or "")
        return bound["agent"] if bound else ""
