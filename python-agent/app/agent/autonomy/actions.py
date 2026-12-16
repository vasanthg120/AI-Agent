"""Executing an approved write exactly once (Phase 5.2 and 5.4).

No model is involved: the tool is called with the exact input the owner
approved (its hash is checked), plus `confirmed` where the tool needs it.

`workflow_action_ledger` is the idempotency record. Its `_id` is the
organization and a fingerprint of the write, so two runs, two workflows or a
retry after a crash cannot both claim the same one: MongoDB's unique `_id`
decides. A record is claimed BEFORE the call, so a crash in between leaves it
"executing", which is never retried.

An outcome is one of:
  succeeded      the tool's own success reply
  not_performed  the tool refused before writing anything
  unknown        anything else, including a timeout: it may have happened, so it
                 is never repeated without the owner saying to
"""

import hashlib
import json
import logging
import re
import time
from datetime import datetime, timezone
from typing import NamedTuple

from pymongo.errors import DuplicateKeyError

from app.agent.autonomy import config
from app.memory.mongo_client import get_db
from app.observability.guardrails import redact_secrets
from app.tools.registry import execute_tool

logger = logging.getLogger(__name__)

EXECUTING, SUCCEEDED, NOT_PERFORMED, UNKNOWN = "executing", "succeeded", "not_performed", "unknown"
_MAY_HAVE_HAPPENED = (EXECUTING, SUCCEEDED, UNKNOWN)
_MAX_REPEATS = 20


class Outcome(NamedTuple):
    state: str
    retryable: bool  # only ever True with not_performed
    message: str


def _canonical(value: object) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def payload_hash(tool: str, payload: dict) -> str:
    """What an approval is bound to: the exact input."""
    return hashlib.sha256(_canonical([tool, payload]).encode("utf-8")).hexdigest()


def fingerprint(tool: str, payload: dict) -> str:
    """The same business action, however it is spaced or capitalised."""
    normal = {
        key: " ".join(value.split()).casefold() if isinstance(value, str) else value
        for key, value in payload.items()
        if value not in (None, "")
    }
    return hashlib.sha256(_canonical([tool, normal]).encode("utf-8")).hexdigest()


def _ledger():
    return get_db().workflow_action_ledger


def _recent(record: dict) -> bool:
    return record["updatedAt"] >= time.time() - config.DUPLICATE_WINDOW_SECONDS


def prior_execution(organization_id: str, tool: str, payload: dict) -> dict | None:
    """The same write, done or possibly done by this organization recently."""
    rows = _ledger().find(
        {
            "organizationId": organization_id, "fingerprint": fingerprint(tool, payload),
            "state": {"$in": list(_MAY_HAVE_HAPPENED)},
        }
    )
    return next((r for r in rows if r["state"] == EXECUTING or _recent(r)), None)


def step_record(organization_id: str, workflow_id: str, step_id: str) -> dict | None:
    """The newest record of this step having run or possibly run."""
    rows = list(_ledger().find(
        {
            "organizationId": organization_id, "workflowId": workflow_id, "stepId": step_id,
            "state": {"$in": list(_MAY_HAVE_HAPPENED)},
        }
    ).sort("updatedAt", -1).limit(1))
    return rows[0] if rows else None


