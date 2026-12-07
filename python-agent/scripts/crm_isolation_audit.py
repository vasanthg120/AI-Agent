"""Read-only dry run: did CRM data end up under the wrong organization?

    python -m scripts.crm_isolation_audit --out crm-audit.json

Reads MONGO_URI, QDRANT_URL, QDRANT_API_KEY and QDRANT_COLLECTION (from the
environment or .env). It has no option that changes anything: it only counts,
finds and scrolls. It never asks for record text, names, vectors or stored
credentials, and prints organizations as ORG01, ORG02... unless
--show-organization-ids is given. It imports nothing from app, because opening
the app's vector store creates collections and indexes.

Exit code: 0 every store was read, 2 a store couldn't be read (the audit is
incomplete and says nothing about that store). Neither means "no exposure":
read the findings.

Background and the meaning of the windows: docs/dynamic-agents-phase-7.8.md.
"""

import argparse
import hashlib
import json
import os
import sys
from collections import Counter, defaultdict
from urllib.parse import urlparse

from bson import ObjectId
from pymongo import MongoClient

# python-agent's database name is fixed, whatever MONGO_URI says.
DEFAULT_DATABASE = "agent"

# Commit dates, not deployment dates: a deployment kept the old behaviour until
# it ran the newer code. Check them against that deployment's own release log.
LIVE_ENV_FALLBACK_FIXED = "2026-09-30"  # 380a36a
SHARED_SEARCH_FIXED = "2026-11-02"  # 39d9e3f

CRM_PROVIDERS = ("crm", "prospectconnect", "gorilladash", "hoops", "zoho", "salesforce")
RECORD_COLLECTIONS = (
    "crm_deals", "crm_quotes", "crm_contacts", "crm_accounts", "crm_activities", "crm_products",
    "crm_decorations", "crm_notes", "crm_tags", "crm_deal_owner_mappings", "crm_source_samples",
    "crm_sync_runs", "crm_mapping_versions", "crm_quote_counters", "crm_quote_payments",
    "royalty_invoices", "customer_profiles",
)
# Collections whose externalId is the source CRM's own record id.
SOURCE_ID_COLLECTIONS = ("crm_deals", "crm_quotes", "crm_contacts", "crm_accounts")
REFERENCES = (
    ("crm_quotes", "dealId", "crm_deals"),
    ("royalty_invoices", "quoteId", "crm_quotes"),
    ("royalty_invoices", "dealId", "crm_deals"),
    ("crm_activities", "dealId", "crm_deals"),
)
POINT_MIRRORS = {
    "crm_contact": "crm_contacts",
    "crm_deal": "crm_deals",
    "crm_account": "crm_accounts",
    "crm_quote": "crm_quotes",
    "crm_note": None,  # notes are not mirrored into MongoDB
}
# The only payload fields ever requested. "text" is deliberately not one.
POINT_FIELDS = ["source_type", "user_id", "organization_id", "record_id", "synced_at"]


def window(day: str) -> str:
    if not day:
        return "date_unknown"
    if day < LIVE_ENV_FALLBACK_FIXED:
        return f"before_{LIVE_ENV_FALLBACK_FIXED}"
    if day < SHARED_SEARCH_FIXED:
        return f"{LIVE_ENV_FALLBACK_FIXED}_to_{SHARED_SEARCH_FIXED}"
    return f"from_{SHARED_SEARCH_FIXED}"


def inserted_day(document: dict) -> str:
    """When MongoDB's id was made, not a date copied from the source CRM."""
    identifier = document.get("_id")
    return identifier.generation_time.date().isoformat() if isinstance(identifier, ObjectId) else ""


class Organizations:
    def __init__(self, db, show_ids: bool):
        self.rows = {str(o["_id"]): o for o in db.organizations.find({}, {"parentOrganizationId": 1, "status": 1})}
        self._labels: dict[str, str] = {}
        self._show_ids = show_ids

    def label(self, organization_id) -> str:
        if not organization_id:
            return "<none>"
        key = str(organization_id)
        if self._show_ids:
            return key
        return self._labels.setdefault(key, f"ORG{len(self._labels) + 1:02d}")

    def exists(self, organization_id) -> bool:
        return str(organization_id) in self.rows

    def relationship(self, first: str, second: str) -> str:
        a = str((self.rows.get(first) or {}).get("parentOrganizationId") or "")
        b = str((self.rows.get(second) or {}).get("parentOrganizationId") or "")
        if a == second or b == first:
            return "parent_and_sub_account"
        if a and a == b:
            return "sub_accounts_of_one_parent"
        return "no_recorded_relationship"


