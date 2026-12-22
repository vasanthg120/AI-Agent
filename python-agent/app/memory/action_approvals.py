"""Server-side record behind the platform's outbound-action approval
(app.tools.outbound_gate).

The same rule app.memory.zapier_approvals applies to Zapier writes, for every
AI action that leaves the platform: `confirmed=true` is written by the model,
so on its own it proves nothing. An action runs only when this organization's
user was shown a preview of the same action with the same inputs, in this
conversation, during an EARLIER turn (a different request_id: the person has
sent a message since). Each preview approves one run.

Fails closed: without a full identity (organization, user, conversation and
request id) or without MongoDB, nothing is approved.
"""

import hashlib
import json
from datetime import datetime, timedelta, timezone

from app.memory.mongo_client import get_db

TTL = timedelta(minutes=30)
_IDENTITY = ("organization_id", "user_id", "conversation_id")


def _collection():
    return get_db().ai_action_approvals


def _scope(context: dict, tool_name: str) -> dict | None:
    if not all(context.get(key) for key in (*_IDENTITY, "request_id")):
        return None
    return {**{key: str(context[key]) for key in _IDENTITY}, "tool_name": tool_name}


def _key(scope: dict, arguments: dict) -> str:
    canonical = json.dumps([scope, arguments], sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def record_preview(context: dict, tool_name: str, arguments: dict) -> bool:
    """Remembers that the person is being shown these exact inputs now. False
    when there is no full identity to bind it to (nothing can be approved)."""
    scope = _scope(context, tool_name)
    if scope is None:
        return False
    now = datetime.now(timezone.utc)
    collection = _collection()
    collection.delete_many({"expiresAt": {"$lte": now}})
    # $setOnInsert: previewing the same thing again must not move it into the
    # current turn and so cancel an approval the person has just given.
    collection.update_one(
        {"_id": _key(scope, arguments)},
        {
            "$setOnInsert": {
                **scope,
                "arguments": arguments,
                "request_id": str(context["request_id"]),
                "createdAt": now,
                "expiresAt": now + TTL,
            }
        },
        upsert=True,
    )
    return True


def _approved_filter(context: dict, tool_name: str, arguments: dict) -> dict | None:
    scope = _scope(context, tool_name)
    if scope is None:
        return None
    return {
        "_id": _key(scope, arguments),
        "request_id": {"$ne": str(context["request_id"])},
        "expiresAt": {"$gt": datetime.now(timezone.utc)},
    }


def is_approved(context: dict, tool_name: str, arguments: dict) -> bool:
    """Whether an earlier-turn preview of these inputs is waiting. Does not use
    it up: see consume()."""
    query = _approved_filter(context, tool_name, arguments)
    return query is not None and _collection().find_one(query) is not None


def consume(context: dict, tool_name: str, arguments: dict) -> bool:
    """True once per earlier-turn preview. Atomic, so parallel identical calls
    can't both use it."""
    query = _approved_filter(context, tool_name, arguments)
    return query is not None and _collection().find_one_and_delete(query) is not None


def earlier_previews(context: dict, tool_name: str) -> list[dict]:
    """Inputs still awaiting approval from earlier turns. Chat history keeps only
    message text, so the model may need these to repeat them exactly."""
    scope = _scope(context, tool_name)
    if scope is None:
        return []
    found = _collection().find(
        {
            **scope,
            "request_id": {"$ne": str(context["request_id"])},
            "expiresAt": {"$gt": datetime.now(timezone.utc)},
        }
    )
    return [doc["arguments"] for doc in found][:5]
