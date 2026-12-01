"""Workflow persistence (`agent_workflows`).

Every read and write is filtered by organization AND owner, so a guessed id
reaches nothing.

Two writers can never overlap:
* while a run holds the lease, only that run saves the document, and only while
  the lease is still its own. User changes other than "cancel" are refused.
* otherwise a change applies only to the version that was read.

Timestamps are epoch seconds. `expireAt` is the one date, for the retention TTL
index.
"""

import copy
import logging
import time
import uuid
from datetime import datetime, timedelta, timezone

from pymongo import ReturnDocument

from app.agent.autonomy import config
from app.memory.mongo_client import get_db
from app.observability import monitoring

logger = logging.getLogger(__name__)

PLANNING, NEEDS_INPUT, PLANNED, RUNNING = "planning", "needs_input", "planned", "running"
AWAITING_APPROVAL, PAUSED = "awaiting_approval", "paused"
COMPLETED, PARTIALLY_COMPLETED, FAILED = "completed", "partially_completed", "failed"
CANCELLED = "cancelled"
TERMINAL = (COMPLETED, PARTIALLY_COMPLETED, FAILED, CANCELLED)

# Set only by their own operations, never by saving the whole document.
_PROTECTED = ("_id", "organizationId", "userId", "createdAt", "cancelRequested", "version")


class LeaseLost(RuntimeError):
    """This run no longer owns the workflow and must write nothing more."""


class Conflict(RuntimeError):
    """The workflow changed since it was read."""


def _collection():
    return get_db().agent_workflows


def expire_at(retention_days: int) -> datetime:
    return datetime.now(timezone.utc) + timedelta(days=retention_days)


def ensure_indexes() -> None:
    try:
        _collection().create_index([("organizationId", 1), ("userId", 1), ("createdAt", -1)])
        _collection().create_index("expireAt", expireAfterSeconds=0)
    except Exception as exc:  # the type only: a driver message can carry the address
        logger.warning("Could not create workflow indexes: %s", type(exc).__name__)


def new_document(
    *, organization_id: str, user_id: str, conversation_id: str, agent_id: str | None, goal: str,
    retention_days: int,
) -> dict:
    now = time.time()
    return {
        "_id": f"wf-{uuid.uuid4().hex}",
        "organizationId": organization_id,
        "userId": user_id,
        "conversationId": conversation_id,
        "agentId": agent_id,
        "goal": goal,
        "status": PLANNING,
        "statusReason": None,
        "understanding": None,
        "requirements": None,
        "estimate": None,
        "questions": [],
        "clarificationRounds": 0,
        "steps": [],
        "revision": 0,
        "revisions": [],
        "problemSignatures": [],
        "originalActionTools": [],
        "budget": {"limitUsd": 0.0, "spentUsd": 0.0, "tokensUsed": 0, "modelCalls": 0, "activeSeconds": 0.0},
        "segments": [],
        "run": None,
        "cancelRequested": False,
        "recovery": [],
        "diagnostics": [],
        "finalResult": "",
        "feedback": None,
        "outcomeRecorded": False,
        "version": 1,
        "createdAt": now,
        "updatedAt": now,
        "expireAt": expire_at(retention_days),
    }


def insert(doc: dict) -> None:
    _collection().insert_one(copy.deepcopy(doc))
    monitoring.workflow_saved(doc)


def _owned(organization_id: str, user_id: str, workflow_id: str) -> dict:
    if not (organization_id and user_id and isinstance(workflow_id, str)):
        raise ValueError("organization, user and workflow are all required")
    return {"_id": workflow_id, "organizationId": organization_id, "userId": user_id}


def get(organization_id: str, user_id: str, workflow_id: str) -> dict | None:
    return _collection().find_one(_owned(organization_id, user_id, workflow_id))


def find_in_organization(organization_id: str, workflow_id: str) -> dict | None:
    """Without the owner filter: only for the owner/admin diagnostics view,
    which returns no goal, result or action content."""
    if not (organization_id and isinstance(workflow_id, str)):
        return None
    return _collection().find_one({"_id": workflow_id, "organizationId": organization_id})


def delete(organization_id: str, user_id: str, workflow_id: str) -> None:
    _collection().delete_many(_owned(organization_id, user_id, workflow_id))


