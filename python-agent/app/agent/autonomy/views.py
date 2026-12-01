"""What the browser may be shown.

The owner gets the plan, their results and the exact input of anything waiting
for approval. Never sent: money (provider cost is admin-only on this platform,
see spend_ledger.public_progress), diagnostics, the lease, and other
identifiers.
"""

import time

from app.agent.autonomy import config, executor, store

STATUS_TEXT = {
    "interrupted": "The run was interrupted. Resume to continue from the last finished step.",
    "time_limit": "This run reached its time limit. Resume to continue.",
    "budget_exhausted": "This run reached its spending or usage limit. Resume to continue if budget remains.",
    "agent_limit": "This run reached its limit of agents. Resume to continue.",
    "workflow_budget_exhausted": "This workflow has used its whole budget.",
    "insufficient_credits": "There aren't enough Haive Credits to continue.",
    "billing_unavailable": "Billing couldn't be confirmed, so nothing was run. Try again shortly.",
    "invalid_plan": "A safe plan couldn't be made from this request. Try describing it differently.",
    "planning_failed": "Planning didn't finish. You can retry.",
    "cancelled_by_user": "You cancelled this workflow.",
    "internal_error": "An unexpected problem stopped the run. Finished steps were kept.",
    "no_progress": "No further step can run right now.",
    "clarification_limit": "Too many rounds of questions. Start again with more detail.",
}


def _step(step: dict) -> dict:
    action = step["action"]
    approval = step["approval"]
    return {
        "id": step["id"],
        "title": step["title"],
        "task": step["task"],
        "kind": step["kind"],
        "status": step["status"],
        "specialist": step["specialistName"] or None,
        "selection": (step["selection"] or {}).get("how") if step["specialistName"] else None,
        "tools": step["tools"],
        "dependsOn": step["dependsOn"],
        "requiresApproval": step["requiresApproval"],
        "completionCriteria": step["completionCriteria"],
        "result": step["result"],
        "failure": None if not step["failure"] else {
            "category": step["failure"]["category"], "message": step["failure"]["message"],
        },
        "attempts": step["attempts"],
        "verified": step["verified"],
        "evidence": step["evidence"],
        "blockers": step["blockers"],
        "durationMs": step["durationMs"],
        "tokens": step["tokens"],
        "action": None if action is None else {
            "tool": action["tool"],
            "label": action["label"],
            "input": action["input"],
            "payloadHash": action["payloadHash"],
            "warnings": action["warnings"],
            "outcome": action["outcome"],
            "repeatRequired": bool(action.get("repeatRequired")),
        },
        "approval": None if approval is None else {
            "decision": approval["decision"],
            "decidedAt": approval["at"],
            "expiresAt": approval["expiresAt"],
            "expired": approval["decision"] is None and time.time() > approval["expiresAt"],
        },
    }


def _budget(workflow: dict) -> dict:
    budget = workflow["budget"]
    limit = budget["limitUsd"]
    percent = min(int(round(budget["spentUsd"] / limit * 100)), 100) if limit > 0 else 0
    return {
        "percentUsed": percent,
        "tokensUsed": budget["tokensUsed"],
        "modelCalls": budget["modelCalls"],
        "activeSeconds": int(budget["activeSeconds"]),
        "runsUsed": len(workflow["segments"]),
        "runLimit": config.MAX_SEGMENTS,
        "exhausted": limit > 0 and budget["spentUsd"] >= limit,
    }


def summary(workflow: dict) -> dict:
    steps = executor.live_steps(workflow)
    return {
        "id": workflow["_id"],
        "goal": workflow["goal"][:200],
        "status": workflow["status"],
        "progress": {"done": sum(s["status"] in executor.DONE for s in steps), "total": len(steps)},
        "createdAt": workflow["createdAt"],
        "updatedAt": workflow["updatedAt"],
    }


def public(workflow: dict) -> dict:
    status = workflow["status"]
    steps = executor.live_steps(workflow)
    estimate = workflow["estimate"]
    return {
        **summary(workflow),
        "goal": workflow["goal"],
        "statusReason": workflow["statusReason"],
        "statusText": STATUS_TEXT.get(workflow["statusReason"] or "", ""),
        "understanding": workflow["understanding"],
        "requirements": workflow["requirements"],
        "estimate": None if estimate is None else {k: v for k, v in estimate.items() if k != "costUsd"},
        "questions": [
            {"index": i, "question": q["question"], "blocking": q["blocking"], "answer": q.get("answer")}
            for i, q in enumerate(workflow["questions"])
        ],
        "steps": [_step(s) for s in steps],
        "revisions": [
            {k: r[k] for k in ("at", "reason", "detail", "added", "replaced")} for r in workflow["revisions"]
        ],
        "recovery": workflow["recovery"],
        "budget": _budget(workflow),
        "finalResult": workflow["finalResult"],
        "feedback": workflow["feedback"],
        "cancelRequested": workflow["cancelRequested"] and status == store.RUNNING,
        "can": {
            "start": status in (store.PLANNED, store.PAUSED),
            "retry": status in (store.PAUSED, store.PARTIALLY_COMPLETED, store.FAILED),
            "cancel": status not in store.TERMINAL,
            "feedback": status in store.TERMINAL and workflow["feedback"] is None,
        },
    }


def diagnostics(workflow: dict) -> dict:
    """For an owner or admin of the organization: what failed and why, redacted.
    No goal, result or action input."""
    return {
        "id": workflow["_id"],
        "status": workflow["status"],
        "statusReason": workflow["statusReason"],
        "steps": [
            {"id": s["id"], "status": s["status"], "category": (s["failure"] or {}).get("category"),
             "attempts": s["attempts"]}
            for s in workflow["steps"]
        ],
        "diagnostics": workflow["diagnostics"],
        "recovery": workflow["recovery"],
        "segments": [
            {k: s.get(k) for k in ("requestId", "kind", "status", "startedAt", "endedAt", "tokens")}
            for s in workflow["segments"]
        ],
    }
