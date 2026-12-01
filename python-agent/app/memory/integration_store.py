import base64
import json

from app.encryption import decrypt, decrypt_token
from app.memory.mongo_client import get_db


def get_api_key(provider: str, organization_id: str | None = None) -> str | None:
    """Reads a per-provider API key saved via the NestJS backend's

    Integrations page (POST /integrations/:provider/connect writes it to the
    same "integration_credentials" Mongo collection — one doc per
    (organizationId, provider) since multi-tenant Phase 1). The backend owns
    writes; this only reads, mirroring the outlook_store.py pattern for OAuth
    tokens.

    organization_id is required in practice: it scopes the lookup to that
    organization's own credential doc ("platform" for the platform-wide
    providers). Without one nothing is returned. An unscoped lookup would hand
    back whichever organization's credential happens to be stored first. The
    same holds for get_base_url and get_credentials.

    The stored apiKey is AES-256-GCM encrypted by IntegrationsService.connect()
    — decrypted here via decrypt_token(), which transparently tolerates rows
    written before encryption existed (returns the value unchanged if it
    doesn't parse as ciphertext), the same tolerance outlook_store.py/
    gmail_store.py already rely on for OAuth tokens. Without this, a properly
    encrypted row (every row written by the current connect flow) would
    return raw ciphertext as the "API key" instead of the real value.
    """
    doc = _find_own(provider, organization_id)
    if not doc or not doc.get("apiKey"):
        return None
    return decrypt_token(doc["apiKey"])


def _find_own(provider: str, organization_id: str | None) -> dict | None:
    """One organization's credential doc. No organization, no lookup."""
    if not organization_id:
        return None
    return get_db().integration_credentials.find_one({"provider": provider, "organizationId": organization_id})


def get_base_url(provider: str, organization_id: str | None = None) -> str | None:
    """Reads a per-provider base URL saved via the Integrations page (same

    "integration_credentials" doc as get_api_key — providers like CRM need
    both an endpoint and a key, unlike Anthropic which only needs a key). See
    get_api_key's docstring for the organization_id rule.
    """
    doc = _find_own(provider, organization_id)
    return doc.get("baseUrl") if doc else None


def get_credentials(provider: str, organization_id: str | None = None) -> dict | None:
    """Reads a custom (non-OAuth) integration's full connection — auth_type
    plus decrypted credentials plus base_url — for providers connected
    through the generic multi-auth-method flow (see
    backend/src/integrations/auth-methods.ts and
    IntegrationsService.connectWithAuth). Returns None if nothing is
    connected for this (provider, organization_id), or if the connection
    used the older apiKey-only shape (authType absent) — callers wanting
    that shape should use get_api_key/get_base_url above instead; this is
    specifically for bearer/basic/customHeaders-style connections, which
    have no meaningful single "apiKey".

    Without an organization_id nothing is returned (see get_api_key).
    """
    doc = _find_own(provider, organization_id)
    if not doc or not doc.get("authType"):
        return None
    return {
        "authType": doc["authType"],
        "baseUrl": doc.get("baseUrl"),
        "healthCheckPath": doc.get("healthCheckPath"),
        "credentials": json.loads(decrypt(doc["credentialsEncrypted"])),
    }


def build_auth_headers(auth_type: str, credentials: dict) -> dict:
    """Mirrors backend/src/integrations/auth-methods.ts's buildAuthHeaders
    exactly — any change there needs the same change here. Used by any tool
    calling a custom-connected provider's REST API on the org's behalf."""
    if auth_type in ("apiKey", "apiKeyBaseUrl"):
        header_name = credentials.get("headerName") or "X-Api-Key"
        return {header_name: credentials.get("apiKey", "")}
    if auth_type == "bearer":
        return {"Authorization": f"Bearer {credentials.get('bearerToken', '')}"}
    if auth_type == "basic":
        raw = f"{credentials.get('username', '')}:{credentials.get('password', '')}"
        encoded = base64.b64encode(raw.encode()).decode()
        return {"Authorization": f"Basic {encoded}"}
    if auth_type == "customHeaders":
        return credentials.get("headers", {})
    if auth_type == "oauth2":
        return {"Authorization": f"Bearer {credentials.get('accessToken', '')}"}
    return {}
