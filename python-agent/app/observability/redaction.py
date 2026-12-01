"""The one place error text is made safe before it is stored, exported or logged.

Applies with agent monitoring and governance on or off. The rules mirror
backend/src/common/security/redact.ts, and both are held to
backend/src/common/security/redaction-cases.contract.json.

Three strengths:
* scrub_secrets: credentials only. For logs and anything still being worked on.
* scrub: credentials plus card numbers, email addresses and phone numbers.
  For anything stored or sent to another service.
* for_client: only values that can't be anything but a credential, so an
  ordinary message a person reads is left exactly as it was.

Deliberately separate from app.agent.governance.redaction: the audit trail's
rules are part of its signed cross-service contract and are not changed here.
"""

import logging
import re

REDACTED = "[redacted]"

# Redaction runs before a caller shortens its text, so a secret can't be cut in
# half and slip through. Beyond this, text is dropped before it is examined.
MAX_INPUT = 200_000
MAX_DEPTH = 12

# Recognisable by their own shape, so safe to remove anywhere. Every repeat has
# an upper bound: error text comes from outside and must not make this slow.
# Each comes with text it must contain, checked first: prompts are long, and most
# hold none of these.
_SHAPES = [
    ("PRIVATE KEY", re.compile(r"-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]{0,8000}?(?:-----END [A-Z ]{0,30}PRIVATE KEY-----|\Z)")),
    ("sk-", re.compile(r"\bsk-(?:ant|proj|or|lf|svcacct)-[A-Za-z0-9_\-]{12,}")),
    ("sk-", re.compile(r"\bsk-[A-Za-z0-9]{20,}")),
    ("pk-lf-", re.compile(r"\bpk-lf-[A-Za-z0-9_\-]{12,}")),
    ("k_", re.compile(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}")),
    ("whsec_", re.compile(r"\bwhsec_[A-Za-z0-9]{16,}")),
    ("gsk_", re.compile(r"\bgsk_[A-Za-z0-9]{16,}")),
    ("AIza", re.compile(r"\bAIza[A-Za-z0-9_\-]{20,}")),
    ("ya29.", re.compile(r"\bya29\.[A-Za-z0-9_\-]{20,}")),
    ("AKIA", re.compile(r"\bAKIA[0-9A-Z]{16}")),
    ("xox", re.compile(r"\bxox[abprs]-[A-Za-z0-9\-]{10,}")),
    ("gh", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}")),
    ("pat_", re.compile(r"\bpat_[A-Za-z0-9]{16,}")),
    ("eyJ", re.compile(r"\beyJ[A-Za-z0-9_\-]{8,4000}\.[A-Za-z0-9_\-]{8,8000}\.[A-Za-z0-9_\-]{8,2000}")),
]
# user:password@ in any connection string or URL. The host stays.
_URL_CREDENTIALS = re.compile(r"\b([A-Za-z][A-Za-z0-9+.\-]{1,20}://)[^/\s:@\"']{0,256}:[^/\s\"']{1,256}@")
_BEARER = re.compile(r"(?i)\b(bearer|basic)(\s+)([A-Za-z0-9._~+/=\-]{8,})")
_QUERY_SECRET = re.compile(
    r"(?i)([?&](?:key|api_key|apikey|token|access_token|refresh_token|client_secret|password|sig|signature|code)=)"
    r"[^&\s\"']{1,4000}"
)
# name = value, name: value and "name": "value", where the name says it is a
# credential. The match begins at the word the name ENDS in (whatever comes
# before it is left in place), so "max_tokens" is not one. The look-ahead only
# lets the search skip quickly past text that can't start any of the words.
_ASSIGNMENT = re.compile(
    r"(?i)(?=[acpst])(password|passwd|passphrase|pwd|secret|token|api[_\-]?key|authorization"
    r"|cookie|private[_\-]?key|secret[_\-]?key|access[_\-]?key)"
    r"([\"']?\s{0,4}[:=]\s{0,4})"
    r"(\"[^\"\r\n]{1,4000}\"|'[^'\r\n]{1,4000}'|(?:(?:bearer|basic|token)\s+)?[^\s,;&\"'}\]\)]{1,4000})"
)
_CARD = re.compile(r"(?<![\w.])\d(?:[ \-]?\d){12,18}(?![\w.])")
_EMAIL = re.compile(r"\b([A-Za-z0-9._%+\-])[A-Za-z0-9._%+\-]{0,63}@([A-Za-z0-9.\-]{1,190}\.[A-Za-z]{2,24})\b")
# International form only: a bare run of digits is far more often an id.
_PHONE = re.compile(r"(?<![\w+])\+\d(?:[ \-().]{0,2}\d){7,14}(?!\w)")


def _is_card(digits: str) -> bool:
    """The Luhn check, so timestamps and record numbers aren't taken for cards."""
    total = 0
    for index, digit in enumerate(reversed(digits)):
        value = int(digit) * (2 if index % 2 else 1)
        total += value - 9 if value > 9 else value
    return total % 10 == 0


def _card(match: re.Match) -> str:
    digits = re.sub(r"\D", "", match.group(0))
    return REDACTED if _is_card(digits) else match.group(0)


def _looks_secret(value: str) -> bool:
    """Whether a value is plainly a credential rather than a word about one."""
    bare = value.strip("\"'")
    return len(bare) >= 8 and " " not in bare and not bare.isalpha()


def _assignment(match: re.Match, strict: bool) -> str:
    name, separator, value = match.groups()
    if REDACTED in value:
        return match.group(0)
    bare = value.strip("\"'")
    scheme = re.match(r"(?i)(bearer|basic|token)\s+(.*)", bare)
    if bare.lower() in ("none", "null", "undefined", "true", "false", ""):
        return match.group(0)
    if strict and not _looks_secret(scheme.group(2) if scheme else value):
        return match.group(0)
    quote = value[0] if value[0] in "\"'" else ""
    return f"{name}{separator}{quote}{REDACTED}{quote}"


def _credentials(text: str, strict: bool) -> str:
    for needle, pattern in _SHAPES:
        if needle in text:
            text = pattern.sub(REDACTED, text)
    if "://" in text and "@" in text:
        text = _URL_CREDENTIALS.sub(r"\1" + REDACTED + "@", text)
    lowered = text.lower()
    if "bearer" in lowered or "basic" in lowered:
        text = _BEARER.sub(
            lambda m: m.group(0)
            if strict and not _looks_secret(m.group(3))
            else f"{m.group(1)}{m.group(2)}{REDACTED}",
            text,
        )
    if "=" in text:
        text = _QUERY_SECRET.sub(r"\1" + REDACTED, text)
    if "=" in text or ":" in text:
        text = _ASSIGNMENT.sub(lambda m: _assignment(m, strict), text)
    return text


def _as_text(value: object) -> str:
    try:
        return str(value if value is not None else "")[:MAX_INPUT]
    except Exception:  # an object whose __str__ raises
        return REDACTED


def scrub_secrets(text: object) -> str:
    """Credentials and card numbers removed."""
    return _CARD.sub(_card, _credentials(_as_text(text), strict=False))


def scrub(text: object, limit: int | None = None) -> str:
    """For storage and export: also masks email addresses and phone numbers."""
    value = scrub_secrets(text)
    if "@" in value:
        value = _EMAIL.sub(r"\1***@\2", value)
    if "+" in value:
        value = _PHONE.sub(REDACTED, value)
    return value if limit is None else value[:limit]


def for_client(text: object) -> str:
    """For a message a person reads: unchanged unless it holds a credential."""
    return _credentials(_as_text(text), strict=True)


_SECRET_FIELD = re.compile(
    r"(?i)(?:password|passwd|passphrase|pwd|secret|token|authorization|api[_\-]?key|apikey|credentials?|cookie"
    r"|private[_\-]?key|secret[_\-]?key|access[_\-]?key|cvv|card[_\-]?number)$"
)


def scrub_data(value: object, depth: int = 0) -> object:
    """A structure (a prompt, a reply, metadata) as it may leave this service.
    The value given is never changed."""
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if depth > MAX_DEPTH:
        return REDACTED
    if isinstance(value, str):
        return scrub(value)
    if isinstance(value, dict):
        # An attached image or file: encoded bytes, which text rules would corrupt.
        if value.get("type") == "base64" and "data" in value:
            return {**value, "data": "[binary omitted]"}
        return {
            str(k): REDACTED
            if _SECRET_FIELD.search(str(k)) and isinstance(v, (str, bytes)) and v
            else scrub_data(v, depth + 1)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [scrub_data(v, depth + 1) for v in value]
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        try:
            return scrub_data(dump(), depth + 1)
        except Exception:
            pass
    return scrub(value)


def install_log_redaction() -> None:
    """Every formatted log line, traceback included, with credentials removed,
    whichever handler or library wrote it. Safe to call twice."""
    if getattr(logging.Formatter, "_redacts_secrets", False):
        return
    original = logging.Formatter.format

    def format(self, record):  # noqa: A001 - replaces Formatter.format
        line = original(self, record)
        try:
            return scrub_secrets(line)
        except Exception:
            return "[a log line was withheld: it could not be redacted]"

    logging.Formatter.format = format
    logging.Formatter._redacts_secrets = True