def list_for(organization_id: str, user_id: str, limit: int = 30) -> list[dict]:
    if not (organization_id and user_id):
        return []
    cursor = _collection().find({"organizationId": organization_id, "userId": user_id})
    return list(cursor.sort("createdAt", -1).limit(limit))


def running_count(organization_id: str) -> int:
    return _collection().count_documents(
        {"organizationId": organization_id, "status": RUNNING, "run.leaseExpiresAt": {"$gte": time.time()}}
    )


def _body(doc: dict) -> dict:
    return {k: v for k, v in doc.items() if k not in _PROTECTED}


def _save(doc: dict, query: dict) -> bool:
    doc["updatedAt"] = time.time()
    result = _collection().update_one(query, {"$set": copy.deepcopy(_body(doc)), "$inc": {"version": 1}})
    if result.matched_count != 1:
        return False
    doc["version"] += 1
    monitoring.workflow_saved(doc)
    return True


def save_run(doc: dict, run_id: str) -> None:
    """A checkpoint by the run that holds the lease."""
    if doc.get("run"):
        # The copy in memory has the expiry from when it was claimed; saving that
        # would undo the heartbeat's renewals.
        doc["run"] = {**doc["run"], "leaseExpiresAt": time.time() + config.LEASE_SECONDS}
    query = _owned(doc["organizationId"], doc["userId"], doc["_id"])
    if not _save(doc, {**query, "run.id": run_id}):
        raise LeaseLost(doc["_id"])


def save_change(doc: dict) -> None:
    """A change made outside a run, only to the version that was read."""
    query = _owned(doc["organizationId"], doc["userId"], doc["_id"])
    if not _save(doc, {**query, "version": doc["version"]}):
        raise Conflict("the workflow changed; reload it and try again")


def claim(doc: dict, from_statuses: tuple[str, ...], run_id: str) -> dict:
    """Takes the run lease. Only one caller can: the status and version must
    still be what it read."""
    query = {
        **_owned(doc["organizationId"], doc["userId"], doc["_id"]),
        "version": doc["version"], "status": {"$in": list(from_statuses)},
    }
    claimed = _collection().find_one_and_update(
        query,
        {
            "$set": {
                "status": RUNNING, "statusReason": None, "cancelRequested": False,
                "run": {"id": run_id, "leaseExpiresAt": time.time() + config.LEASE_SECONDS},
                "updatedAt": time.time(),
            },
            "$inc": {"version": 1},
        },
        return_document=ReturnDocument.AFTER,
    )
    if claimed is None:
        raise Conflict("this workflow is already running or can't be started from its current state")
    monitoring.workflow_saved(claimed)
    return claimed


def heartbeat(organization_id: str, user_id: str, workflow_id: str, run_id: str) -> dict | None:
    """Extends the lease. None: it isn't this run's any more."""
    return _collection().find_one_and_update(
        {**_owned(organization_id, user_id, workflow_id), "run.id": run_id},
        {"$set": {"run.leaseExpiresAt": time.time() + config.LEASE_SECONDS}},
        return_document=ReturnDocument.AFTER,
    )


def cancel_requested(organization_id: str, user_id: str, workflow_id: str) -> bool:
    doc = get(organization_id, user_id, workflow_id)
    return bool(doc and doc.get("cancelRequested"))


def request_cancel(organization_id: str, user_id: str, workflow_id: str) -> bool:
    result = _collection().update_one(
        {**_owned(organization_id, user_id, workflow_id), "status": RUNNING},
        {"$set": {"cancelRequested": True}},
    )
    return result.matched_count == 1


def take_over_stale(doc: dict, run_id: str) -> bool:
    """True when this caller now owns a run whose process stopped renewing it."""
    result = _collection().update_one(
        {
            **_owned(doc["organizationId"], doc["userId"], doc["_id"]),
            "run.id": (doc.get("run") or {}).get("id"), "run.leaseExpiresAt": {"$lt": time.time()},
        },
        {"$set": {"run": {"id": run_id, "leaseExpiresAt": time.time() + config.LEASE_SECONDS}}, "$inc": {"version": 1}},
    )
    if result.matched_count != 1:
        return False
    doc["version"] += 1
    doc["run"] = {"id": run_id}
    return True
