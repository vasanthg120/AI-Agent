import base64
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from requests import RequestException

from app.integrations.zoho_mail import ZohoMailClient, ZohoMailError, validate_attachment
from app.memory import zoho_mail_store
from app.memory.zoho_mail_store import ZohoAppCredentialsError
from app.observability.redaction import for_client
from app.security import get_current_user

router = APIRouter()

_MAX_SYNC_MESSAGES = 2000
_MAX_HISTORY_MESSAGES = 5000
_MAX_RECIPIENTS = 50


def _connection(user: dict, mailbox: str | None) -> dict | None:
    """The CALLER's own mailbox, from the verified token. Never a user id taken from the request."""
    return zoho_mail_store.get_connection(user.get("sub", ""), mailbox, user.get("organizationId"))


def _client(user: dict, mailbox: str | None = None) -> ZohoMailClient:
    connection = _connection(user, mailbox)
    if not connection:
        raise HTTPException(400, "Zoho Mail is not connected for this user")
    try:
        return ZohoMailClient(connection)
    except ValueError as exc:
        raise HTTPException(409, "This Zoho Mail connection has an unrecognised data centre. Reconnect the mailbox.") from exc


def _fail(exc: Exception, action: str):
    """Surfaces Zoho's refusal honestly (never as success), without echoing credentials."""
    if isinstance(exc, ZohoAppCredentialsError):
        raise HTTPException(503, str(exc)) from exc
    if isinstance(exc, ZohoMailError):
        status = exc.status if exc.status in (400, 401, 403, 404, 413, 429) else 502
        raise HTTPException(status, f"Failed to {action} via Zoho Mail: {for_client(exc.message)}") from exc
    if isinstance(exc, ValueError):
        raise HTTPException(422, for_client(str(exc))) from exc
    if isinstance(exc, RequestException):
        raise HTTPException(502, f"Zoho Mail could not be reached while trying to {action}. Please try again in a minute.") from exc
    raise exc


def _ms(value: str) -> int:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise HTTPException(422, "`since`/`until` must be an ISO 8601 time") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp() * 1000)


def _addresses(client: ZohoMailClient) -> list[str]:
    connection = client.connection
    extra = [d.get("email", "") for d in connection.get("discoveredAccounts") or []]
    return sorted({a.lower() for a in [client.email, *extra] if a})


@router.get("/zoho-mail/status")
def status(user: dict = Depends(get_current_user)):
    connection = _connection(user, None)
    if not connection:
        return {"connected": False}
    return {"connected": True, "email": connection.get("email"), "region": connection.get("region")}


@router.get("/zoho-mail/messages-since")
def messages_since(since: str, mailbox: str | None = None, user: dict = Depends(get_current_user)):
    """Inbound mail since `since` (same connected:false convention and shape as /outlook/messages-since)."""
    if not _connection(user, mailbox):
        return {"connected": False, "emails": []}
    client = _client(user, mailbox)
    try:
        messages, truncated = client.inbox_since(_ms(since), _MAX_SYNC_MESSAGES)
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "read the inbox")
    return {"connected": True, "emails": messages, "truncated": truncated, "mailboxAddresses": _addresses(client)}


@router.get("/zoho-mail/sent-since")
def sent_since(since: str, mailbox: str | None = None, user: dict = Depends(get_current_user)):
    if not _connection(user, mailbox):
        return {"connected": False, "items": []}
    client = _client(user, mailbox)
    try:
        messages, truncated = client.sent_since(_ms(since), _MAX_SYNC_MESSAGES)
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "read sent mail")
    return {"connected": True, "items": messages, "truncated": truncated, "mailboxAddresses": _addresses(client)}


@router.get("/zoho-mail/history")
def history(folder: str, since: str, until: str | None = None, mailbox: str | None = None, user: dict = Depends(get_current_user)):
    if folder not in ("inbox", "sent"):
        raise HTTPException(400, "folder must be 'inbox' or 'sent'")
    if not _connection(user, mailbox):
        return {"connected": False, "messages": [], "truncated": False}
    client = _client(user, mailbox)
    try:
        folder_id = client.folder_id(folder)
        if not folder_id:
            return {"connected": True, "messages": [], "truncated": False, "mailboxAddresses": _addresses(client)}
        raw, truncated = client.list_messages(folder_id, since_ms=_ms(since), until_ms=_ms(until) if until else 0, max_items=_MAX_HISTORY_MESSAGES, sent=folder == "sent")
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "read mail history")
    from app.integrations.zoho_mail import map_message

    return {"connected": True, "messages": [map_message(m) for m in raw], "truncated": truncated, "mailboxAddresses": _addresses(client)}


@router.get("/zoho-mail/search")
def search(q: str, limit: int = 25, mailbox: str | None = None, user: dict = Depends(get_current_user)):
    if not q.strip():
        raise HTTPException(422, "q is required")
    client = _client(user, mailbox)
    try:
        return {"connected": True, "messages": client.search(q.strip()[:200], max(1, min(limit, 100)))}
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "search mail")


@router.get("/zoho-mail/folders")
def folders(mailbox: str | None = None, user: dict = Depends(get_current_user)):
    client = _client(user, mailbox)
    try:
        return {"folders": [{"id": str(f.get("folderId")), "name": f.get("folderName"), "type": f.get("folderType")} for f in client.folders()]}
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "list folders")


@router.get("/zoho-mail/message/{message_id}")
def message(message_id: str, folderId: str | None = None, mailbox: str | None = None, user: dict = Depends(get_current_user)):
    client = _client(user, mailbox)
    try:
        return client.get_message(message_id, folderId, with_body=False)
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "read the message")


