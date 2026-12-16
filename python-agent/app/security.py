import logging
import threading
import time

import jwt
from fastapi import HTTPException, Request, status

from app.config import settings

logger = logging.getLogger(__name__)

# A session confirmed live is trusted this long before it is re-read, so a
# revoked session stops working here within this many seconds.
_SESSION_CACHE_SECONDS = 15
_session_cache: dict[tuple[str, str], float] = {}
_session_cache_lock = threading.Lock()


class TokenRejected(Exception):
    """Why a bearer token is not accepted (never shown to the caller)."""


def _session_is_live(payload: dict) -> bool:
    """For a session-backed token (one with a `jti`, issued at login): its
    session must still be on the login's record, exactly as the backend's
    UsersService.resolveSession requires. A logged-out or revoked session, or a
    deactivated account, is refused here too instead of working until expiry."""
    from bson import ObjectId
    from bson.errors import InvalidId

    from app.memory.mongo_client import get_db

    login_id = str(payload.get("loginUserId") or payload.get("sub") or "")
    jti = str(payload["jti"])
    key = (login_id, jti)
    now = time.monotonic()
    with _session_cache_lock:
        if _session_cache.get(key, 0) > now:
            return True
    try:
        oid = ObjectId(login_id)
    except (InvalidId, TypeError):
        return False
    found = get_db().users.find_one({"_id": oid, "sessions.jti": jti, "active": {"$ne": False}}, {"_id": 1})
    if found is None:
        return False
    with _session_cache_lock:
        if len(_session_cache) > 10_000:
            _session_cache.clear()
        _session_cache[key] = now + _SESSION_CACHE_SECONDS
    return True


def verify_token(token: str) -> dict:
    """The one place a bearer token is accepted (REST routes and /mcp).

    Accepted: the backend's per-request bridge tokens ({sub, organizationId},
    minutes long), service tokens, and session tokens whose session is still
    live. Refused: anything not signed HS256 with JWT_SECRET, expired, without
    `sub`, or carrying a `purpose` — the login 2FA challenge and every OAuth
    `state` are proof of a flow in progress, never a credential (the backend's
    JwtStrategy refuses them the same way)."""
    try:
        payload = jwt.decode(token, settings.jwt_secret, algorithms=["HS256"], options={"require": ["exp"]})
    except jwt.PyJWTError as exc:
        raise TokenRejected("invalid signature, algorithm or expiry") from exc
    if not payload.get("sub"):
        raise TokenRejected("no subject")
    if payload.get("purpose"):
        raise TokenRejected("special-purpose token")
    if payload.get("jti"):
        try:
            live = _session_is_live(payload)
        except Exception as exc:  # can't confirm the session: refuse
            logger.error("Session check failed: %s", type(exc).__name__)
            raise TokenRejected("session could not be checked") from exc
        if not live:
            raise TokenRejected("session revoked or expired")
    return payload


def get_current_user(request: Request) -> dict:
    """Re-validates the JWT the backend already checked and forwarded.

    The agent is never openly callable: every route depends on this so a
    request without a valid backend-issued token is rejected here too.

    The backend now mints tokens with an `organizationId` claim (multi-tenant
    Phase 1) alongside the required `sub` — it flows through here unchanged
    since this returns the whole payload dict, so any route/tool that later
    needs to scope a query by tenant (CRM, documents, memory — see the
    roadmap's Phase 2+) can read `user["organizationId"]` with no security.py
    change needed. Short-lived internal tokens (e.g. the ones NestJS mints for
    the scheduled morning/EOD job, `{"sub": userId}`) have no organizationId —
    treat it as optional (`user.get("organizationId")`), never required, when
    consuming it.
    """
    header = request.headers.get("authorization", "")
    if not header.lower().startswith("bearer "):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Missing bearer token")

    token = header[7:]
    try:
        return verify_token(token)
    except TokenRejected as exc:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid token") from exc


def assert_user_id_matches(user_id: str, user: dict) -> None:
    """Rejects a request-body/form user_id that doesn't match the
    authenticated token's own `sub`.

    Several routes (app.routes.chat's ChatRequest.user_id,
    app.routes.roles's RoleGenerateRequest/RoleGenerateFromDescriptionRequest
    user_id) take a caller-supplied user_id alongside get_current_user's
    token — needed because the real identity-bearing value for some of
    those (billing attribution, Qdrant document ownership, Mem0 memory)
    predates this check and was never re-derived from the token directly.
    NestJS (the only intended caller — see get_current_user's own docstring)
    always sends the JWT's own sub as user_id, so this never rejects
    legitimate traffic; it only closes the direct-call impersonation path
    for whichever identity-sensitive operation that route's user_id drives.
    """
    if user_id != user.get("sub"):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "user_id does not match the authenticated session.")


def assert_organization_matches(organization_id: str, user: dict) -> None:
    """Rejects a request-body organizationId that isn't the token's own.

    The organization a route acts on must come from the verified token. A body
    value is only accepted when it names that same organization; a token with
    no organization can't act for any (fails closed). NestJS signs every call
    to the routes using this with the caller's own organizationId.
    """
    token_organization = user.get("organizationId")
    if not organization_id or not token_organization or organization_id != token_organization:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "organizationId does not match the authenticated session.")
