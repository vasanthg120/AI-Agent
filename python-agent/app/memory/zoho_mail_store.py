import logging
from datetime import datetime, timedelta
from urllib.parse import urlparse

import requests

from app.encryption import decrypt, decrypt_token, encrypt
from app.memory.mongo_client import get_db

logger = logging.getLogger(__name__)

# The platform's Zoho API Console app, saved by a Haive admin (backend: POST /integrations/admin/zoho/app-credentials)
# into integration_credentials as provider "zoho_mail" under the fixed platform scope. Read from the database on every
# refresh, never from environment variables. Distinct from the per-organization Zoho CRM credential (provider "zoho").
PLATFORM_SCOPE = "platform"
APP_PROVIDER = "zoho_mail"

# Mirrors backend/src/zoho-mail/zoho-mail-regions.ts. The regional hosts stored on a connection are re-validated
# against this allowlist before every call, so a tampered row can never point a bearer token at another host.
REGIONS = {
    "accounts.zoho.com": "mail.zoho.com",
    "accounts.zoho.eu": "mail.zoho.eu",
    "accounts.zoho.in": "mail.zoho.in",
    "accounts.zoho.com.au": "mail.zoho.com.au",
    "accounts.zoho.jp": "mail.zoho.jp",
    "accounts.zohocloud.ca": "mail.zohocloud.ca",
    "accounts.zoho.ca": "mail.zoho.ca",
    "accounts.zoho.sa": "mail.zoho.sa",
    "accounts.zoho.com.cn": "mail.zoho.com.cn",
}
MAIL_HOSTS = set(REGIONS.values())
# Zoho answers token errors with HTTP 200 and an {"error": ...} body. These mean the grant itself is dead.
_DEAD_GRANT = {"invalid_code", "invalid_token", "access_denied", "invalid_grant"}


class ZohoAppCredentialsError(RuntimeError):
    """HaiVE's own Zoho app credentials are missing or were refused: every mailbox fails the same way and
    reconnecting a mailbox cannot help."""


def validated_hosts(connection: dict) -> tuple[str, str]:
    """(accounts_base_url, mail_base_url) of a connection, only if both are allowlisted https hosts that belong together."""
    accounts = urlparse(str(connection.get("accountsBaseUrl") or ""))
    mail = urlparse(str(connection.get("mailBaseUrl") or ""))
    if accounts.scheme != "https" or mail.scheme != "https" or accounts.port or mail.port:
        raise ValueError("Zoho region on this connection is not valid")
    if REGIONS.get(accounts.hostname or "") != mail.hostname:
        raise ValueError("Zoho region on this connection is not recognised")
    return f"https://{accounts.hostname}", f"https://{mail.hostname}"


def _saved_app() -> dict | None:
    return get_db().integration_credentials.find_one(
        {"organizationId": PLATFORM_SCOPE, "provider": APP_PROVIDER},
        {"oauthClientId": 1, "oauthClientSecretEncrypted": 1, "oauthMeta": 1},
    )


def app_configured() -> bool:
    doc = _saved_app()
    return bool(doc and doc.get("oauthClientId") and doc.get("oauthClientSecretEncrypted") and (doc.get("oauthMeta") or {}).get("enabled") != "false")


def resolve_app_credentials() -> tuple[str, str]:
    doc = _saved_app()
    if not doc or not doc.get("oauthClientId") or not doc.get("oauthClientSecretEncrypted"):
        raise ZohoAppCredentialsError(
            "Zoho Mail isn't set up for HaiVE yet. Ask your HaiVE administrator to set it up in Admin, Settings, Integrations."
        )
    return doc["oauthClientId"].strip(), decrypt(doc["oauthClientSecretEncrypted"])


def get_connection(user_id: str, email: str | None = None, organization_id: str | None = None) -> dict | None:
    """The user's active Zoho mailbox (or a named one of THEIR OWN), excluding needs_reauth rows. When the caller's
    organization is known it must match the row's: a connection is never returned across organizations."""
    query: dict = {"userId": user_id, "status": {"$ne": "needs_reauth"}}
    if email:
        query["email"] = email.strip().lower()
    else:
        query["isActive"] = True
    connection = get_db().zoho_mail_connections.find_one(query)
    if connection and organization_id and connection.get("organizationId") not in (None, organization_id):
        return None
    return connection


def get_valid_access_token(user_id: str, email: str | None = None, organization_id: str | None = None) -> str | None:
    """A live access token for this user's mailbox, refreshing if needed. None means "not connected" - also when the
    refresh grant has been revoked (the row is then marked needs_reauth, see _refresh)."""
    connection = get_connection(user_id, email, organization_id)
    return token_for(connection) if connection else None


def token_for(connection: dict) -> str | None:
    if datetime.utcnow() >= connection["expiresAt"] - timedelta(seconds=60):
        connection = _refresh(connection)
        if connection is None:
            return None
    return decrypt_token(connection["accessToken"])


def force_refresh(connection: dict) -> str | None:
    """Renews the token now (used once after a 401 on a token the clock still thought was valid)."""
    refreshed = _refresh(connection, force=True)
    return decrypt_token(refreshed["accessToken"]) if refreshed else None


def _refresh(connection: dict, force: bool = False) -> dict | None:
    accounts_base, _mail = validated_hosts(connection)
    client_id, client_secret = resolve_app_credentials()
    response = requests.post(
        f"{accounts_base}/oauth/v2/token",
        data={
            "grant_type": "refresh_token",
            "refresh_token": decrypt_token(connection["refreshToken"]),
            "client_id": client_id,
            "client_secret": client_secret,
        },
        timeout=10,
    )
    try:
        payload = response.json()
    except ValueError:
        payload = {}

    error = payload.get("error")
    if error in _DEAD_GRANT:
        # The user revoked access or removed the app in Zoho; only reconnecting fixes it.
        get_db().zoho_mail_connections.update_one(
            {"userId": connection["userId"], "email": connection["email"]},
            {"$set": {"status": "needs_reauth", "statusReason": error}},
        )
        return None
    if error in ("invalid_client", "unauthorized_client"):
        logger.error("Zoho refused the app credentials (%s) - check Admin, Settings, Integrations", error)
        raise ZohoAppCredentialsError(
            "Zoho refused HaiVE's app sign-in: the Zoho app saved in Admin, Settings, Integrations has a wrong Client ID or "
            "secret (or belongs to another data centre). The mailboxes themselves don't need reconnecting."
        )
    if error or response.status_code >= 400 or "access_token" not in payload:
        # Never log the body: it can carry token material.
        raise RuntimeError(f"Zoho's sign-in service refused to renew this mailbox ({error or response.status_code}).")

    encrypted_access = encrypt(payload["access_token"])
    expires_at = datetime.utcnow() + timedelta(seconds=payload.get("expires_in", 3600))
    get_db().zoho_mail_connections.update_one(
        {"userId": connection["userId"], "email": connection["email"]},
        {"$set": {"accessToken": encrypted_access, "expiresAt": expires_at, "status": "connected"}},
    )
    connection["accessToken"] = encrypted_access
    connection["expiresAt"] = expires_at
    return connection
