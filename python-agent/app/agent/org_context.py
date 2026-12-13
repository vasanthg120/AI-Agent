"""An organization's own AI configuration, applied to every agent turn.

Administrators set it in the backend (Settings → Branding & White Label → AI
Configuration and Industry): tone, assistant name, instructions, glossary,
terminology, industry guidance, agents turned off, and the default model tier.
The backend renders all of it into one context block — tenant-written text
fenced inside <organization_instructions> and neutralized there — and serves it
to this service only (GET /v1/ai-configuration/runtime, ServiceAuthGuard), so
the rules for what reaches the model live in exactly one place.

Here it is only fetched, cached briefly and appended AFTER the persona's own
prompt, so platform instructions always come first and the fenced block says it
cannot override them. Nothing in it changes tools, permissions or approvals:
those are decided elsewhere and never read from tenant text.

Fails open: if the backend can't be reached the turn runs as it would have
before this existed (no organization context), and the failure is cached for a
short while so a backend outage doesn't add a timeout to every turn.
"""

import logging
import threading
import time
from dataclasses import dataclass, field

import requests

from app.agent.llm_client import SYSTEM_PROMPT
from app.agent.personas import Persona
from app.config import settings
from app.service_token import mint_service_token

logger = logging.getLogger(__name__)

_TTL_SECONDS = 60.0
_FAILURE_TTL_SECONDS = 30.0
# (connect, read): on the internal network the backend answers in milliseconds.
_TIMEOUT = (0.5, 3.0)
_MAX_ENTRIES = 5000
_MODEL_TIERS = ("fast", "standard")
_MAX_BLOCK_CHARS = 12_000

DISABLED_AGENT_MESSAGE = "Your organization has turned this AI agent off. An administrator can turn it back on in Settings."


@dataclass(frozen=True)
class OrgRuntime:
    context_block: str | None = None
    disabled_agents: frozenset = field(default_factory=frozenset)
    default_model_tier: str | None = None


EMPTY = OrgRuntime()

_cache: dict[str, tuple[float, OrgRuntime]] = {}
_lock = threading.Lock()


def runtime(organization_id: str | None) -> OrgRuntime:
    """The organization's AI configuration, cached for a minute."""
    if not organization_id:
        return EMPTY
    now = time.monotonic()
    with _lock:
        hit = _cache.get(organization_id)
        if hit and hit[0] > now:
            return hit[1]
    value, ttl = _fetch(organization_id)
    with _lock:
        if len(_cache) >= _MAX_ENTRIES:
            _cache.clear()
        _cache[organization_id] = (now + ttl, value)
    return value


def clear() -> None:
    with _lock:
        _cache.clear()


def agent_refusal(organization_id: str | None, agent_id: str | None) -> str | None:
    """Why this organization doesn't let anyone run this agent, else None."""
    if not agent_id:
        return None
    return DISABLED_AGENT_MESSAGE if agent_id in runtime(organization_id).disabled_agents else None


def apply(persona: Persona, organization_id: str | None) -> Persona:
    """The persona with the organization's context appended to its prompt and,
    when the agent pins no model tier, the organization's default."""
    org = runtime(organization_id)
    if not org.context_block and not org.default_model_tier:
        return persona
    system_prompt = persona.system_prompt
    if org.context_block:
        system_prompt = f"{persona.system_prompt or SYSTEM_PROMPT}\n\n{org.context_block}"
    return Persona(
        system_prompt=system_prompt,
        allowed_tools=persona.allowed_tools,
        model_tier=persona.model_tier or org.default_model_tier,
    )


def _fetch(organization_id: str) -> tuple[OrgRuntime, float]:
    url = f"{settings.backend_url.rstrip('/')}/v1/ai-configuration/runtime"
    try:
        response = requests.get(
            url,
            headers={"Authorization": f"Bearer {mint_service_token('system', organization_id)}"},
            timeout=_TIMEOUT,
        )
    except requests.RequestException as exc:
        logger.warning("Organization AI configuration unavailable (org=%s): %s", organization_id, exc)
        return EMPTY, _FAILURE_TTL_SECONDS
    if response.status_code != 200:
        logger.warning("Organization AI configuration returned %s (org=%s)", response.status_code, organization_id)
        return EMPTY, _FAILURE_TTL_SECONDS
    try:
        return parse(response.json()), _TTL_SECONDS
    except ValueError as exc:
        logger.warning("Organization AI configuration unreadable (org=%s): %s", organization_id, exc)
        return EMPTY, _FAILURE_TTL_SECONDS


def parse(data: object) -> OrgRuntime:
    """Only the expected shapes are kept; anything else is dropped, not trusted."""
    if not isinstance(data, dict):
        return EMPTY
    block = data.get("contextBlock")
    tier = data.get("defaultModelTier")
    disabled = data.get("disabledAgents")
    return OrgRuntime(
        context_block=block[:_MAX_BLOCK_CHARS] if isinstance(block, str) and block.strip() else None,
        disabled_agents=frozenset(a for a in disabled if isinstance(a, str)) if isinstance(disabled, list) else frozenset(),
        default_model_tier=tier if tier in _MODEL_TIERS else None,
    )