@router.get("/zoho-mail/message/{message_id}/body")
def message_body(message_id: str, folderId: str | None = None, mailbox: str | None = None, user: dict = Depends(get_current_user)):
    """Full body, fetched live and never stored (same contract as /outlook/message/{id}/body)."""
    client = _client(user, mailbox)
    try:
        return client.get_message(message_id, folderId, with_body=True)["body"]
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "fetch the message body")


@router.get("/zoho-mail/thread/{thread_id}")
def thread(thread_id: str, mailbox: str | None = None, user: dict = Depends(get_current_user)):
    client = _client(user, mailbox)
    try:
        return {"threadId": thread_id, "messages": client.get_thread(thread_id)}
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "read the conversation")


@router.get("/zoho-mail/message/{message_id}/attachments")
def attachments(message_id: str, folderId: str | None = None, mailbox: str | None = None, user: dict = Depends(get_current_user)):
    client = _client(user, mailbox)
    try:
        return {"attachments": client.list_attachments(message_id, folderId)}
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "list attachments")


@router.get("/zoho-mail/message/{message_id}/attachments/{attachment_id}")
def attachment(message_id: str, attachment_id: str, folderId: str | None = None, mailbox: str | None = None, user: dict = Depends(get_current_user)):
    client = _client(user, mailbox)
    try:
        content, content_type = client.download_attachment(message_id, attachment_id, folderId)
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "download the attachment")
    return {"contentType": content_type, "size": len(content), "contentBase64": base64.b64encode(content).decode()}


class AttachmentIn(BaseModel):
    name: str
    contentBase64: str


class ComposeRequest(BaseModel):
    to: list[str] = Field(min_length=1, max_length=_MAX_RECIPIENTS)
    subject: str = Field(max_length=500)
    body: str = Field(max_length=500_000)
    cc: list[str] = Field(default_factory=list, max_length=_MAX_RECIPIENTS)
    bcc: list[str] = Field(default_factory=list, max_length=_MAX_RECIPIENTS)
    html: bool = False
    attachments: list[AttachmentIn] = Field(default_factory=list, max_length=10)
    mailbox: str | None = None


def _upload(client: ZohoMailClient, items: list[AttachmentIn]) -> list[dict] | None:
    uploaded = []
    for item in items:
        try:
            content = base64.b64decode(item.contentBase64, validate=True)
        except ValueError as exc:
            raise HTTPException(422, f"Attachment {item.name!r} is not valid base64") from exc
        uploaded.append(client.upload_attachment(item.name, content))
    return uploaded or None


def _valid(addresses: list[str]) -> list[str]:
    from app.integrations.zoho_mail import extract_addresses

    out = []
    for raw in addresses:
        found = extract_addresses(raw)
        if len(found) != 1:
            raise HTTPException(422, f"{raw!r} is not a valid email address")
        out.append(found[0])
    return out


# The send routes below, like /outlook/send-reply and /gmail/send-reply, carry no approval gate of their own: they are
# reached only from backend flows after a person approved and confirmed (see backend email-intelligence send()), and the
# agent has no tool that calls them.

@router.post("/zoho-mail/send")
def send(payload: ComposeRequest, user: dict = Depends(get_current_user)):
    client = _client(user, payload.mailbox)
    try:
        result = client.send(_valid(payload.to), payload.subject, payload.body, cc=_valid(payload.cc), bcc=_valid(payload.bcc), html_body=payload.html, attachments=_upload(client, payload.attachments))
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "send the email")
    return {"sent": True, "messageId": str(result.get("messageId", ""))}


@router.post("/zoho-mail/draft")
def draft(payload: ComposeRequest, user: dict = Depends(get_current_user)):
    client = _client(user, payload.mailbox)
    try:
        result = client.save_draft(_valid(payload.to), payload.subject, payload.body, cc=_valid(payload.cc), bcc=_valid(payload.bcc), html_body=payload.html, attachments=_upload(client, payload.attachments))
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "save the draft")
    return {"saved": True, "messageId": str(result.get("messageId", ""))}


class SendReplyRequest(BaseModel):
    messageId: str
    comment: str = Field(max_length=500_000)
    folderId: str | None = None
    replyAll: bool = False
    html: bool = False
    mailbox: str | None = None


@router.post("/zoho-mail/send-reply")
def send_reply(payload: SendReplyRequest, user: dict = Depends(get_current_user)):
    """Same contract as /outlook/send-reply: a real reply to the original sender of `messageId`."""
    client = _client(user, payload.mailbox)
    try:
        result = client.reply(payload.messageId, payload.comment, folder_id=payload.folderId, reply_all=payload.replyAll, html_body=payload.html)
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "send reply")
    return {"sent": True, "replyTo": result.get("replyTo", [])}


class ForwardRequest(BaseModel):
    messageId: str
    to: list[str] = Field(min_length=1, max_length=_MAX_RECIPIENTS)
    comment: str = Field(default="", max_length=100_000)
    cc: list[str] = Field(default_factory=list, max_length=_MAX_RECIPIENTS)
    folderId: str | None = None
    includeAttachments: bool = True
    mailbox: str | None = None


@router.post("/zoho-mail/forward")
def forward(payload: ForwardRequest, user: dict = Depends(get_current_user)):
    client = _client(user, payload.mailbox)
    try:
        result = client.forward(payload.messageId, _valid(payload.to), payload.comment, folder_id=payload.folderId, include_attachments=payload.includeAttachments, cc=_valid(payload.cc) or None)
    except Exception as exc:  # noqa: BLE001
        _fail(exc, "forward the email")
    return {"sent": True, "messageId": str(result.get("messageId", ""))}


__all__ = ["router", "validate_attachment"]
