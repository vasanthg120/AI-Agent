import hashlib
import hmac
import os

from app.config import settings

ENABLED = os.environ.get("AGENT_GOVERNANCE_ENABLED", "").strip().lower() in ("1", "true", "yes")

AUTONOMY_LEVELS = ("disabled", "assist", "supervised", "standard")
APPROVER_LEVELS = ("manager", "admin")  # weakest first
DEFAULT_APPROVAL_HOURS = 72
MAX_APPROVAL_HOURS = 24 * 14
# A rejected request for the same action isn't opened again within this time.
REJECTION_HOLD_SECONDS = 24 * 3600

_AUDIT_KEY_LABEL = b"haive/governance/audit/v1"
_MIN_SECRET_LENGTH = 32


def audit_key() -> bytes:
    """AUDIT_HMAC_SECRET when set (the backend needs the same value), else a key
    derived from JWT_SECRET. Rotating whichever is in use breaks verification of
    earlier records, so a dedicated secret is recommended."""
    dedicated = os.environ.get("AUDIT_HMAC_SECRET", "")
    if dedicated:
        if len(dedicated) < _MIN_SECRET_LENGTH:
            raise ValueError(f"AUDIT_HMAC_SECRET must be at least {_MIN_SECRET_LENGTH} characters")
        return dedicated.encode("utf-8")
    return hmac.new(settings.jwt_secret.encode("utf-8"), _AUDIT_KEY_LABEL, hashlib.sha256).digest()