def audit_credentials(db, orgs: Organizations) -> dict:
    """Which CRM connections exist, from their non-secret fields. The query's
    projection leaves every stored secret in the database."""
    rows = []
    projection = {"organizationId": 1, "provider": 1, "authType": 1, "baseUrl": 1, "createdAt": 1, "updatedAt": 1}
    for row in db.integration_credentials.find({"provider": {"$in": list(CRM_PROVIDERS)}}, projection):
        host = urlparse(row.get("baseUrl") or "").hostname or ""
        rows.append({
            "organization": orgs.label(row.get("organizationId")),
            "provider": row.get("provider"),
            "shape": row.get("authType") or "legacy_api_key",
            "hostFingerprint": hashlib.sha256(host.encode()).hexdigest()[:8] if host else None,
            "created": str(row.get("createdAt") or "")[:10],
            "updated": str(row.get("updatedAt") or "")[:10],
        })
    legacy = [r for r in rows if r["provider"] == "crm" and r["shape"] == "legacy_api_key"]
    return {
        "connections": rows,
        # Only these could be returned by the old lookup that had no organization.
        "legacyCrmConnectionsStoredNow": len(legacy),
    }


def audit_records(db, orgs: Organizations) -> dict:
    present = set(db.list_collection_names())
    sources = {str(s["_id"]): str(s.get("organizationId") or "") for s in db.crm_data_sources.find({}, {"organizationId": 1})}
    collections = {}
    for name in RECORD_COLLECTIONS:
        if name not in present:
            continue
        flags, windows, organizations, mismatches = Counter(), Counter(), set(), Counter()
        within = Counter()
        total = 0
        projection = {"organizationId": 1, "dataSourceId": 1, "externalId": 1, "sourceProvider": 1}
        for document in db[name].find({}, projection):
            total += 1
            organization = str(document.get("organizationId") or "")
            organizations.add(organization)
            windows[window(inserted_day(document))] += 1
            if not organization:
                flags["missing_organization_id"] += 1
            elif not orgs.exists(organization):
                flags["organization_does_not_exist"] += 1
            source = str(document.get("dataSourceId") or "")
            if source:
                if source not in sources:
                    flags["data_source_does_not_exist"] += 1
                elif sources[source] != organization:
                    flags["data_source_belongs_to_another_organization"] += 1
                    mismatches[(orgs.label(organization), orgs.label(sources[source]))] += 1
            if document.get("externalId") and name in SOURCE_ID_COLLECTIONS:
                within[(organization, source, str(document["externalId"]))] += 1
        flags["duplicate_within_one_organization_and_source"] = sum(n - 1 for n in within.values() if n > 1)
        collections[name] = {
            "records": total,
            "organizations": len(organizations - {""}),
            "insertedIn": dict(windows),
            "flags": {k: v for k, v in flags.items() if v},
            "sourceMismatches": [{"record": a, "source": b, "records": n} for (a, b), n in mismatches.items()],
        }
    return collections


def source_ids(db, orgs: Organizations) -> dict:
    """{collection: {(provider, externalId): {organization: first insert day}}}"""
    index: dict = {}
    present = set(db.list_collection_names())
    for name in SOURCE_ID_COLLECTIONS:
        found = defaultdict(dict)
        if name in present:
            for document in db[name].find({"externalId": {"$nin": [None, ""]}}, {"organizationId": 1, "externalId": 1, "sourceProvider": 1}):
                organization = str(document.get("organizationId") or "")
                key = (document.get("sourceProvider"), str(document["externalId"]))
                day = inserted_day(document)
                found[key][organization] = min(day, found[key].get(organization, day))
        index[name] = found
    return index


def audit_shared_source_ids(index: dict, orgs: Organizations) -> list[dict]:
    """The same record of the same CRM provider under more than one
    organization. Expected when two organizations connect the same CRM account;
    contamination when they don't. The data alone can't tell these apart."""
    groups: dict = {}
    for name, found in index.items():
        for (provider, _), owners in found.items():
            if len(owners) < 2:
                continue
            key = (name, provider, tuple(sorted(owners)))
            group = groups.setdefault(key, {"records": 0, "days": []})
            group["records"] += 1
            group["days"] += list(owners.values())
    result = []
    for (name, provider, organizations), group in sorted(groups.items(), key=str):
        days = sorted(d for d in group["days"] if d)
        pairs = {orgs.relationship(a, b) for i, a in enumerate(organizations) for b in organizations[i + 1:]}
        result.append({
            "collection": name,
            "provider": provider,
            "organizations": [orgs.label(o) for o in organizations],
            "relationship": sorted(pairs),
            "records": group["records"],
            "firstInserted": days[0] if days else None,
            "lastInserted": days[-1] if days else None,
        })
    return result


