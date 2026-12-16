"""Provider-neutral mail registry: which mailbox providers exist, which one a user is connected to, and what each can do.

Additive: the Outlook and Gmail routes/tools/stores are untouched and keep working exactly as before. This module only
adds a way to say "reply to this message" without the caller knowing whether the mailbox is Outlook, Gmail or Zoho -
the provider is read from the saved connection (`provider` / which connections collection holds the user's row), and
the provider-specific API logic stays in each provider's own module (ms_graph, google_mail, zoho_mail).
"""

from dataclasses import dataclass, field
from typing import Callable

# Operations a caller may ask a provider for.
READ, SEARCH, REPLY, SEND, FORWARD, DRAFT, ATTACHMENTS, THREAD = (
    "read", "search", "reply", "send", "forward", "draft", "attachments", "thread",
)


@dataclass(frozen=True)
class MailProvider:
    name: str
    label: str
    capabilities: frozenset
    # (user_id, organization_id) -> the user's active, usable connection row, or None.
    connection: Callable[[str, str | None], dict | None]
    # (user_id, organization_id, message_id, comment) -> the address(es) replied to; None when unsupported.
    reply: Callable[[str, str | None, str, str], list[str]] | None = None
    extra: dict = field(default_factory=dict)

    def supports(self, operation: str) -> bool:
        return operation in self.capabilities


_REGISTRY: dict[str, MailProvider] = {}


def register(provider: MailProvider) -> None:
    _REGISTRY[provider.name] = provider


def get(name: str) -> MailProvider | None:
    return _REGISTRY.get((name or "").strip().lower())


def names() -> list[str]:
    return list(_REGISTRY)


def connected(user_id: str, organization_id: str | None = None) -> list[tuple[MailProvider, dict]]:
    """Every provider this user has an active, usable mailbox on - the caller's OWN mailboxes only."""
    found = []
    for provider in _REGISTRY.values():
        row = provider.connection(user_id, organization_id)
        if row:
            found.append((provider, row))
    return found


class ProviderResolutionError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def resolve(user_id: str, organization_id: str | None = None, provider: str | None = None) -> tuple[MailProvider, dict]:
    """The (provider, connection) to act with. An explicit provider must be one the user is connected to; with none
    given, exactly one connected provider is required (ambiguity is an error, never a silent pick)."""
    options = connected(user_id, organization_id)
    if provider:
        wanted = get(provider)
        if wanted is None:
            raise ProviderResolutionError(400, f"Unknown mail provider '{provider}'. Known: {', '.join(names())}.")
        for entry, row in options:
            if entry.name == wanted.name:
                return entry, row
        raise ProviderResolutionError(400, f"{wanted.label} is not connected for this user.")
    if not options:
        raise ProviderResolutionError(400, "No mailbox is connected for this user.")
    if len(options) > 1:
        raise ProviderResolutionError(409, "More than one mailbox provider is connected; say which one to use (" + ", ".join(p.name for p, _ in options) + ").")
    return options[0]


# ---------------------------------------------------------------------------- built-in providers

def _outlook_connection(user_id, organization_id):
    from app.memory import outlook_store

    return outlook_store.get_connection(user_id)


def _outlook_reply(user_id, organization_id, message_id, comment):
    from app.integrations import ms_graph
    from app.memory import outlook_store

    token = outlook_store.get_valid_access_token(user_id)
    if not token:
        raise ProviderResolutionError(400, "Outlook is not connected for this user")
    return ms_graph.reply_to_message(token, message_id, comment) or []


def _gmail_connection(user_id, organization_id):
    from app.memory import gmail_store

    return gmail_store.get_connection(user_id)


def _gmail_reply(user_id, organization_id, message_id, comment):
    from app.integrations import google_mail
    from app.memory import gmail_store

    token = gmail_store.get_valid_access_token(user_id)
    if not token:
        raise ProviderResolutionError(400, "Gmail is not connected for this user")
    google_mail.reply_to_message(token, message_id, comment)
    return []


def _zoho_connection(user_id, organization_id):
    from app.memory import zoho_mail_store

    return zoho_mail_store.get_connection(user_id, organization_id=organization_id)


def _zoho_reply(user_id, organization_id, message_id, comment):
    from app.integrations.zoho_mail import ZohoMailClient
    from app.memory import zoho_mail_store

    connection = zoho_mail_store.get_connection(user_id, organization_id=organization_id)
    if not connection:
        raise ProviderResolutionError(400, "Zoho Mail is not connected for this user")
    return ZohoMailClient(connection).reply(message_id, comment).get("replyTo", [])


# Outlook and Gmail only advertise what their existing routes already do; nothing is claimed that is not there.
register(MailProvider("outlook", "Outlook", frozenset({READ, REPLY, THREAD}), _outlook_connection, _outlook_reply))
register(MailProvider("gmail", "Gmail", frozenset({READ, REPLY}), _gmail_connection, _gmail_reply))
register(MailProvider("zoho", "Zoho Mail", frozenset({READ, SEARCH, REPLY, SEND, FORWARD, DRAFT, ATTACHMENTS, THREAD}), _zoho_connection, _zoho_reply))
