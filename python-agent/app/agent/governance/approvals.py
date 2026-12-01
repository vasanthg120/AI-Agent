"""Central approval requests (6.2): `agent_approvals`.

This service opens requests and CONSUMES approvals. People decide them through
the NestJS backend (backend/src/agent-governance). Nothing a browser or a model
says counts as an approval: only the stored record does, read at the moment of
execution.

An approval is bound to the organization, the person who asked, the tool, a hash
of the exact input and, for a workflow, the step. It works once: consuming it is
a single atomic update from "approved". After that, everything is checked again:
the approver's account and role as they are now, and the rules as they are now.

pending -> approved -> consumed | invalidated
pending -> rejected | changes_requested | cancelled | expired

`open` is true while a request can still lead to an execution. A unique index on
`dedupeKey` over open requests prevents duplicates.
"""

import hashlib
import json
import logging
import time
import uuid
from datetime import datetime, timedelta, timezone

from bson import ObjectId
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError

from app.agent.governance import audit, config, redaction
from app.memory.mongo_client import get_db

logger = logging.getLogger(__name__)

PENDING, APPROVED, REJECTED = "pending", "approved", "rejected"
CHANGES_REQUESTED, CANCELLED, EXPIRED = "changes_requested", "cancelled", "expired"
CONSUMED, INVALIDATED = "consumed", "invalidated"
_REFUSED = (REJECTED, CHANGES_REQUESTED)


def _collection():
    return get_db().agent_approvals


def now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def ensure_indexes() -> None:
    try:
        _collection().create_index(
            "dedupeKey", unique=True, partialFilterExpression={"open": True}, name="open_request_dedupe"
        )
        _collection().create_index([("organizationId", 1), ("status", 1), ("createdAt", -1)])
        _collection().create_index([("organizationId", 1), ("requestedBy", 1), ("createdAt", -1)])
    except Exception as exc:
        logger.warning("Could not create approval indexes: %s", type(exc).__name__)


