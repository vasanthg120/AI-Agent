"""Who the person asking may see — the same rule as NestJS's TeamScopeService
(decided 2026-11-12), for the tools that read Haive's findings and reviewed calls:

- the owner and admins of a business (and anyone given Revenue & Analytics) see
  all of it; the Main Account owner, signed in to the Main Account, every
  business under it;
- a store manager sees the people of their own store;
- everyone else sees only their own.

Read from the database on every call, never from what the model says.
"""

from __future__ import annotations

from bson import ObjectId
from bson.errors import InvalidId

from app.memory.mongo_client import get_db


def _oid(value: str | None) -> ObjectId | None:
    try:
        return ObjectId(value) if value else None
    except (InvalidId, TypeError):
        return None


def viewer(user_id: str, organization_id: str) -> dict:
    """{'organizations': [...], 'people': [...] | None} — people None means every person in those organizations."""
    db = get_db()
    user = db.users.find_one({"_id": _oid(user_id)}, {"roles": 1, "storeId": 1, "permissions": 1, "linkedLoginUserId": 1}) if _oid(user_id) else None
    if not user or not organization_id:
        return {"organizations": [organization_id] if organization_id else [], "people": [user_id]}
    roles = user.get("roles") or []
    permissions = user.get("permissions")
    admin = "owner" in roles or "admin" in roles or (isinstance(permissions, list) and "analytics:view" in permissions)
    if admin:
        organizations = [organization_id]
        org = db.organizations.find_one({"_id": _oid(organization_id)}, {"parentOrganizationId": 1}) if _oid(organization_id) else None
        if "owner" in roles and not user.get("linkedLoginUserId") and org and not org.get("parentOrganizationId"):
            organizations += [str(o["_id"]) for o in db.organizations.find({"parentOrganizationId": organization_id, "status": {"$ne": "archived"}}, {"_id": 1})]
        return {"organizations": organizations, "people": None}
    if "manager" in roles and user.get("storeId"):
        people = [str(u["_id"]) for u in db.users.find({"organizationId": organization_id, "storeId": user["storeId"]}, {"_id": 1})]
        return {"organizations": [organization_id], "people": sorted(set(people + [user_id]))}
    return {"organizations": [organization_id], "people": [user_id]}
