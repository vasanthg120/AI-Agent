"""Who a piece of Business Knowledge may be given to, decided before anything reaches a model.

Every document (and each half of the business profile) is stored with an audience:

* internal             employees only (the default)
* customer_facing      checked and safe to quote to customers
* public               already published
* confidential         owners and administrators only
* department_restricted  people of that document's department, and owners and administrators

A search says what its result is FOR. "customer" (a drafted email, a reply) only ever finds
customer_facing and public knowledge: an unlabelled or unknown audience is not found, however
relevant it is. "staff" is an answer to a signed-in employee. The limits are Qdrant filters, so
blocked text is never read into this process's prompt-building code at all.
"""

import logging
import time
from threading import Lock
from typing import Literal

from qdrant_client.http import models as qmodels

logger = logging.getLogger(__name__)

Purpose = Literal["staff", "customer"]

AUDIENCES = ("internal", "customer_facing", "public", "confidential", "department_restricted")
CUSTOMER_SAFE = ("customer_facing", "public")
SEES_EVERYTHING = {"owner", "admin"}
KNOWLEDGE_TYPES = ("business_knowledge_document", "business_profile")

_VIEWER_TTL_SECONDS = 60.0
_viewers: dict[tuple[str, str], tuple[float, dict]] = {}
_lock = Lock()


def clean_audience(value: str | None) -> str:
    """The audience to store; anything unrecognised is kept off customer answers by storing none."""
    return value if value in AUDIENCES else ""


def department_key(value: str | None) -> str:
    return " ".join((value or "").lower().split())[:100]


def labels(*, title: str, category: str, department: str, audience: str, version: str) -> dict:
    """The descriptive labels stored with each passage of a document."""
    return {
        "title": title[:200],
        "category": category[:60],
        "department": department[:100],
        "department_key": department_key(department),
        "audience": clean_audience(audience),
        "version": version[:20],
    }


def viewer(user_id: str, organization_id: str | None) -> dict:
    """The person's own department and whether they may see restricted knowledge, read live (the
    backend's tokens don't carry either). Anything unreadable means no restricted access."""
    nobody = {"department": "", "all": False}
    if not user_id or user_id in ("*", "system") or not organization_id:
        return nobody
    key = (user_id, organization_id)
    now = time.monotonic()
    with _lock:
        hit = _viewers.get(key)
        if hit and hit[0] > now:
            return hit[1]
    try:
        from bson import ObjectId

        from app.memory.mongo_client import get_db

        user = get_db().users.find_one({"_id": ObjectId(user_id), "organizationId": organization_id}, {"roles": 1, "department": 1})
    except Exception as exc:  # noqa: BLE001 - fails closed: no restricted knowledge this time
        logger.warning("knowledge.viewer_unreadable: %s", type(exc).__name__)
        return nobody
    found = {
        "department": department_key((user or {}).get("department")),
        "all": bool(SEES_EVERYTHING & set((user or {}).get("roles") or [])),
    }
    with _lock:
        if len(_viewers) > 5000:
            _viewers.clear()
        _viewers[key] = (now + _VIEWER_TTL_SECONDS, found)
    return found


def _audience_is(*values: str) -> qmodels.FieldCondition:
    return qmodels.FieldCondition(key="audience", match=qmodels.MatchAny(any=list(values)))


def blocked(purpose: Purpose, user_id: str = "", organization_id: str | None = None) -> list:
    """Conditions no result may meet, for knowledge points."""
    if purpose == "customer":
        # Not "not internal": whatever isn't explicitly customer-safe is out, labels from the future included.
        return [qmodels.Filter(must_not=[_audience_is(*CUSTOMER_SAFE)])]
    who = viewer(user_id, organization_id)
    if who["all"]:
        return []
    own = [qmodels.FieldCondition(key="department_key", match=qmodels.MatchValue(value=who["department"]))] if who["department"] else []
    return [_audience_is("confidential"), qmodels.Filter(must=[_audience_is("department_restricted")], must_not=own)]


def knowledge_filter(organization_id: str, *, purpose: Purpose, user_id: str = "", types: tuple[str, ...] | list[str] = KNOWLEDGE_TYPES) -> qmodels.Filter:
    """One business's knowledge, limited to what this purpose and person may be given."""
    return qmodels.Filter(
        must=[
            qmodels.FieldCondition(key="source_type", match=qmodels.MatchAny(any=list(types))),
            qmodels.FieldCondition(key="organization_id", match=qmodels.MatchValue(value=organization_id)),
        ],
        must_not=blocked(purpose, user_id, organization_id) or None,
    )


def log_blocked(query: str, organization_id: str, *, purpose: Purpose, user_id: str = "") -> None:
    """Leaves a trace when knowledge that closely matched was withheld: which documents and why they
    are restricted. Never their words, their titles or the question. Never raises."""
    out = blocked(purpose, user_id, organization_id)
    if not out:
        return
    try:
        from app.rag.embeddings import embed_one
        from app.rag.vector_store import search as vector_search

        hits = vector_search(
            embed_one(query),
            top_k=3,
            query_filter=qmodels.Filter(
                must=[
                    qmodels.FieldCondition(key="source_type", match=qmodels.MatchAny(any=list(KNOWLEDGE_TYPES))),
                    qmodels.FieldCondition(key="organization_id", match=qmodels.MatchValue(value=organization_id)),
                    qmodels.Filter(should=out),
                ]
            ),
        )
        if hits:
            logger.info(
                "knowledge.blocked purpose=%s org=%s documents=%s",
                purpose,
                organization_id,
                ",".join(sorted({f"{h.get('document_id')}:{h.get('audience') or 'unlabelled'}" for h in hits})),
            )
    except Exception as exc:  # noqa: BLE001 - a trace is never worth failing the request for
        logger.debug("knowledge.blocked not logged: %s", type(exc).__name__)
