"""Phase 5.5: what really happened, and what planning may learn from it.

`agent_workflow_outcomes` holds one record per ended workflow: ids, statuses,
categories, counts and timings. No goal, title, task, result or any other text
a model or a lookup wrote, so nothing unverified can come back as knowledge.

What counts as a success is decided by code (executor): a read step that
finished AND rests on data a lookup returned, or a write whose tool confirmed
it. A finished step without that evidence counts neither way. A success in a
result the owner rejected doesn't count as one.

History only ever:
* adds a few numbers, by registry id, to the planner's context
* orders candidates when a step is reassigned
* sizes the next estimate
It changes no prompt, permission, price, limit or security rule. Every query is
filtered by organization, and nothing is shared between organizations.
Turning historyLearning off stops both recording and use. Records are kept for
the organization's retention period.
"""

import logging
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone

from app.agent.autonomy import adaptation, config, recovery, store
from app.agent.dynamic import specialist_profiles
from app.memory.mongo_client import get_db

logger = logging.getLogger(__name__)

_MAX_ROWS = 500
_MIN_BOTTLENECK = 3
_KNOWN_CATEGORIES = frozenset(recovery.FAILURES) | {adaptation.NO_DATA, "unknown_outcome", "rejected"}
_MEASURED = ("completed", "partial", "failed")


def _collection():
    return get_db().agent_workflow_outcomes


def _category(step: dict) -> str | None:
    category = (step["failure"] or {}).get("category")
    if category is None and step["status"] == "partial" and step["evidence"] == "unsupported":
        category = adaptation.NO_DATA
    # Only codes this system defines are ever stored.
    return None if category is None else category if category in _KNOWN_CATEGORIES else "other"


def _step_record(step: dict) -> dict:
    approval = step["approval"] or {}
    waited = approval.get("at") and approval.get("requestedAt") and approval["at"] - approval["requestedAt"]
    return {
        "kind": step["kind"],
        "specialist": step["specialist"],
        "capabilities": list(step["capabilities"]),
        "tools": list(step["tools"]),
        "status": step["status"],
        "category": _category(step),
        "verified": step["verified"] is True,
        "attempts": step["attempts"],
        "durationMs": step["durationMs"],
        "tokens": step["tokens"],
        "inputTokens": step.get("inputTokens", 0),
        "outputTokens": step.get("outputTokens", 0),
        "modelCalls": step.get("modelCalls", 0),
        "costUsd": step["costUsd"],
        "reassignedFrom": [s for s in step["reassignedFrom"] if s],
        "approvalWaitMs": int(waited * 1000) if waited else 0,
    }


def record(workflow: dict) -> None:
    """Saves or refreshes an ended workflow's outcome. Recording history must
    never fail a workflow."""
    try:
        if workflow["status"] not in store.TERMINAL:
            return
        prefs = config.preferences(workflow["organizationId"])
        if not prefs.history_learning:
            return
        feedback = workflow.get("feedback") or {}
        _collection().update_one(
            {"_id": f"{workflow['organizationId']}:{workflow['_id']}", "organizationId": workflow["organizationId"]},
            {"$set": {
                "userId": workflow["userId"],
                "workflowId": workflow["_id"],
                "status": workflow["status"],
                "createdAt": time.time(),
                "recordedDate": datetime.now(timezone.utc),
                "expireAt": store.expire_at(prefs.retention_days),
                "activeSeconds": workflow["budget"]["activeSeconds"],
                "tokens": workflow["budget"]["tokensUsed"],
                "costUsd": workflow["budget"]["spentUsd"],
                "runs": len(workflow["segments"]),
                "replans": sum(r["reason"] == adaptation.REPLANNED for r in workflow["revisions"]),
                "accepted": feedback.get("accepted"),
                "steps": [_step_record(s) for s in workflow["steps"]],
            }},
            upsert=True,
        )
        _collection().create_index([("organizationId", 1), ("createdAt", -1)])
        _collection().create_index("expireAt", expireAfterSeconds=0)
    except Exception as exc:
        logger.warning("Could not record a workflow outcome: %s", type(exc).__name__)


def rows(organization_id: str) -> list[dict]:
    """This organization's records within its retention period. Older ones are
    deleted, so shortening the period takes effect at once."""
    if not organization_id:
        return []
    prefs = config.preferences(organization_id)
    cutoff = time.time() - prefs.retention_days * 86400
    _collection().delete_many({"organizationId": organization_id, "createdAt": {"$lt": cutoff}})
    cursor = _collection().find({"organizationId": organization_id})
    return list(cursor.sort("createdAt", -1).limit(_MAX_ROWS))


def _usable(organization_id: str) -> list[dict]:
    """What planning may learn from. Empty when learning is off or storage
    can't be read: planning then works as it does with no history."""
    try:
        if not config.preferences(organization_id).history_learning:
            return []
        return rows(organization_id)
    except Exception as exc:
        logger.warning("Could not read workflow history: %s", type(exc).__name__)
        return []


def _average(values: list) -> int:
    return int(sum(values) / len(values)) if values else 0


