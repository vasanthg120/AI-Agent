"""The governance audit trail (6.5): `agent_audit_events`, one hash chain per
organization.

Each record carries the hash of the one before it and an HMAC of itself, so a
changed, removed or inserted record is found by verification (NestJS
GET /agent-governance/audit/verify). This is tamper-EVIDENT, not tamper-proof:
someone who can write to the database and also holds the HMAC key can rewrite
the chain.

`_id` is "<org>:<seq>", so two writers can't both take a position.

backend/src/agent-governance/audit-trail.service.ts writes the same chain. The
hashed form must match byte for byte: only strings, one integer (seq) and a
flat map of strings, keys sorted, no spaces. Both sides test
tests/fixtures/governance_audit_contract.json.
"""

import hashlib
import hmac
import json
import logging
import random
import threading
import time
from datetime import datetime, timezone

from pymongo.errors import DuplicateKeyError

from app.agent.governance import config, redaction
from app.memory.mongo_client import get_db

logger = logging.getLogger(__name__)

FIELDS = (
    "organizationId", "eventType", "occurredAt", "actorUserId", "correlationId", "parentExecutionId",
    "executionId", "agentId", "specialistId", "tool", "capability", "category", "outcome", "reason",
)
_MAX_ATTEMPTS = 40
_MAX_DETAILS = 20
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


class AuditUnavailable(RuntimeError):
    pass


def canonical(record: dict) -> str:
    body = {name: record[name] for name in FIELDS}
    body["seq"] = record["seq"]
    body["details"] = record["details"]
    body["prevHash"] = record["prevHash"]
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sign(text: str) -> str:
    return hmac.new(config.audit_key(), text.encode("utf-8", "replace"), hashlib.sha256).hexdigest()


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _clean(text: str) -> str:
    # A lone surrogate would be encoded differently by the two services.
    return text.encode("utf-8", "replace").decode("utf-8")


def build(organization_id: str, event_type: str, *, details: dict | None = None, **fields) -> dict:
    """The record without its position in the chain. Text is redacted here, so
    nothing reaches storage unredacted."""
    unknown = set(fields) - set(FIELDS)
    if unknown:
        raise ValueError(f"unknown audit fields: {sorted(unknown)}")
    record = {name: "" for name in FIELDS}
    record.update({
        "organizationId": organization_id, "eventType": event_type, "occurredAt": now_iso(),
    })
    for name, value in fields.items():
        text = "" if value is None else str(value)
        record[name] = _clean(redaction.for_log(text) if name == "reason" else text[:200])
    record["details"] = {
        str(key)[:60]: _clean(redaction.for_log(value))
        for key, value in list((details or {}).items())[:_MAX_DETAILS]
        if value not in (None, "")
    }
    return record


def _lock_for(organization_id: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(organization_id, threading.Lock())


def _last_position(db, organization_id: str) -> tuple[int, str]:
    """The newest known position: the newest record, or the head or retention
    checkpoint when records after it are gone (so a removal leaves a gap that
    verification reports)."""
    best = (0, "")
    newest = list(db.agent_audit_events.find({"organizationId": organization_id}).sort("seq", -1).limit(1))
    if newest:
        best = (newest[0]["seq"], newest[0]["hash"])
    for collection in (db.agent_audit_heads, db.agent_audit_checkpoints):
        marker = collection.find_one({"_id": organization_id})
        if marker and marker["seq"] > best[0]:
            best = (marker["seq"], marker["hash"])
    return best


def _advance_head(db, organization_id: str, seq: int, digest: str) -> None:
    update = {"$set": {"seq": seq, "hash": digest, "signature": sign(f"head:{organization_id}:{seq}:{digest}")}}
    if db.agent_audit_heads.update_one({"_id": organization_id, "seq": {"$lt": seq}}, update).matched_count:
        return
    if db.agent_audit_heads.find_one({"_id": organization_id}) is None:
        try:
            db.agent_audit_heads.insert_one({"_id": organization_id, **update["$set"]})
        except DuplicateKeyError:
            db.agent_audit_heads.update_one({"_id": organization_id, "seq": {"$lt": seq}}, update)


def append(record: dict) -> dict:
    """Adds one record to its organization's chain. Raises AuditUnavailable."""
    organization_id = record["organizationId"]
    try:
        db = get_db()
        with _lock_for(organization_id):
            for attempt in range(_MAX_ATTEMPTS):
                last_seq, last_hash = _last_position(db, organization_id)
                document = {**record, "seq": last_seq + 1, "prevHash": last_hash}
                document["hash"] = sign(canonical(document))
                document["_id"] = f"{organization_id}:{document['seq']}"
                try:
                    db.agent_audit_events.insert_one(dict(document))
                except DuplicateKeyError:  # another process took the position
                    time.sleep(random.random() * 0.002 * (attempt + 1))
                    continue
                try:
                    _advance_head(db, organization_id, document["seq"], document["hash"])
                except Exception as exc:  # the record itself is stored
                    logger.warning("The audit head couldn't be updated: %s", type(exc).__name__)
                return document
    except Exception as exc:
        raise AuditUnavailable(type(exc).__name__) from exc
    raise AuditUnavailable("too much contention")


def record(organization_id: str, event_type: str, **fields) -> bool:
    """Writes an event without ever failing the work it describes. False when it
    couldn't be written. Use `require` where an unrecorded action must not run."""
    try:
        require(organization_id, event_type, **fields)
        return True
    except AuditUnavailable as exc:
        logger.error("An audit event couldn't be written: type=%s error=%s", event_type, exc)
        return False


def require(organization_id: str, event_type: str, **fields) -> dict:
    try:
        built = build(organization_id, event_type, **fields)
    except Exception as exc:
        raise AuditUnavailable(type(exc).__name__) from exc
    return append(built)


def ensure_indexes() -> None:
    try:
        events = get_db().agent_audit_events
        events.create_index([("organizationId", 1), ("seq", -1)])
        events.create_index([("organizationId", 1), ("occurredAt", -1)])
        events.create_index([("organizationId", 1), ("correlationId", 1)])
    except Exception as exc:
        logger.warning("Could not create audit indexes: %s", type(exc).__name__)
