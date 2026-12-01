"""What may be written to the audit trail or shown to an approver.

backend/src/agent-governance/redaction.ts applies the same rules.
"""

import re

from app.observability.guardrails import redact_secrets

REDACTED = "[redacted]"
_SECRET_KEY = re.compile(
    r"pass(word|wd)?$|passphrase|secret|token|authorization|api[_\-]?key|credential|cookie|private[_\-]?key"
    r"|otp$|cvv|card[_\-]?number|account[_\-]?number|signature",
    re.I,
)
_VALUE_PATTERNS = [
    (re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=\-]{8,}"), REDACTED),
    (re.compile(r"(?i)\b(password|passwd|pwd|secret|token|api[_\-]?key)\b(\s*[:=]\s*)[^\s,;&\"']+"),
     r"\1\2" + REDACTED),
    (re.compile(r"\bpat_[A-Za-z0-9]{16,}"), REDACTED),
    (re.compile(r"(?i)\b(mongodb(\+srv)?|redis|https?)://[^/\s:@]+:[^/\s@]+@"), r"\1://" + REDACTED + "@"),
    # A long run of digits, spaced or not: a card or account number.
    (re.compile(r"\b(?:\d[ \-]?){13,19}\b"), REDACTED),
]
_EMAIL = re.compile(r"\b([A-Za-z0-9._%+\-])[A-Za-z0-9._%+\-]*@([A-Za-z0-9.\-]+\.[A-Za-z]{2,})\b")


def secrets_only(text: str) -> str:
    """Removes credentials and card numbers. Names and addresses stay."""
    text = redact_secrets(text)
    for pattern, replacement in _VALUE_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def for_log(text: object, limit: int = 300) -> str:
    """For the audit trail: also masks email addresses, and is shortened."""
    return _EMAIL.sub(r"\1***@\2", secrets_only(str(text if text is not None else "")))[:limit]


def payload_for_review(value: object, depth: int = 0) -> object:
    """An action's input as an approver sees it: everything they need to judge
    it, with anything that is a credential removed."""
    if depth > 6:
        return REDACTED
    if isinstance(value, dict):
        return {
            str(k): REDACTED if _SECRET_KEY.search(str(k)) else payload_for_review(v, depth + 1)
            for k, v in list(value.items())[:100]
        }
    if isinstance(value, list):
        return [payload_for_review(v, depth + 1) for v in value[:100]]
    if isinstance(value, str):
        return secrets_only(value)[:20_000]
    return value
