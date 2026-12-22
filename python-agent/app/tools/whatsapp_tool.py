import logging

import requests

from app.config import settings
from app.service_token import mint_service_token

logger = logging.getLogger(__name__)

SPEC = {
    "name": "send_whatsapp_message",
    "description": (
        "Send a WhatsApp message to a phone number from the organization's own connected WhatsApp Business number. "
        "Free-form text is only allowed within 24 hours of the contact's last message; otherwise WhatsApp refuses it."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "to": {"type": "string", "description": "Recipient phone number, E.164 format."},
            "message": {"type": "string", "description": "Message body to send."},
            "phone_number_id": {
                "type": "string",
                "description": "Optional. Which connected WhatsApp number to send from, when the organization has several.",
            },
        },
        "required": ["to", "message"],
    },
}

_TIMEOUT = 15


def _backend_error(response: requests.Response) -> str:
    """The backend's own plain-language reason (already safe to show), else the status."""
    try:
        body = response.json()
        message = body.get("message")
        if isinstance(message, dict):
            message = message.get("message")
        if isinstance(message, list):
            message = "; ".join(str(m) for m in message)
        if message:
            return str(message)
    except ValueError:
        pass
    return f"HTTP {response.status_code}"


def _send_via_backend(organization_id: str, user_id: str, to: str, message: str, phone_number_id: str | None) -> str | None:
    """Sends through the organization's own Meta connection. The backend takes the organization from the signed service
    token, so this can only ever act for the organization the agent is running for. Returns None when the backend has no
    Meta integration at all (an older deployment), so the caller may fall back."""
    body = {"to": to, "text": message}
    if phone_number_id:
        body["phoneNumberId"] = phone_number_id
    try:
        response = requests.post(
            f"{settings.backend_url.rstrip('/')}/meta/agent/whatsapp/send",
            json=body,
            headers={"Authorization": f"Bearer {mint_service_token(user_id or 'system', organization_id)}"},
            timeout=_TIMEOUT,
        )
    except requests.RequestException as exc:
        return f"Failed to send WhatsApp message: {exc}"
    if response.status_code == 404:
        return None
    if response.status_code == 200:
        return f"WhatsApp message sent to {to}."
    if response.status_code in (400, 403):
        return f"WhatsApp message not sent: {_backend_error(response)}"
    return f"Failed to send WhatsApp message ({_backend_error(response)})."


def _send_legacy(to: str, message: str) -> str:
    url = f"https://graph.facebook.com/v20.0/{settings.whatsapp_phone_number_id}/messages"
    headers = {"Authorization": f"Bearer {settings.whatsapp_access_token}"}
    payload = {
        "messaging_product": "whatsapp",
        "to": to,
        "type": "text",
        "text": {"body": message},
    }
    try:
        response = requests.post(url, json=payload, headers=headers, timeout=10)
        response.raise_for_status()
        return f"WhatsApp message sent to {to}."
    except requests.RequestException as exc:
        return f"Failed to send WhatsApp message: {exc}"


def run(tool_input: dict, context: dict) -> str:
    to = tool_input.get("to", "")
    message = tool_input.get("message", "")
    organization_id = context.get("organization_id")

    if organization_id:
        result = _send_via_backend(organization_id, context.get("user_id", ""), to, message, tool_input.get("phone_number_id"))
        if result is not None:
            return result

    # Pre-existing single account shared by everyone: only when an operator has explicitly opted in.
    if settings.whatsapp_legacy_global_credentials and settings.whatsapp_access_token and settings.whatsapp_phone_number_id:
        logger.warning("send_whatsapp_message used the legacy global WhatsApp credentials (org=%s)", organization_id)
        return _send_legacy(to, message)

    return (
        "WhatsApp is not connected for this organization, so nothing was sent. "
        "An administrator can connect it under Settings → Integrations → Meta Business."
    )