def audit_references(db, orgs: Organizations) -> list[dict]:
    present = set(db.list_collection_names())
    owners: dict = {}
    result = []
    for name, field, target in REFERENCES:
        if name not in present or target not in present:
            continue
        if target not in owners:
            owners[target] = {str(d["_id"]): str(d.get("organizationId") or "") for d in db[target].find({}, {"organizationId": 1})}
        counts = Counter()
        for document in db[name].find({field: {"$nin": [None, ""]}}, {"organizationId": 1, field: 1}):
            key = str(document[field])
            if key not in owners[target]:
                counts["target_missing"] += 1
            elif owners[target][key] == str(document.get("organizationId") or ""):
                counts["same_organization"] += 1
            else:
                counts["another_organization"] += 1
        result.append({"from": f"{name}.{field}", "to": target, **counts})
    return result


def record_holders(index: dict) -> dict:
    """{collection: {externalId: organizations}}, for one lookup per search point."""
    holders: dict = {name: defaultdict(set) for name in SOURCE_ID_COLLECTIONS}
    for name, found in index.items():
        for (_, external_id), owners in found.items():
            holders[name][external_id] |= set(owners) - {""}
    return holders


def classify_point(payload: dict, by_record: dict) -> str:
    """Compares a search point's organization with the organizations whose own
    CRM mirror holds that record id."""
    mirror = POINT_MIRRORS.get(payload.get("source_type"))
    record = str(payload.get("record_id") or "")
    holders = by_record[mirror].get(record, set()) if mirror and record else set()
    organization = str(payload.get("organization_id") or "")
    if not holders:
        return "source_unverifiable"
    if not organization:
        return "unstamped_source_found"
    if organization not in holders:
        return "SOURCE_IS_ANOTHER_ORGANIZATION"
    return "source_matches_only_this_organization" if holders == {organization} else "source_shared_with_other_organizations"


def _scroll(client, collection: str, scroll_filter):
    offset = None
    while True:
        points, offset = client.scroll(
            collection_name=collection, scroll_filter=scroll_filter, limit=512, offset=offset,
            with_payload=POINT_FIELDS, with_vectors=False,
        )
        for point in points:
            yield point.payload or {}
        if offset is None:
            return


def audit_search_index(client, collection: str, index: dict, orgs: Organizations) -> dict:
    from qdrant_client.http import models as qmodels

    if not client.collection_exists(collection):
        return {"collection": collection, "exists": False}

    def match(field, values):
        return qmodels.FieldCondition(key=field, match=qmodels.MatchAny(any=list(values)))

    by_record = record_holders(index)
    groups: dict = {}
    references: dict = {}  # (source type, record id) -> [points, organizations]; ids only, never record text
    for payload in _scroll(client, collection, qmodels.Filter(must=[match("source_type", POINT_MIRRORS)])):
        organization = str(payload.get("organization_id") or "")
        if payload.get("record_id"):
            reference = references.setdefault((payload.get("source_type"), str(payload["record_id"])), [0, set()])
            reference[0] += 1
            reference[1].add(organization)
        if payload.get("user_id") != "*":
            state = "not_shared"
        elif not organization:
            state = "unstamped"
        elif not orgs.exists(organization):
            state = "organization_does_not_exist"
        else:
            state = "stamped"
        key = (orgs.label(organization), state, payload["source_type"])
        group = groups.setdefault(key, {"points": 0, "source": Counter(), "synced": []})
        group["points"] += 1
        group["source"][classify_point(payload, by_record)] += 1
        if payload.get("synced_at"):
            group["synced"].append(str(payload["synced_at"])[:10])

    shared_documents = Counter()
    document_filter = qmodels.Filter(must=[match("source_type", ["document"]), match("user_id", ["*"])])
    for payload in _scroll(client, collection, document_filter):
        shared_documents["with_organization" if payload.get("organization_id") else "without_organization"] += 1

    return {
        "collection": collection,
        "exists": True,
        "crmPoints": [
            {
                "organization": organization, "state": state, "sourceType": source_type,
                "points": group["points"], "sourceCheck": dict(group["source"]),
                "firstSynced": min(group["synced"], default=None), "lastSynced": max(group["synced"], default=None),
                "syncedIn": dict(Counter(window(d) for d in group["synced"])),
            }
            for (organization, state, source_type), group in sorted(groups.items())
        ],
        "sharedDocumentPoints": dict(shared_documents),
        "totalPoints": client.count(collection_name=collection, exact=True).count,
        "duplicateRecordReferences": sum(1 for points, _ in references.values() if points > 1),
        "recordReferencesInSeveralOrganizations": sum(1 for _, orgs_of in references.values() if len(orgs_of) > 1),
    }


