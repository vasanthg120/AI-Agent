"""Zoho Mail provider adapter: every call to the Zoho Mail REST API lives here.

Not a Gmail/Graph translation layer: Zoho authorizes with `Authorization: Zoho-oauthtoken <token>`, addresses a mailbox
by its numeric `accountId` (/api/accounts/{accountId}/...), needs the `folderId` for most single-message calls, answers
errors as {"status": {"code": ..}, "data": {"errorCode": ..}}, and lives on a regional host. The host is the one
validated and saved on the mailbox connection at OAuth time (see app.memory.zoho_mail_store.validated_hosts) - there is
no default host in this file.

Messages are mapped to the same dict shape routes/outlook.py returns (id, subject, from, to, cc, receivedAt, preview,
isRead, conversationId, ...) so callers that already understand Outlook/Gmail mail understand these too.
"""

import html
import re
import time
from datetime import datetime, timezone

import requests

from app.memory import zoho_mail_store

PAGE_SIZE = 200  # Zoho's maximum `limit` for message lists.
MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
# Executable / script types are never uploaded or fetched through the agent.
BLOCKED_EXTENSIONS = {
    "exe", "bat", "cmd", "com", "scr", "msi", "msp", "dll", "jar", "js", "jse", "vbs", "vbe", "wsf", "wsh", "ps1", "psm1",
    "lnk", "reg", "hta", "cpl", "apk", "sh", "app", "dmg", "iso",
}
_EMAIL = re.compile(r"[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_RETRY_STATUSES = (429, 502, 503, 504)

# Zoho's folderType values of the system folders.
INBOX, SENT, DRAFTS = "inbox", "sent", "drafts"


class ZohoMailError(Exception):
    """A Zoho Mail API refusal, with Zoho's own status and error code (never the request, never a token)."""

    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def extract_addresses(value: str | None) -> list[str]:
    """Zoho returns address lists as HTML-escaped strings ('&lt;a@b.com&gt;,...'): the bare addresses, lower-cased, in order."""
    found: list[str] = []
    for match in _EMAIL.findall(html.unescape(value or "")):
        address = match.lower()
        if address not in found:
            found.append(address)
    return found


def _iso(value) -> str:
    try:
        ms = float(value)
    except (TypeError, ValueError):
        return ""
    if ms <= 0:
        return ""
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat()


def _epoch_ms(value) -> int:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return 0


def map_message(m: dict) -> dict:
    sender = extract_addresses(m.get("fromAddress"))
    reply_to = extract_addresses(m.get("replyTo"))
    return {
        "id": str(m.get("messageId", "")),
        "folderId": str(m.get("folderId", "")),
        "subject": html.unescape(m.get("subject", "") or ""),
        "from": sender[0] if sender else "",
        "fromName": html.unescape(m.get("sender", "") or ""),
        "to": extract_addresses(m.get("toAddress")),
        "cc": extract_addresses(m.get("ccAddress")),
        "replyTo": reply_to,
        "internetMessageId": m.get("messageIdString", "") or m.get("internetMessageId", "") or "",
        "inReplyTo": "",
        "references": [],
        "receivedAt": _iso(m.get("receivedTime")),
        "sentAt": _iso(m.get("sentDateTime") or m.get("receivedTime")),
        "preview": html.unescape(m.get("summary", "") or ""),
        # Zoho: status "0" = unread, "1" = read.
        "isRead": str(m.get("status", "1")) != "0",
        "importance": "normal",
        "conversationId": str(m.get("threadId", "") or ""),
        "hasAttachment": str(m.get("hasAttachment", "0")) in ("1", "true", "True"),
    }


def validate_attachment(name: str, size: int) -> str:
    """The safe file name, or ValueError. Blocks executable types, path tricks and oversized files."""
    safe = re.sub(r"[\\/\x00-\x1f]", "_", (name or "").strip()).lstrip(".")[:200]
    if not safe:
        raise ValueError("Attachment has no file name")
    extension = safe.rsplit(".", 1)[-1].lower() if "." in safe else ""
    if extension in BLOCKED_EXTENSIONS:
        raise ValueError(f"Attachments of type .{extension} are not allowed")
    if size <= 0:
        raise ValueError("Attachment is empty")
    if size > MAX_ATTACHMENT_BYTES:
        raise ValueError("Attachment is larger than 20 MB")
    return safe


def _error_from(response: requests.Response) -> ZohoMailError:
    try:
        body = response.json()
    except ValueError:
        body = {}
    data = body.get("data") if isinstance(body.get("data"), dict) else {}
    code = data.get("errorCode") or (body.get("status") or {}).get("description") or str(response.status_code)
    message = {
        "INVALID_OAUTHTOKEN": "Zoho rejected the access token.",
        "URL_RULE_NOT_CONFIGURED": "Zoho does not know that API address for this data centre.",
        "EXTRA_KEY_FOUND_IN_JSON": "Zoho rejected an unexpected field in the request.",
    }.get(str(code))
    if response.status_code == 403:
        message = message or "Zoho refused this action: the connection lacks a required permission. Reconnect the mailbox."
    if response.status_code == 429:
        message = "Zoho is rate-limiting this mailbox. Try again shortly."
    return ZohoMailError(response.status_code, str(code), message or f"Zoho Mail request failed ({response.status_code}).")


class ZohoMailClient:
    """One connected mailbox. Built from its connection row; refreshes its own token when Zoho says it expired."""

    def __init__(self, connection: dict, token: str | None = None):
        self.connection = connection
        self.email = str(connection.get("email", "")).lower()
        self.account_id = str(connection["zohoAccountId"])
        _accounts, self.base = zoho_mail_store.validated_hosts(connection)
        self._token = token
        self._folders: dict[str, str] | None = None

    # ------------------------------------------------------------------ transport

    def _auth(self) -> dict:
        if self._token is None:
            self._token = zoho_mail_store.token_for(self.connection)
        if not self._token:
            raise ZohoMailError(401, "NOT_CONNECTED", "Zoho Mail needs to be reconnected.")
        return {"Authorization": f"Zoho-oauthtoken {self._token}"}

    def _request(self, method: str, path: str, *, params: dict | None = None, json: dict | None = None, data: bytes | None = None,
                 headers: dict | None = None, raw: bool = False, timeout: int = 30):
        refreshed = False
        for attempt in range(4):
            try:
                response = requests.request(
                    method, f"{self.base}{path}", params=params, json=json, data=data,
                    headers={**self._auth(), "Accept": "application/json", **(headers or {})}, timeout=timeout,
                )
            except (requests.ConnectionError, requests.Timeout):
                if attempt == 3:
                    raise
                time.sleep(2 * (attempt + 1))
                continue
            if response.status_code == 401 and not refreshed:
                # The clock said the token was still good; Zoho disagrees. Renew once and repeat.
                refreshed = True
                self._token = zoho_mail_store.force_refresh(self.connection)
                if self._token:
                    continue
            if response.status_code in _RETRY_STATUSES and attempt < 3:
                time.sleep(min(float(response.headers.get("Retry-After") or 2 * (attempt + 1)), 20))
                continue
            if response.status_code >= 400:
                raise _error_from(response)
            return response if raw else response.json()
        raise ZohoMailError(503, "UNAVAILABLE", "Zoho Mail did not answer.")

    def _acct(self, suffix: str = "") -> str:
        # Message/folder/attachment ids come from callers (routes, the model) and are placed in the URL path: allow only
        # plain id characters so a crafted id can never climb to, or inject, another Mail API path.
        if not re.fullmatch(r"[A-Za-z0-9_/-]*", suffix) or "//" in suffix:
            raise ValueError("Invalid Zoho Mail identifier")
        return f"/api/accounts/{self.account_id}{suffix}"

    # ------------------------------------------------------------------ accounts and folders

    @staticmethod
    def discover_accounts(mail_base_url: str, access_token: str) -> list[dict]:
        """The Zoho Mail accounts of a freshly authorized sign-in (host must already be allowlisted by the caller)."""
        response = requests.get(f"{mail_base_url}/api/accounts", headers={"Authorization": f"Zoho-oauthtoken {access_token}"}, timeout=15)
        if response.status_code >= 400:
            raise _error_from(response)
        return response.json().get("data") or []

    def folders(self) -> list[dict]:
        return self._request("GET", self._acct("/folders")).get("data") or []

    def folder_id(self, folder_type: str) -> str | None:
        if self._folders is None:
            self._folders = {str(f.get("folderType", "")).lower(): str(f.get("folderId")) for f in self.folders() if f.get("folderId") is not None}
        return self._folders.get(folder_type.lower())

    # ------------------------------------------------------------------ reading

    def list_messages(self, folder_id: str, *, since_ms: int = 0, until_ms: int = 0, max_items: int = 2000, start: int = 1, sent: bool = False) -> tuple[list[dict], bool]:
        """Newest-first, paged (Zoho's start/limit), stopping once a message is older than `since_ms`.
        Returns (raw messages, truncated): truncated is True when `max_items` was reached with more still available."""
        out: list[dict] = []
        position = start
        while True:
            page = self._request(
                "GET", self._acct("/messages/view"),
                params={"folderId": folder_id, "start": position, "limit": PAGE_SIZE, "sortBy": "date", "sortorder": "false", "includeto": "true"},
            ).get("data") or []
            for m in page:
                stamp = _epoch_ms((m.get("sentDateTime") or m.get("receivedTime")) if sent else (m.get("receivedTime") or m.get("sentDateTime")))
                if since_ms and stamp and stamp < since_ms:
                    return out, False
                if until_ms and stamp and stamp >= until_ms:
                    continue
                out.append(m)
                if len(out) >= max_items:
                    return out, len(page) == PAGE_SIZE
            if len(page) < PAGE_SIZE:
                return out, False
            position += len(page)

    def inbox_since(self, since_ms: int, max_items: int = 2000) -> tuple[list[dict], bool]:
        folder = self.folder_id(INBOX)
        if not folder:
            return [], False
        messages, truncated = self.list_messages(folder, since_ms=since_ms, max_items=max_items)
        return [map_message(m) for m in messages], truncated

    def sent_since(self, since_ms: int, max_items: int = 2000) -> tuple[list[dict], bool]:
        folder = self.folder_id(SENT)
        if not folder:
            return [], False
        messages, truncated = self.list_messages(folder, since_ms=since_ms, max_items=max_items, sent=True)
        return [map_message(m) for m in messages], truncated

    def search(self, query: str, limit: int = 25, start: int = 1) -> list[dict]:
        key = query if ":" in query else f"entire:{query}"
        data = self._request("GET", self._acct("/messages/search"), params={"searchKey": key, "start": start, "limit": min(limit, PAGE_SIZE), "includeto": "true"}).get("data") or []
        return [map_message(m) for m in data]

    def _locate(self, message_id: str, folder_id: str | None) -> str:
        """The folder holding a message: the caller's hint, else the first of inbox/sent/drafts that answers."""
        if folder_id:
            return folder_id
        for kind in (INBOX, SENT, DRAFTS):
            candidate = self.folder_id(kind)
            if not candidate:
                continue
            try:
                self._request("GET", self._acct(f"/folders/{candidate}/messages/{message_id}/details"))
                return candidate
            except ZohoMailError as exc:
                if exc.status not in (400, 404):
                    raise
        raise ZohoMailError(404, "NOT_FOUND", "That message was not found in this mailbox.")

    def get_message(self, message_id: str, folder_id: str | None = None, with_body: bool = True) -> dict:
        folder = self._locate(message_id, folder_id)
        details = (self._request("GET", self._acct(f"/folders/{folder}/messages/{message_id}/details")).get("data") or {})
        details.setdefault("folderId", folder)
        details.setdefault("messageId", message_id)
        mapped = map_message(details)
        if with_body:
            body = self._request("GET", self._acct(f"/folders/{folder}/messages/{message_id}/content")).get("data") or {}
            mapped["body"] = {"contentType": "html", "content": body.get("content", "")}
        return mapped

    def get_thread(self, thread_id: str, max_scan: int = 600) -> list[dict]:
        """Every message of a conversation, oldest first. Zoho has no thread endpoint, so the inbox and Sent folders are
        scanned (newest first, capped); a very old thread may be incomplete."""
        found: dict[str, dict] = {}
        for kind, sent in ((INBOX, False), (SENT, True)):
            folder = self.folder_id(kind)
            if not folder:
                continue
            messages, _truncated = self.list_messages(folder, max_items=max_scan, sent=sent)
            for m in messages:
                if str(m.get("threadId", "")) == str(thread_id):
                    mapped = map_message(m)
                    mapped["direction"] = "sent" if sent else "received"
                    found[mapped["id"]] = mapped
        return sorted(found.values(), key=lambda x: x["sentAt"] or x["receivedAt"])

    def list_attachments(self, message_id: str, folder_id: str | None = None) -> list[dict]:
        folder = self._locate(message_id, folder_id)
        info = self._request("GET", self._acct(f"/folders/{folder}/messages/{message_id}/attachmentinfo")).get("data") or {}
        return [
            {"id": str(a.get("attachmentId", "")), "name": a.get("attachmentName", ""), "size": _epoch_ms(a.get("attachmentSize"))}
            for a in (info.get("attachments") or [])
        ]

    def download_attachment(self, message_id: str, attachment_id: str, folder_id: str | None = None) -> tuple[bytes, str]:
        """(bytes, content type). Refuses executable types and anything over the size cap."""
        folder = self._locate(message_id, folder_id)
        known = {a["id"]: a for a in self.list_attachments(message_id, folder)}
        meta = known.get(str(attachment_id))
        if not meta:
            raise ZohoMailError(404, "NOT_FOUND", "That attachment was not found on this message.")
        validate_attachment(meta["name"], meta["size"] or 1)
        response = self._request("GET", self._acct(f"/folders/{folder}/messages/{message_id}/attachments/{attachment_id}"), raw=True, timeout=60)
        content = response.content
        if len(content) > MAX_ATTACHMENT_BYTES:
            raise ZohoMailError(413, "TOO_LARGE", "Attachment is larger than 20 MB")
        return content, response.headers.get("Content-Type", "application/octet-stream")

    # ------------------------------------------------------------------ writing

    def upload_attachment(self, name: str, content: bytes) -> dict:
        safe = validate_attachment(name, len(content))
        data = self._request(
            "POST", self._acct("/messages/attachments"), params={"fileName": safe}, data=content,
            headers={"Content-Type": "application/octet-stream"}, timeout=120,
        ).get("data")
        item = data[0] if isinstance(data, list) and data else data or {}
        return {"storeName": item.get("storeName"), "attachmentPath": item.get("attachmentPath"), "attachmentName": item.get("attachmentName", safe)}

    def _compose(self, to: list[str], subject: str, content: str, cc: list[str] | None, bcc: list[str] | None, html_body: bool, attachments: list[dict] | None) -> dict:
        if not to:
            raise ValueError("At least one recipient is required")
        body: dict = {
            "fromAddress": self.email,
            "toAddress": ",".join(to),
            "subject": subject,
            "content": content,
            "mailFormat": "html" if html_body else "plaintext",
        }
        if cc:
            body["ccAddress"] = ",".join(cc)
        if bcc:
            body["bccAddress"] = ",".join(bcc)
        if attachments:
            body["attachments"] = attachments
        return body

    def send(self, to: list[str], subject: str, content: str, *, cc: list[str] | None = None, bcc: list[str] | None = None,
             html_body: bool = False, attachments: list[dict] | None = None) -> dict:
        body = self._compose(to, subject, content, cc, bcc, html_body, attachments)
        return self._request("POST", self._acct("/messages"), json=body).get("data") or {}

    def save_draft(self, to: list[str], subject: str, content: str, *, cc: list[str] | None = None, bcc: list[str] | None = None,
                   html_body: bool = False, attachments: list[dict] | None = None) -> dict:
        body = self._compose(to, subject, content, cc, bcc, html_body, attachments)
        body["mode"] = "draft"
        return self._request("POST", self._acct("/messages"), json=body).get("data") or {}

    def reply(self, message_id: str, content: str, *, folder_id: str | None = None, reply_all: bool = False, html_body: bool = False,
              attachments: list[dict] | None = None) -> dict:
        """Replies to the message's Reply-To (else its sender); reply_all also copies the other recipients (never ourselves)."""
        original = self.get_message(message_id, folder_id, with_body=False)
        recipients = original["replyTo"] or ([original["from"]] if original["from"] else [])
        if not recipients:
            raise ValueError("The original message has no sender to reply to")
        cc = [a for a in original["to"] + original["cc"] if a != self.email and a not in recipients] if reply_all else None
        subject = original["subject"] if original["subject"].lower().startswith("re:") else f"Re: {original['subject']}"
        body = self._compose(recipients, subject, content, cc, None, html_body, attachments)
        body["action"] = "reply"
        data = self._request("POST", self._acct(f"/messages/{message_id}"), json=body).get("data") or {}
        return {"replyTo": recipients, **data}

    def forward(self, message_id: str, to: list[str], comment: str = "", *, folder_id: str | None = None, include_attachments: bool = True,
                cc: list[str] | None = None) -> dict:
        """Sends the original (quoted below `comment`) to new recipients, carrying its attachments (validated, capped)."""
        folder = self._locate(message_id, folder_id)
        original = self.get_message(message_id, folder, with_body=True)
        quoted = (
            f"{html.escape(comment)}<br><br>---------- Forwarded message ----------<br>"
            f"From: {html.escape(original['from'])}<br>Date: {html.escape(original['receivedAt'])}<br>"
            f"Subject: {html.escape(original['subject'])}<br>To: {html.escape(', '.join(original['to']))}<br><br>"
            f"{original.get('body', {}).get('content', '')}"
        )
        attachments: list[dict] = []
        if include_attachments:
            for a in self.list_attachments(message_id, folder):
                content, _type = self.download_attachment(message_id, a["id"], folder)
                attachments.append(self.upload_attachment(a["name"], content))
        subject = original["subject"] if original["subject"].lower().startswith(("fwd:", "fw:")) else f"Fwd: {original['subject']}"
        return self.send(to, subject, quoted, cc=cc, html_body=True, attachments=attachments or None)
