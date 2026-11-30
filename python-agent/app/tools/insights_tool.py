"""Haive's own findings, for the chat agent.

The background agents (NestJS backend/src/intelligence) count the records of
each business and keep what needs attention in ai_insights, with evidence,
priority and confidence, and prepare actions for approval in ai_actions. This
tool lets a conversation start from the same findings the Command Center shows
("what needs my attention?", "anything wrong with sales?"), rather than
re-deriving them, and explains them with their evidence.
"""

from __future__ import annotations

import json

from app.memory.mongo_client import get_db
from app.tools.team_visibility import viewer

SPEC = {
    "name": "business_insights",
    "description": (
        "What Haive's background agents found needing attention in the business, counted from the records with evidence: "
        "high-value deals gone quiet, deals past their closing date, customers at risk (quotation unanswered, repeat buyer stopped "
        "buying, email waiting), enquiries and emails waiting for a reply, calls that need review or are good examples, call score "
        "trends, overdue follow-ups, revenue pace against last month, quotations awaiting decision, broken mailbox/CRM connections. "
        "Use it for 'what needs my attention', 'what should I do today', 'any problems', 'how is the business doing'. "
        "action 'open' (default) lists open findings, most important first; 'resolved' lists recently cleared ones; 'actions' lists "
        "actions Haive prepared that wait for a person's approval in the Action Center."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "action": {"type": "string", "enum": ["open", "resolved", "actions"]},
            "agent": {
                "type": "string",
                "enum": ["business", "sales", "customer", "calls", "employee", "finance", "orchestrator"],
                "description": "Only one agent's findings: business (revenue), sales (deals), customer, calls, employee, finance (quotations), orchestrator (connections).",
            },
            "limit": {"type": "integer", "minimum": 1, "maximum": 30, "description": "Default 10."},
        },
    },
}

_RANK = {"critical": 0, "high": 1, "medium": 2, "low": 3}


def _filter(context: dict) -> dict | None:
    organization_id = context.get("organization_id")
    user_id = context.get("user_id") or ""
    if not organization_id:
        return None
    v = viewer(user_id, organization_id)
    query: dict = {"organizationId": {"$in": v["organizations"]}}
    if v["people"] is not None:
        query["subjectUserId"] = {"$in": v["people"]}
    return query


def run(tool_input: dict, context: dict) -> str:
    query = _filter(context)
    if query is None:
        return "No organization context available."
    action = tool_input.get("action") or "open"
    limit = max(1, min(int(tool_input.get("limit") or 10), 30))
    db = get_db()

    if action == "actions":
        if "subjectUserId" in query:
            query = {**query, "kind": {"$ne": "give_task"}}
        docs = list(db.ai_actions.find({**query, "status": "proposed"}).sort("createdAt", -1).limit(limit))
        if not docs:
            return "No actions are waiting for approval."
        return json.dumps(
            {
                "waitingForApproval": [
                    {"action": d.get("title"), "detail": d.get("detail"), "business": d.get("businessName"), "about": d.get("insightTitle"), "level": d.get("level")}
                    for d in docs
                ],
                "note": "They run only when a person approves them in the Action Center (Command Center). Never say an action was done unless it was.",
            },
            ensure_ascii=False,
            default=str,
        )

    if tool_input.get("agent"):
        query["agent"] = tool_input["agent"]
    if action == "resolved":
        docs = list(db.ai_insights.find({**query, "status": "resolved"}).sort("resolvedAt", -1).limit(limit))
    else:
        docs = list(db.ai_insights.find({**query, "status": "open"}).limit(200))
        docs.sort(key=lambda d: (_RANK.get(d.get("priority"), 9), -(d.get("confidence") or 0)))
        docs = docs[:limit]
    if not docs:
        return "Haive's agents have no open findings for this right now." if action == "open" else "Nothing was resolved recently."
    return json.dumps(
        {
            "findings": [
                {
                    "title": d.get("title"),
                    "business": d.get("businessName"),
                    "priority": d.get("priority"),
                    "kind": d.get("tone"),
                    "confidence": d.get("confidence"),
                    "whyItMatters": d.get("whyItMatters"),
                    "evidence": [f"{e.get('label')}: {e.get('value')}" for e in (d.get("evidence") or [])[:6]],
                    "foundSince": d.get("firstSeenAt"),
                    "resolvedAt": d.get("resolvedAt"),
                    "actionTaken": (d.get("lastAction") or {}).get("summary"),
                    "canPrepare": [a.get("label") for a in (d.get("suggestedActions") or [])],
                }
                for d in docs
            ],
            "note": "Counted from the records by Haive's detectors (not estimated). Quote the evidence; don't add figures that aren't here.",
        },
        ensure_ascii=False,
        default=str,
    )