def list_collections(client) -> list[dict]:
    """Every collection on the server with its exact point count: legacy shared
    collections show up here even though only the configured one is read."""
    rows = []
    for item in client.get_collections().collections:
        rows.append({"name": item.name, "points": client.count(collection_name=item.name, exact=True).count})
    return rows


def proposed_actions(report: dict) -> list[dict]:
    """What a person should decide about. Nothing here is carried out."""
    actions = []
    index = report.get("searchIndex") or {}
    points = index.get("crmPoints", [])
    unstamped = sum(p["points"] for p in points if p["state"] == "unstamped")
    if unstamped:
        actions.append({"action": "delete_unstamped_crm_points", "points": unstamped,
                        "why": "No organization. Hidden by the current filter; any signed-in user could find them under the old one."})
    wrong = sum(p["sourceCheck"].get("SOURCE_IS_ANOTHER_ORGANIZATION", 0) for p in points)
    if wrong:
        actions.append({"action": "treat_as_incident_then_delete_and_reindex", "points": wrong,
                        "why": "Indexed under an organization whose CRM mirror doesn't hold the record, while another's does."})
    orphaned = sum(p["points"] for p in points if p["state"] == "organization_does_not_exist")
    if orphaned:
        actions.append({"action": "delete_points_of_missing_organizations", "points": orphaned, "why": "No organization owns them."})
    unverifiable = sum(p["sourceCheck"].get("source_unverifiable", 0) for p in points if p["state"] == "stamped")
    if unverifiable:
        actions.append({"action": "verify_against_source_crm", "points": unverifiable,
                        "why": "No MongoDB mirror holds these ids (always true of notes). Compare with the stamped organization's own CRM."})
    mismatched = sum(c["flags"].get("data_source_belongs_to_another_organization", 0) for c in report["records"].values())
    if mismatched:
        actions.append({"action": "treat_as_incident_review_records", "records": mismatched,
                        "why": "A record's organization differs from the organization of the connection that wrote it."})
    crossed = sum(r.get("another_organization", 0) for r in report["references"])
    if crossed:
        actions.append({"action": "treat_as_incident_review_references", "records": crossed, "why": "A record points at another organization's record."})
    if report["sharedSourceIds"]:
        actions.append({"action": "confirm_each_shared_crm_account", "groups": len(report["sharedSourceIds"]),
                        "why": "The same source records are held by several organizations. Confirm each really connected that same CRM account."})
    return actions


def audit(db, qdrant, collection: str, show_ids: bool = False) -> dict:
    orgs = Organizations(db, show_ids)
    index = source_ids(db, orgs)
    report = {
        "readOnly": True,
        "windows": {"liveEnvFallbackFixed": LIVE_ENV_FALLBACK_FIXED, "sharedSearchFixed": SHARED_SEARCH_FIXED},
        "organizations": len(orgs.rows),
        "credentials": audit_credentials(db, orgs),
        "records": audit_records(db, orgs),
        "sharedSourceIds": audit_shared_source_ids(index, orgs),
        "references": audit_references(db, orgs),
        "incomplete": [],
    }
    if qdrant is None:
        report["incomplete"].append("search index: not read")
    else:
        try:
            report["searchIndex"] = audit_search_index(qdrant, collection, index, orgs)
            report["collections"] = list_collections(qdrant)
        except Exception as exc:  # the class only: a message can carry the address and key
            report["incomplete"].append(f"search index: {type(exc).__name__}")
    report["proposedActions"] = proposed_actions(report)
    report["auditComplete"] = not report["incomplete"]
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read-only CRM tenant isolation audit (dry run).")
    parser.add_argument("--database", default=DEFAULT_DATABASE)
    parser.add_argument("--out", help="also write the report to this file")
    parser.add_argument("--show-organization-ids", action="store_true", help="print real organization ids (keep the report private)")
    parser.add_argument("--skip-search-index", action="store_true")
    args = parser.parse_args(argv)

    from dotenv import load_dotenv

    load_dotenv()
    mongo = MongoClient(os.environ.get("MONGO_URI", "mongodb://localhost:27017"), serverSelectionTimeoutMS=8000)
    qdrant = None
    if not args.skip_search_index:
        from qdrant_client import QdrantClient

        qdrant = QdrantClient(
            url=os.environ.get("QDRANT_URL", "http://localhost:6333"),
            api_key=os.environ.get("QDRANT_API_KEY") or None,
            timeout=30,
        )
    try:
        report = audit(mongo[args.database], qdrant, os.environ.get("QDRANT_COLLECTION", "documents"), args.show_organization_ids)
    except Exception as exc:
        print(f"The database couldn't be read: {type(exc).__name__}", file=sys.stderr)
        return 2

    text = json.dumps(report, indent=2, default=str)
    print(text)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as handle:
            handle.write(text)
    return 2 if report["incomplete"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