def specialist_stats(records: list[dict]) -> dict[str, dict]:
    grouped: dict[str, list[tuple[dict, dict]]] = defaultdict(list)
    for row in records:
        for step in row["steps"]:
            if step["specialist"] and step["status"] in _MEASURED:
                grouped[step["specialist"]].append((row, step))
    out = {}
    for specialist, entries in grouped.items():
        verified = sum(s["verified"] and row["accepted"] is not False for row, s in entries)
        # A finished step with no evidence says nothing either way.
        unverified = sum(s["status"] == "completed" and not s["verified"] for _, s in entries)
        samples = len(entries) - unverified
        failures = Counter(s["category"] for _, s in entries if s["category"])
        enough = samples >= config.MIN_HISTORY_SAMPLES
        out[specialist] = {
            "samples": samples,
            "verified": verified,
            "unverified": unverified,
            "failed": sum(s["status"] == "failed" for _, s in entries),
            "successRate": round(verified / samples, 2) if enough else None,
            "commonFailure": failures.most_common(1)[0][0] if failures else None,
            "averageDurationMs": _average([s["durationMs"] for _, s in entries]),
            "averageTokens": _average([s["tokens"] for _, s in entries]),
        }
    return out


def ranking(organization_id: str) -> dict[str, float]:
    """Verified success rate by specialist id, only where there is enough of it."""
    return {
        specialist: stats["successRate"]
        for specialist, stats in specialist_stats(_usable(organization_id)).items()
        if stats["successRate"] is not None
    }


def planning_note(organization_id: str, catalog) -> str:
    """Numbers against registry ids, for specialists this request can use."""
    stats = specialist_stats(_usable(organization_id))
    lines = []
    for specialist, state in catalog.specialists.items():
        entry = stats.get(specialist)
        if not state.available or entry is None or entry["successRate"] is None:
            continue
        line = f"- {specialist}: {entry['verified']} of {entry['samples']} verified successful"
        if entry["commonFailure"]:
            line += f"; most common problem: {entry['commonFailure']}"
        lines.append(line)
    if not lines:
        return ""
    return (
        "Verified past results in this organization (a hint for choosing between specialists that fit; it "
        "changes no rule or permission):\n" + "\n".join(lines)
    )


def typical_step(organization_id: str) -> dict | None:
    """The average verified read step, for estimates."""
    steps = [
        s for row in _usable(organization_id) for s in row["steps"]
        if s["kind"] == "read" and s["verified"] and s["inputTokens"]
    ]
    if len(steps) < config.MIN_HISTORY_SAMPLES:
        return None
    return {
        "input": _average([s["inputTokens"] for s in steps]),
        "output": _average([s["outputTokens"] for s in steps]),
        "calls": max(1, round(sum(s["modelCalls"] for s in steps) / len(steps))),
    }


def metrics(organization_id: str) -> dict:
    """For the organization's owners and admins. Tokens and times only; provider
    cost stays in the Command Center."""
    records = rows(organization_id)
    prefs = config.preferences(organization_id)
    statuses = Counter(r["status"] for r in records)
    finished = sum(n for s, n in statuses.items() if s != store.CANCELLED)
    steps = [s for r in records for s in r["steps"] if s["status"] != "superseded"]
    all_steps = [s for r in records for s in r["steps"]]
    retried = [s for s in all_steps if s["attempts"] > 1]
    stats = specialist_stats(records)
    return {
        "retentionDays": prefs.retention_days,
        "historyLearning": prefs.history_learning,
        "minimumSamples": config.MIN_HISTORY_SAMPLES,
        "workflows": {
            "total": len(records),
            "byStatus": dict(statuses),
            "completionRate": round(statuses[store.COMPLETED] / finished, 2) if finished else None,
            "accepted": sum(r["accepted"] is True for r in records),
            "rejected": sum(r["accepted"] is False for r in records),
            "averageActiveSeconds": _average([r["activeSeconds"] for r in records]),
            "averageTokens": _average([r["tokens"] for r in records]),
            "replans": sum(r["replans"] for r in records),
        },
        "steps": {
            "total": len(steps),
            "verified": sum(s["verified"] for s in steps),
            "completedUnverified": sum(s["status"] == "completed" and not s["verified"] for s in steps),
            "failed": sum(s["status"] == "failed" for s in steps),
            "retried": len(retried),
            "retriedThenVerified": sum(s["verified"] for s in retried),
        },
        "failureReasons": dict(Counter(s["category"] for s in all_steps if s["category"])),
        "specialists": [
            {"id": key, "name": _specialist_name(key), **value} for key, value in sorted(stats.items())
        ],
        "bottlenecks": _bottlenecks(all_steps, stats),
    }


def _specialist_name(specialist_id: str) -> str:
    profile = specialist_profiles.profiles.get(specialist_id)
    return profile.name if profile is not None else specialist_id


def _bottlenecks(steps: list[dict], stats: dict) -> list[dict]:
    out = []
    recurring = Counter((s["specialist"] or "general", s["category"]) for s in steps if s["category"])
    for (specialist, category), count in recurring.most_common(5):
        if count >= _MIN_BOTTLENECK:
            out.append({"kind": "recurring_failure", "subject": specialist, "category": category, "count": count})
    timed = [s["durationMs"] for s in steps if s["durationMs"]]
    overall = _average(timed)
    for specialist, entry in stats.items():
        if entry["samples"] >= config.MIN_HISTORY_SAMPLES and overall and entry["averageDurationMs"] > 1.5 * overall:
            out.append({
                "kind": "slow_specialist", "subject": specialist, "category": None,
                "count": entry["samples"], "averageMs": entry["averageDurationMs"],
            })
    waits = [s["approvalWaitMs"] for s in steps if s["approvalWaitMs"]]
    if len(waits) >= _MIN_BOTTLENECK:
        out.append({
            "kind": "approval_wait", "subject": "approvals", "category": None, "count": len(waits),
            "averageMs": _average(waits),
        })
    return out