def claim(
    organization_id: str, user_id: str, workflow_id: str, step_id: str, tool: str, payload: dict,
    *, allow_repeat: bool,
) -> tuple[str | None, dict | None]:
    """(record id, None) when this caller may execute, else (None, the record
    that stands in the way). `allow_repeat` is the owner's explicit yes to doing
    again what was done, or may have been done. It never overrides a call that
    is still marked as executing."""
    mine = step_record(organization_id, workflow_id, step_id)
    if mine is not None and (mine["state"] == EXECUTING or not allow_repeat):
        return None, mine
    other = prior_execution(organization_id, tool, payload)
    if other is not None and (other["state"] == EXECUTING or not allow_repeat):
        return None, other

    base = f"{organization_id}:{fingerprint(tool, payload)}"
    now = time.time()
    owner = {
        "userId": user_id, "workflowId": workflow_id, "stepId": step_id, "state": EXECUTING,
        "message": "", "updatedAt": now,
    }
    for number in range(_MAX_REPEATS):
        record_id = base if number == 0 else f"{base}:{number}"
        try:
            _ledger().insert_one({
                "_id": record_id, "organizationId": organization_id, "tool": tool,
                "fingerprint": fingerprint(tool, payload), "createdAt": now,
                "createdDate": datetime.now(timezone.utc), **owner,
            })
            return record_id, None
        except DuplicateKeyError:
            existing = _ledger().find_one({"_id": record_id})
        if existing is None:
            continue
        if existing["state"] == NOT_PERFORMED:
            taken = _ledger().find_one_and_update({"_id": record_id, "state": NOT_PERFORMED}, {"$set": owner})
            if taken is not None:
                return record_id, None
            existing = _ledger().find_one({"_id": record_id})
        if existing["state"] == EXECUTING:
            return None, existing
        if _recent(existing) and not allow_repeat:
            return None, existing
    return None, {"state": UNKNOWN, "message": "this action has been repeated too many times", "updatedAt": now}


def finish(record_id: str, state: str, message: str) -> None:
    """If this write fails the record stays "executing", which blocks a repeat."""
    try:
        _ledger().update_one(
            {"_id": record_id}, {"$set": {"state": state, "message": message[:500], "updatedAt": time.time()}}
        )
    except Exception:
        logger.exception("Could not record the outcome of an approved action")


# The tools' own replies (app/tools/crm_write_tool.py, email_tool.py and
# registry.execute_tool). Anything not listed is unknown.
_REFUSED_BY_REGISTRY = ("Unknown tool:", "Invalid input for '")
_CRM_REFUSED = re.compile(
    r"^(No organization context|related_external_id is required|No data source matches)"
    r"|doesn't support creating tasks"
    r"|needs to be reconnected \(its access"
    r"|is missing its instance URL"
    r"|rejected this request \(HTTP 40[13]\)"
    r"|couldn't create the task \(HTTP 4\d\d\)"
)


def interpret(tool: str, output: str) -> Outcome:
    text = redact_secrets(str(output or ""))[:600]
    if text.startswith(f"Tool '{tool}' rate limit exceeded"):
        return Outcome(NOT_PERFORMED, True, text)
    if text.startswith(_REFUSED_BY_REGISTRY) or text.startswith(f"Tool '{tool}' is not permitted"):
        return Outcome(NOT_PERFORMED, False, text)
    if tool == "send_email":
        if text.startswith("Email sent to "):
            return Outcome(SUCCEEDED, False, text)
        if text.startswith("Stub:"):
            return Outcome(NOT_PERFORMED, False, "Email isn't set up on this server, so nothing was sent.")
    elif tool == "crm_create_task":
        if text.startswith("PREVIEW"):
            return Outcome(NOT_PERFORMED, False, "Only a preview was prepared; nothing was created.")
        if text.startswith("Task created in "):
            return Outcome(SUCCEEDED, False, text)
        if _CRM_REFUSED.search(text):
            return Outcome(NOT_PERFORMED, False, text)
    return Outcome(UNKNOWN, False, text)


def execute(tool: str, payload: dict, context: dict) -> Outcome:
    """One call. The caller has claimed the ledger record and re-checked that
    the action is still allowed."""
    arguments = {**payload, "confirmed": True} if tool == "crm_create_task" else dict(payload)
    # The owner approved exactly this input (hash-checked by the caller), which
    # is the person's approval app.tools.outbound_gate asks for.
    from app.tools.outbound_gate import PREAPPROVED_CONTEXT_KEY

    context = {**context, PREAPPROVED_CONTEXT_KEY: "autonomy_owner_approval"}
    try:
        # Not cached_execute_tool: a write is never answered from a cache.
        output = execute_tool(tool, arguments, context, allowed_tools=[tool])
    except Exception as exc:
        logger.error("An approved action raised: tool=%s error=%s", tool, type(exc).__name__)
        return Outcome(UNKNOWN, False, f"the action raised {type(exc).__name__}")
    return interpret(tool, output)
