"""Bridge to the NestJS billing module (backend/src/billing) — no wallet
math, margin formula, or payment-gateway logic lives here; all of that
stays server-side in Node, the single source of truth for money. This
module only mints a short-lived service JWT (see app.service_token) and
calls the three routes routes/chat.py needs around every chat turn.

Reserve is called BEFORE run_agent() — its 402 is the actual hard-stop
enforcement point (a structural early return, not a downstream check).
Settle/release are called after, exactly one of the two depending on
whether run_agent() succeeded or raised.
"""

import logging
import math
import time

import requests
from fastapi import HTTPException

from app.config import settings
from app.observability.cost import estimate_cost
from app.service_token import INTERNAL_EXECUTION_HEADER, mint_execution_token, mint_service_token

logger = logging.getLogger(__name__)

_TIMEOUT_SECONDS = 15
# Pauses before each repeat of a settle() whose request didn't get through.
_SETTLE_RETRY_DELAYS = (1.0, 3.0)


class InsufficientCreditsError(Exception):
    """Raised by reserve() on a 402 from the backend — routes/chat.py
    catches this and returns/streams a Haive-worded error without ever
    calling run_agent()."""

    def __init__(self, message: str, available_credits: int = 0, required_credits: int = 0):
        super().__init__(message)
        self.message = message
        self.available_credits = available_credits
        self.required_credits = required_credits


_BUDGET_UNCHECKED_MESSAGE = (
    "Your organization has spending limits that couldn't be checked just now, so nothing was run. "
    "Please try again shortly."
)


def _requires_metering(organization_id: str) -> bool:
    """True only when governance is on and a hard spending limit applies."""
    from app.agent.governance import config as governance_config

    if not governance_config.ENABLED:
        return False
    from app.agent.governance import gate

    return gate.requires_metering(organization_id)


def reserve(
    organization_id: str | None, user_id: str, request_id: str, conversation_id: str,
    *, agent_id: str = "", workflow_id: str = "",
) -> dict:
    """`agent_id` and `workflow_id` are sent only when given (governance on),
    for agent and workflow budgets."""
    if not organization_id:
        # No org context (e.g. a system/internal call with no tenant) —
        # billing has nothing to scope to, so let the request proceed
        # unmetered rather than block a path that predates multi-tenant
        # billing entirely. Every real user-facing chat turn always has an
        # organization_id (see routes/chat.py's Depends(get_current_user)).
        return {"reservationId": "", "estimatedCredits": 0, "availableCredits": 0}

    token = mint_service_token(user_id, organization_id)
    body = {"requestId": request_id, "conversationId": conversation_id}
    if agent_id:
        body["agentId"] = agent_id
    if workflow_id:
        body["workflowId"] = workflow_id
    try:
        response = requests.post(
            f"{settings.backend_url}/billing/credits/reserve",
            json=body,
            headers={"Authorization": f"Bearer {token}"},
            timeout=_TIMEOUT_SECONDS,
        )
    except requests.RequestException as exc:
        # A hard spending limit can't be kept by running unmetered.
        if _requires_metering(organization_id):
            logger.error("Billing reserve() call failed (%s) — a hard budget applies, so the turn is refused.", exc)
            raise InsufficientCreditsError(_BUDGET_UNCHECKED_MESSAGE) from exc
        # Fail-open on a billing-service outage: never let a Mongo/network
        # blip on the metering side take down chat entirely. This is the
        # one deliberate exception to "never call an LLM without reserving
        # first" — an unreachable billing backend is an infra incident, not
        # a customer's balance being exhausted.
        logger.error("Billing reserve() call failed (%s) — proceeding unmetered for this turn.", exc)
        return {"reservationId": "", "estimatedCredits": 0, "availableCredits": 0}

    if response.status_code == 402:
        body = response.json()
        raise InsufficientCreditsError(
            body.get("message", "Your Haive Credits are exhausted. Add credits or enable Auto Recharge to continue using Haive AI."),
            available_credits=body.get("availableCredits", 0),
            required_credits=body.get("requiredCredits", 0),
        )
    response.raise_for_status()
    return response.json()


