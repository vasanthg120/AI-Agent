from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from requests import HTTPError

from app.integrations import mail_providers
from app.integrations.zoho_mail import ZohoMailError
from app.observability.redaction import for_client
from app.security import get_current_user

router = APIRouter()


@router.get("/mail/connections")
def connections(user: dict = Depends(get_current_user)):
    """Which mail providers the caller has connected, and what each can do. Own mailboxes only."""
    rows = mail_providers.connected(user.get("sub", ""), user.get("organizationId"))
    return {
        "providers": [
            {"provider": p.name, "label": p.label, "email": row.get("email"), "capabilities": sorted(p.capabilities)}
            for p, row in rows
        ]
    }


class ReplyRequest(BaseModel):
    messageId: str
    comment: str
    provider: str | None = None


@router.post("/mail/send-reply")
def send_reply(payload: ReplyRequest, user: dict = Depends(get_current_user)):
    """Replies through whichever provider the saved connection says the mailbox is on. Same trust contract as the
    per-provider send-reply routes: the caller (a backend flow) already enforced approval."""
    try:
        provider, _row = mail_providers.resolve(user.get("sub", ""), user.get("organizationId"), payload.provider)
        if provider.reply is None or not provider.supports(mail_providers.REPLY):
            raise HTTPException(422, f"{provider.label} cannot send replies from here")
        reply_to = provider.reply(user.get("sub", ""), user.get("organizationId"), payload.messageId, payload.comment)
    except mail_providers.ProviderResolutionError as exc:
        raise HTTPException(exc.status, exc.message) from exc
    except ZohoMailError as exc:
        raise HTTPException(exc.status if exc.status in (400, 401, 403, 404, 429) else 502, f"Failed to send reply via Zoho Mail: {for_client(exc.message)}") from exc
    except HTTPError as exc:
        status = exc.response.status_code if exc.response is not None else 502
        raise HTTPException(status, f"Failed to send reply: {for_client(exc.response.text if exc.response is not None else exc)}") from exc
    return {"sent": True, "provider": provider.name, "replyTo": reply_to}
