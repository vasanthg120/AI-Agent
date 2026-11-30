"""Reviewed calls, for the chat agent: who called, when, the score out of 10,
the verdict, objections left unhandled and missed opportunities, from the saved
Call Intelligence reports. For one call's transcript-level questions the app's
"Ask Haive" tab on the call answers with quotes; this tool covers "how did
Priya's calls go this week?" and "which calls should I listen to?".
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone

from app.memory.mongo_client import get_db
from app.tools.team_visibility import _oid, viewer

SPEC = {
    "name": "call_reviews",
    "description": (
        "Reviewed sales calls from Call Copilot with their Call Intelligence results: salesperson, date, score out of 10, verdict, "
        "objections not handled, missed buying signals and opportunities, strengths. Filter by salesperson name, number of days, or "
        "lowest/highest scores. Use for questions about call performance, coaching, or which calls need attention."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "person": {"type": "string", "description": "Salesperson's name (part of it is fine)."},
            "days": {"type": "integer", "minimum": 1, "maximum": 90, "description": "How far back. Default 14."},
            "order": {"type": "string", "enum": ["newest", "lowest", "highest"], "description": "Default newest."},
            "limit": {"type": "integer", "minimum": 1, "maximum": 20, "description": "Default 8."},
        },
    },
}


def run(tool_input: dict, context: dict) -> str:
    organization_id = context.get("organization_id")
    user_id = context.get("user_id") or ""
    if not organization_id:
        return "No organization context available."
    db = get_db()
    v = viewer(user_id, organization_id)
    days = max(1, min(int(tool_input.get("days") or 14), 90))
    limit = max(1, min(int(tool_input.get("limit") or 8), 20))
    query: dict = {
        "organizationId": {"$in": v["organizations"]},
        "overallScore": {"$gt": 0},
        "createdAt": {"$gte": datetime.now(timezone.utc) - timedelta(days=days)},
    }
    people = v["people"]
    names: dict[str, str] = {}
    person = (tool_input.get("person") or "").strip()
    if person:
        found = list(db.users.find({"organizationId": {"$in": v["organizations"]}, "name": {"$regex": re.escape(person), "$options": "i"}}, {"name": 1}))
        ids = [str(u["_id"]) for u in found]
        if people is not None:
            ids = [i for i in ids if i in people]
        if not ids:
            return f"No one called '{person}' whose calls you can see."
        query["userId"] = {"$in": ids}
    elif people is not None:
        query["userId"] = {"$in": people}

    order = tool_input.get("order") or "newest"
    sort = [("overallScore", 1)] if order == "lowest" else [("overallScore", -1)] if order == "highest" else [("createdAt", -1)]
    docs = list(
        db.call_sessions.find(
            query,
            {
                "userId": 1,
                "createdAt": 1,
                "overallScore": 1,
                "headline": 1,
                "evaluation.bandLabel": 1,
                "evaluation.conclusion.verdict": 1,
                "evaluation.conclusion.strengths": 1,
                "evaluation.analysis.objections": 1,
                "evaluation.analysis.buyingSignals": 1,
                "evaluation.challenge.missedOpportunities": 1,
            },
        )
        .sort(sort)
        .limit(limit)
    )
    if not docs:
        return f"No reviewed calls in the last {days} days."
    for u in db.users.find({"_id": {"$in": [o for o in {_oid(str(d.get('userId'))) for d in docs} if o]}}, {"name": 1, "email": 1}):
        names[str(u["_id"])] = u.get("name") or u.get("email") or "Someone"
    calls = []
    for d in docs:
        e = d.get("evaluation") or {}
        analysis = e.get("analysis") or {}
        calls.append(
            {
                "callId": str(d["_id"]),
                "salesperson": names.get(str(d.get("userId")), "Someone"),
                "date": d.get("createdAt"),
                "scoreOutOf10": round(float(d.get("overallScore") or 0), 1),
                "band": e.get("bandLabel"),
                "about": d.get("headline"),
                "verdict": (e.get("conclusion") or {}).get("verdict"),
                "objectionsNotHandled": [o.get("objection") for o in analysis.get("objections") or [] if o.get("handling") == "not_handled"],
                "buyingSignalsMissed": [s.get("signal") for s in analysis.get("buyingSignals") or [] if s.get("actedOn") is False],
                "missedOpportunities": [m.get("text") for m in ((e.get("challenge") or {}).get("missedOpportunities") or [])][:3],
                "strengths": [s.get("text") for s in ((e.get("conclusion") or {}).get("strengths") or [])][:2],
            }
        )
    return json.dumps(
        {"calls": calls, "note": "Scores are out of 10 from the saved reviews. To discuss one call in depth with quotes, open it in Call Copilot and use Ask Haive."},
        ensure_ascii=False,
        default=str,
    )