def payload_hash(tool: str, payload: dict) -> str:
    """The exact input. `confirmed` is the tool's own flag, not part of what is
    approved."""
    body = {k: v for k, v in payload.items() if k != "confirmed"}
    text = json.dumps([tool, body], sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()


def dedupe_key(organization_id: str, user_id: str, tool: str, digest: str, workflow_id: str, step_id: str) -> str:
    text = json.dumps([organization_id, user_id, tool, digest, workflow_id, step_id])
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _expire_stale(organization_id: str, key: str) -> None:
    _collection().update_many(
        {"organizationId": organization_id, "dedupeKey": key, "open": True, "expiresAt": {"$lte": now()}},
        {"$set": {"status": EXPIRED, "open": False}},
    )


def _open_one(organization_id: str, key: str) -> dict | None:
    return _collection().find_one({"organizationId": organization_id, "dedupeKey": key, "open": True})


def _recently_refused(organization_id: str, key: str) -> dict | None:
    since = now() - timedelta(seconds=config.REJECTION_HOLD_SECONDS)
    rows = list(_collection().find(
        {
            "organizationId": organization_id, "dedupeKey": key, "status": {"$in": list(_REFUSED)},
            "decidedAt": {"$gte": since},
        }
    ).sort("decidedAt", -1).limit(1))
    return rows[0] if rows else None


def open_request(
    *, organization_id: str, requested_by: str, tool: str, payload: dict, requirement: dict,
    workflow_id: str = "", step_id: str = "", correlation_id: str = "", agent_id: str = "",
) -> dict:
    """The open request for exactly this action, creating it if there is none.
    One refused in the last day is returned instead of being asked again."""
    digest = payload_hash(tool, payload)
    key = dedupe_key(organization_id, requested_by, tool, digest, workflow_id, step_id)
    ensure_indexes()
    _expire_stale(organization_id, key)
    existing = _open_one(organization_id, key) or _recently_refused(organization_id, key)
    if existing is not None:
        return existing
    created = now()
    document = {
        "_id": f"apr-{uuid.uuid4().hex}",
        "organizationId": organization_id,
        "requestedBy": requested_by,
        "tool": tool,
        "category": requirement["category"],
        "approverLevel": requirement["approverLevel"],
        "allowSelfApproval": requirement["allowSelfApproval"],
        "payload": redaction.payload_for_review({k: v for k, v in payload.items() if k != "confirmed"}),
        "payloadHash": digest,
        "dedupeKey": key,
        "workflowId": workflow_id,
        "stepId": step_id,
        "correlationId": correlation_id,
        "agentId": agent_id,
        "status": PENDING,
        "open": True,
        "createdAt": created,
        "expiresAt": created + timedelta(hours=requirement["expiresInHours"]),
        "decidedBy": None,
        "decidedAt": None,
        "comment": "",
        "consumedAt": None,
        "consumedBy": None,
    }
    try:
        _collection().insert_one(dict(document))
    except DuplicateKeyError:  # someone opened it between the look and the insert
        winner = _open_one(organization_id, key)
        if winner is not None:
            return winner
        raise
    audit.record(
        organization_id, "approval_requested", actorUserId=requested_by, correlationId=correlation_id,
        agentId=agent_id, tool=tool, category=requirement["category"], outcome=PENDING,
        executionId=step_id, parentExecutionId=workflow_id,
        details={"approvalId": document["_id"], "approverLevel": requirement["approverLevel"]},
    )
    return document


def find(
    organization_id: str, requested_by: str, tool: str, payload: dict, *, workflow_id: str = "", step_id: str = "",
) -> dict | None:
    """The open request for this exact action, if any."""
    key = dedupe_key(organization_id, requested_by, tool, payload_hash(tool, payload), workflow_id, step_id)
    _expire_stale(organization_id, key)
    return _open_one(organization_id, key)


def approver_problem(record: dict, requirement: dict) -> str | None:
    """Why the recorded decision doesn't count now, else None."""
    approver = record.get("decidedBy") or ""
    if not ObjectId.is_valid(approver):
        return "no approver is recorded"
    user = get_db().users.find_one({"_id": ObjectId(approver)}, {"roles": 1, "organizationId": 1, "active": 1})
    if not user or str(user.get("organizationId") or "") != record["organizationId"] or user.get("active") is False:
        return "the approver's account can no longer approve"
    roles = set(user.get("roles") or ())
    allowed = {"owner", "admin"} | ({"manager"} if requirement["approverLevel"] == "manager" else set())
    if not roles & allowed:
        return "the approver no longer has the required role"
    if approver == record["requestedBy"] and not requirement["allowSelfApproval"]:
        return "people can't approve their own requests"
    return None


def consume(
    *, organization_id: str, requested_by: str, tool: str, payload: dict, requirement: dict,
    execution_ref: str, workflow_id: str = "", step_id: str = "",
) -> tuple[dict | None, str]:
    """(the approval, "") when this execution may go ahead, once. Otherwise
    (None, why)."""
    key = dedupe_key(
        organization_id, requested_by, tool, payload_hash(tool, payload), workflow_id, step_id
    )
    claimed = _collection().find_one_and_update(
        {
            "organizationId": organization_id, "dedupeKey": key, "status": APPROVED, "open": True,
            "expiresAt": {"$gt": now()},
        },
        {"$set": {"status": CONSUMED, "open": False, "consumedAt": now(), "consumedBy": execution_ref}},
        return_document=ReturnDocument.AFTER,
    )
    if claimed is None:
        _expire_stale(organization_id, key)
        return None, "no unused approval exists for this exact action"
    problem = approver_problem(claimed, requirement)
    if problem is not None:
        _collection().update_one(
            {"_id": claimed["_id"], "organizationId": organization_id},
            {"$set": {"status": INVALIDATED, "comment": problem}},
        )
        audit.record(
            organization_id, "approval_invalidated", actorUserId=requested_by, tool=tool, outcome=INVALIDATED,
            reason=problem, details={"approvalId": claimed["_id"]},
        )
        return None, problem
    audit.record(
        organization_id, "approval_consumed", actorUserId=requested_by, tool=tool, outcome=CONSUMED,
        correlationId=claimed.get("correlationId", ""), executionId=step_id, parentExecutionId=workflow_id,
        category=claimed.get("category", ""),
        details={"approvalId": claimed["_id"], "approvedBy": claimed["decidedBy"]},
    )
    return claimed, ""


def verify_consumed(
    organization_id: str, approval_id: str, execution_ref: str, tool: str, payload: dict,
) -> bool:
    """That this approval was consumed by this very execution, a moment ago, for
    exactly this input."""
    record = _collection().find_one({"_id": approval_id, "organizationId": organization_id})
    return bool(
        record and record["status"] == CONSUMED and record["consumedBy"] == execution_ref
        and record["tool"] == tool and record["payloadHash"] == payload_hash(tool, payload)
        and time.time() - _aware(record["consumedAt"]).timestamp() < 600
    )