def settle(organization_id: str | None, user_id: str, request_id: str) -> dict | None:
    """Repeats only a request that didn't get through (no response). Safe to
    repeat: the backend settles a request_id once. Any HTTP error response is
    not repeated, since the backend then knows more about what happened than
    this side does."""
    if not organization_id:
        return None
    token = mint_service_token(user_id, organization_id)
    for delay in (*_SETTLE_RETRY_DELAYS, None):
        try:
            response = requests.post(
                f"{settings.backend_url}/billing/credits/settle",
                json={"requestId": request_id},
                headers={"Authorization": f"Bearer {token}"},
                timeout=_TIMEOUT_SECONDS,
            )
            response.raise_for_status()
            return response.json()
        except (requests.ConnectionError, requests.Timeout) as exc:
            if delay is None:
                logger.error("Billing settle() never got through for requestId=%s: %s", request_id, exc)
                return None
            time.sleep(delay)
        except requests.RequestException as exc:
            logger.error("Billing settle() call failed for requestId=%s: %s", request_id, exc)
            return None
    return None


def configured_model_rates() -> list[dict]:
    """The per-million-token rates this service estimates cost with, for the
    models a delegated request uses. They are never sent: the backend prices the
    hold with its own copy, and reserve_execution_budget checks the two agree."""
    rates = []
    for model in dict.fromkeys((settings.anthropic_model, settings.anthropic_routing_model)):
        rates.append({
            "provider": "anthropic",
            "model": model,
            "inputCostPerMTokUsd": estimate_cost(1_000_000, 0, "anthropic", model),
            "outputCostPerMTokUsd": estimate_cost(0, 1_000_000, "anthropic", model),
        })
    return rates


def _same_rates(theirs: object, ours: list[dict]) -> bool:
    keys = ("inputCostPerMTokUsd", "outputCostPerMTokUsd")
    try:
        return len(theirs) == len(ours) and all(
            a["model"] == b["model"] and all(math.isclose(a[k], b[k], rel_tol=1e-9) for k in keys)
            for a, b in zip(theirs, ours)
        )
    except (KeyError, TypeError):
        return False


def reserve_execution_budget(organization_id: str | None, user_id: str, request_id: str, max_cost_usd: float) -> float | None:
    """Enlarges this turn's existing reservation to cover a delegated execution
    and returns the provider cost, in USD, that the held credits cover (never
    more than max_cost_usd). Capping the execution at that figure is what keeps
    its settlement within the hold.

    None without an organization (nothing is metered, as in reserve()). Raises
    when the backend can't confirm the hold: unlike reserve(), this fails
    closed, because the caller can answer without delegating. It also raises when
    the backend priced the hold at other rates than this service's ledger uses,
    since the figure would then not bound what settlement charges."""
    if not organization_id:
        return None
    own_rates = configured_model_rates()
    models = [rate["model"] for rate in own_rates]
    token = mint_service_token(user_id, organization_id)
    response = requests.post(
        f"{settings.backend_url}/billing/credits/reserve-execution",
        json={"requestId": request_id, "maxProviderCostUsd": max_cost_usd, "models": models},
        headers={
            "Authorization": f"Bearer {token}",
            INTERNAL_EXECUTION_HEADER: mint_execution_token(
                user_id, organization_id, request_id, max_cost_usd, models
            ),
        },
        timeout=_TIMEOUT_SECONDS,
    )
    response.raise_for_status()
    body = response.json()
    if not _same_rates(body.get("rates"), own_rates):
        raise ValueError(
            "The billing service prices these models differently: give both services the same "
            "ANTHROPIC_*_COST_PER_MTOK settings and keep execution-model-rates.ts in step with cost.py"
        )
    affordable = body["affordableProviderCostUsd"]
    if isinstance(affordable, bool) or not isinstance(affordable, (int, float)) or not affordable >= 0:
        raise ValueError("The billing service returned no usable execution budget")
    return min(float(affordable), max_cost_usd)


def release(organization_id: str | None, user_id: str, request_id: str) -> None:
    if not organization_id:
        return
    token = mint_service_token(user_id, organization_id)
    try:
        requests.post(
            f"{settings.backend_url}/billing/credits/release",
            json={"requestId": request_id},
            headers={"Authorization": f"Bearer {token}"},
            timeout=_TIMEOUT_SECONDS,
        )
    except requests.RequestException as exc:
        logger.error("Billing release() call failed for requestId=%s: %s", request_id, exc)


def to_http_exception(exc: InsufficientCreditsError) -> HTTPException:
    return HTTPException(
        status_code=402,
        detail={
            "code": "INSUFFICIENT_BALANCE",
            "message": exc.message,
            "availableCredits": exc.available_credits,
            "requiredCredits": exc.required_credits,
        },
    )
