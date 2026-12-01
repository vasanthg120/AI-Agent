"""Mints the short-lived self-signed JWT python-agent uses to call back into
the NestJS backend's own JwtAuthGuard-protected routes — the shared bridge
pattern used by app.integrations.prospectconnect (native CRM fallback),
app.integrations.integration_executor (Dynamic Executor bridge), and
app.billing.client (credit reserve/settle/release). Extracted here once
these reached three independent copies of the same ten lines; billing was
the trigger since duplicating it a third time crossed the "just inline it"
threshold this codebase otherwise favors for two-off duplication.
"""

import hashlib
import hmac
from datetime import datetime, timedelta, timezone

import jwt

from app.config import settings

_DEFAULT_TTL_MINUTES = 5

# Must match backend/src/billing/guards/internal-execution.guard.ts.
INTERNAL_EXECUTION_HEADER = "X-Haive-Internal-Execution"
_EXECUTION_ISSUER = "haive-python-agent"
_EXECUTION_AUDIENCE = "haive-backend:reserve-execution"
_EXECUTION_KEY_LABEL = b"haive/internal/execution-budget/v1"
_EXECUTION_TTL_SECONDS = 60
_MIN_SECRET_LENGTH = 32


def mint_service_token(user_id: str, organization_id: str | None, ttl_minutes: int = _DEFAULT_TTL_MINUTES) -> str:
    """Signed with the shared JWT_SECRET so the backend's passport-jwt
    strategy accepts it exactly like a real user session token. `roles:
    ["service"]` marks it as an internal call for any route that cares to
    distinguish (none currently do — every bridge target so far is either
    unguarded by role or already fine with any authenticated caller)."""
    payload = {
        "sub": user_id or "system",
        "organizationId": organization_id,
        "roles": ["service"],
        "exp": datetime.now(timezone.utc) + timedelta(minutes=ttl_minutes),
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm="HS256")


def _execution_key() -> bytes:
    """INTERNAL_EXECUTION_SECRET when set (the backend needs the same value),
    else a key derived from JWT_SECRET. Never the key user tokens are signed
    with."""
    dedicated = settings.internal_execution_secret
    if dedicated:
        if len(dedicated) < _MIN_SECRET_LENGTH:
            raise ValueError(f"INTERNAL_EXECUTION_SECRET must be at least {_MIN_SECRET_LENGTH} characters")
        return dedicated.encode("utf-8")
    return hmac.new(settings.jwt_secret.encode("utf-8"), _EXECUTION_KEY_LABEL, hashlib.sha256).digest()


def mint_execution_token(
    user_id: str, organization_id: str, request_id: str, max_cost_usd: float, models: list[str]
) -> str:
    """The second credential /billing/credits/reserve-execution needs: it
    authorizes this one request, for a minute."""
    now = datetime.now(timezone.utc)
    payload = {
        "iss": _EXECUTION_ISSUER,
        "aud": _EXECUTION_AUDIENCE,
        "sub": user_id or "system",
        "organizationId": organization_id,
        "requestId": request_id,
        "maxProviderCostUsd": max_cost_usd,
        "models": models,
        "iat": now,
        "exp": now + timedelta(seconds=_EXECUTION_TTL_SECONDS),
    }
    return jwt.encode(payload, _execution_key(), algorithm="HS256")
