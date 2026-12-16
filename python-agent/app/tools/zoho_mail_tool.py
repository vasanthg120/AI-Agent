from datetime import datetime, timedelta, timezone

import requests

from app.integrations.zoho_mail import ZohoMailClient, ZohoMailError
from app.memory import zoho_mail_store

SPEC = {
    "name": "zoho_mail_lookup",
    "description": (
        "Read the signed-in user's own Zoho Mail mailbox: recent inbox mail, search, a single message, a whole "
        "conversation, or a message's attachment list. Read-only - it never sends, replies or changes anything."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "action": {"type": "string", "enum": ["recent", "search", "read", "thread", "attachments"], "description": "What to do. Defaults to recent."},
            "query": {"type": "string", "description": "Search text (action=search)."},
            "message_id": {"type": "string", "description": "A message id from an earlier result (action=read or attachments)."},
            "thread_id": {"type": "string", "description": "A conversationId from an earlier result (action=thread)."},
            "days": {"type": "integer", "description": "How many days back for action=recent (default 7, max 30)."},
            "limit": {"type": "integer", "description": "Most messages to return (default 10, max 25)."},
        },
        "required": [],
    },
}

_BODY_CHARS = 4000


def _short(message: dict) -> dict:
    return {
        "id": message["id"], "folderId": message["folderId"], "conversationId": message["conversationId"],
        "from": message["from"], "to": message["to"], "subject": message["subject"],
        "received": message["receivedAt"], "preview": message["preview"][:300], "unread": not message["isRead"],
        "hasAttachment": message["hasAttachment"],
    }


def run(tool_input: dict, context: dict) -> str:
    user_id = context.get("user_id", "")
    # The mailbox is always the CALLER's own (user and organization come from the verified context, never from the model).
    if not zoho_mail_store.app_configured():
        return "Zoho Mail isn't set up on this server yet. Ask your administrator to configure it."
    connection = zoho_mail_store.get_connection(user_id, organization_id=context.get("organization_id"))
    if not connection:
        return "This user hasn't connected Zoho Mail yet. Ask them to click 'Connect' on the Zoho Mail card in Integrations."

    action = tool_input.get("action") or "recent"
    limit = max(1, min(int(tool_input.get("limit") or 10), 25))
    try:
        client = ZohoMailClient(connection)
        if action == "recent":
            days = max(1, min(int(tool_input.get("days") or 7), 30))
            since = int((datetime.now(timezone.utc) - timedelta(days=days)).timestamp() * 1000)
            messages, _ = client.inbox_since(since, max_items=limit)
            return str([_short(m) for m in messages[:limit]]) if messages else "No emails found."
        if action == "search":
            query = str(tool_input.get("query") or "").strip()
            if not query:
                return "Give a query to search Zoho Mail for."
            found = client.search(query[:200], limit)
            return str([_short(m) for m in found]) if found else "No emails matched."
        if action == "read":
            message_id = str(tool_input.get("message_id") or "").strip()
            if not message_id:
                return "Give the message_id to read."
            message = client.get_message(message_id)
            body = (message.get("body") or {}).get("content", "")
            return str({**_short(message), "cc": message["cc"], "body_html": body[:_BODY_CHARS], "truncated": len(body) > _BODY_CHARS})
        if action == "thread":
            thread_id = str(tool_input.get("thread_id") or "").strip()
            if not thread_id:
                return "Give the thread_id (conversationId) to read."
            thread = client.get_thread(thread_id)
            return str([_short(m) | {"direction": m.get("direction")} for m in thread]) if thread else "No conversation found."
        if action == "attachments":
            message_id = str(tool_input.get("message_id") or "").strip()
            if not message_id:
                return "Give the message_id whose attachments to list."
            return str(client.list_attachments(message_id)) or "No attachments."
        return f"Unknown action {action!r}."
    except ZohoMailError as exc:
        return f"Zoho Mail request failed ({exc.status}): {exc.message}"
    except zoho_mail_store.ZohoAppCredentialsError as exc:
        return str(exc)
    except (requests.RequestException, ValueError) as exc:
        return f"Zoho Mail request failed: {exc}"
