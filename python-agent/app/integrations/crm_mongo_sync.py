"""Mirrors each organization's connected CRMs into HaiVE's own collections
(crm_deals, crm_quotes, crm_contacts, crm_accounts) — what the dashboards,
reports and AI tools read.

Driven by data sources (crm_data_sources, managed by the backend's
DataSourcesService): one per connected CRM, each with its own adapter
(crm_adapters.py), field mappings, won/lost status values, modules and sync
settings. Every record written carries its source's id (dataSourceId), and
records are keyed on {organizationId, dataSourceId, externalId}, so two CRMs'
data never overwrite or mix with each other — the backend scopes every read
to the source the person selected.

Behaviour carried over from the single-CRM version (all confirmed live against
the customised CRM):

- Deal owners: the CRM's owner id is mirrored into externalOwnerRef (a foreign
  id space), and only becomes a real HaiVE ownerId through an admin mapping in
  Settings -> Deal Assignment (crm_deal_owner_mappings, resolved at sync time).
  No mapping yet -> ownerId is left untouched, never wiped. A mapping linking
  more than one HaiVE user to the same external salesperson has no ownerId at
  all (ambiguous — see deal-owner-mapping.service.ts's own comment), so it is
  excluded entirely at the query below rather than resolving to something
  arbitrary. A deal whose ownerId was set by an explicit admin/manager
  assignment (Deal.ownerAssignedManually) is never overwritten by a mapping
  here either, however many times sync runs again — only a deal with no such
  flag ever gets a mapped owner applied.
- Owner labels: the customised CRM's deal list returns a bare owner id, but its
  quotes carry the same user's name — cross-referenced onto
  Deal.externalOwnerLabel. Real data, never guessed.
- A deal's expected closing date is a forecast in most CRMs and is stored as the
  CRM has it. closedAt records when a deal stored earlier turned won/lost
  (cleared if it reopens): the CRM's own day when it dated the closing in that
  change (Hoops: the job), else the moment the sync saw it. Won revenue counts
  in the month of closedAt (the backend's deal-filter.util.ts).
- lastActivityAt only moves when a meaningful field changes (these writes
  bypass Mongoose's updatedAt, and stamping every poll would make every record
  look "actioned today").
- createdAt is set once, from the CRM's own creation date when it has one.
- A source with a nightly window (Hoops) is read at most once a night, inside
  it, whatever asks for the sync (see "nightly sync window" below).
- A quote turning "approved" auto-drafts a royalty invoice (Phase 20a).
- Live, not polled (2026-11-25): a CRM is read when a page that shows its data
  is opened (refresh_org_live — only what is stale, in the background, one read
  at a time per source), never on a timer. The timer only drives sources with a
  nightly window (Hoops: its API rules allow one read a night).
"""

from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timedelta, timezone, tzinfo
from zoneinfo import ZoneInfo

from bson import ObjectId
from pymongo import ReturnDocument, UpdateOne

from app.integrations.crm_adapters import AdapterError, adapter_for, field_paths, map_status, to_canonical
from app.memory.mongo_client import get_db
from app.observability import monitoring, redaction

logger = logging.getLogger(__name__)

_DEAL_ACTIVITY_FIELDS = ("dealStatus", "monetaryValue", "expectedClosingDate", "stageId", "externalOwnerRef")
_QUOTE_ACTIVITY_FIELDS = ("quoteStatus", "clientApprovalStatus", "quoteAmount", "quoteNumber")
_MAX_FIELD_SAMPLES = 20
_SYNCABLE = ("pantheras", "hubspot", "salesforce", "zoho", "gorilladash", "hoops")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _parse_date(value) -> datetime | None:
    if not value:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    text = str(value)
    if text.isdigit():  # epoch milliseconds (HubSpot)
        try:
            return datetime.fromtimestamp(int(text) / 1000, tz=timezone.utc)
        except (OverflowError, ValueError):
            return None
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None


def _day(value) -> str | None:
    """A "YYYY-MM-DD" string from whatever date shape the CRM uses."""
    if not value:
        return None
    parsed = _parse_date(value)
    if parsed:
        return parsed.strftime("%Y-%m-%d")
    text = str(value)[:10]
    return text if len(text) == 10 and text[4] == "-" else None


def _number(value) -> float:
    try:
        return float(value) if value not in (None, "") else 0
    except (TypeError, ValueError):
        return 0


def _default_store_id(organization_id: str) -> str | None:
    """Only safe to auto-assign when the org has exactly one store."""
    stores = list(get_db().stores.find({"organizationId": organization_id}, {"_id": 1}).limit(2))
    return str(stores[0]["_id"]) if len(stores) == 1 else None


def _source_filter(source: dict) -> dict:
    return {"organizationId": source["organizationId"], "dataSourceId": str(source["_id"])}


# ---- CRM activity log ----------------------------------------------------------
#
# One row per real change to a deal or a quotation (crm_activities, see the
# backend's crm/schemas/crm-activity.schema.ts): created, won, lost, reopened,
# sent, accepted, rejected — from which status to which, its value, the CRM
# salesperson it was under, and when. Worked out by comparing what the CRM
# sends with the copy stored before this sync, so a sync running again finds
# nothing new; dedupeKey (the same keys the backend's backfill uses) makes even
# two syncs at once harmless. Never allowed to fail the sync itself.
#
# Times: the CRM's own creation date when it sends one ("crm"); otherwise the
# moment this sync saw the change ("detected"). A source's very first import
# logs no "detected" creations — everything would look created today.


def _first_import(source: dict) -> bool:
    """True until this source has finished one sync."""
    return get_db().crm_sync_runs.count_documents({"dataSourceId": str(source["_id"]), "status": "ok"}, limit=1) == 0


def _org_timezone(organization_id: str) -> str:
    try:
        org = get_db().organizations.find_one({"_id": ObjectId(organization_id)}, {"timezone": 1}) or {}
    except Exception:  # noqa: BLE001 - a malformed id just means the default zone
        org = {}
    return org.get("timezone") or "Asia/Kolkata"


def _midday(tz_name: str, ymd: str) -> datetime:
    """Noon, business time, on a date-only day (so it never slides into the next or previous day)."""
    try:
        from zoneinfo import ZoneInfo

        zone = ZoneInfo(tz_name)
    except Exception:  # noqa: BLE001 - unknown zone or no tz data: India, then UTC
        try:
            from zoneinfo import ZoneInfo

            zone = ZoneInfo("Asia/Kolkata")
        except Exception:  # noqa: BLE001
            zone = timezone.utc
    year, month, day = (int(p) for p in ymd.split("-"))
    return datetime(year, month, day, 12, tzinfo=zone).astimezone(timezone.utc)


def _utc_day(at: datetime) -> str:
    return at.astimezone(timezone.utc).strftime("%Y-%m-%d")


def _is_sent_quote_status(status) -> bool:
    """A quotation is sent once it leaves draft (Hoops sent/viewed/accepted/lost, Pantheras published); voided never counts."""
    return isinstance(status, str) and status not in ("draft", "voided")


def _activity_base(source: dict, entity: str, external_id: str) -> dict:
    return {
        "organizationId": source["organizationId"],
        "dataSourceId": str(source["_id"]),
        "provider": source["provider"],
        "entity": entity,
        "externalId": external_id,
        "origin": "crm_sync",
        "byAi": False,
    }


def _deal_activity(source: dict, raw: dict, existing: dict | None, first_import: bool, tz_name: str, now: datetime | None = None) -> list[dict]:
    """What changed on one deal since the stored copy, as activity log rows (no entityId yet)."""
    now = now or _now()
    c = to_canonical(raw, (source.get("fieldMappings") or {}).get("deals"))
    if not c.get("externalId"):
        return []
    external_id = str(c["externalId"])
    status = map_status(c.get("status"), source.get("statusMapping"))
    closing = _day(c.get("closeDate"))
    owner = c.get("owner")
    base = {
        **_activity_base(source, "deal", external_id),
        "ref": str(c.get("name") or "Untitled deal"),
        "value": _number(c.get("amount")),
        **({"crmOwnerRef": str(owner)} if owner else {}),
    }
    prefix = f"{source['_id']}:deal:{external_id}"
    rows: list[dict] = []
    if existing is None:
        created = _parse_date(c.get("createdAt"))
        if created:
            rows.append({**base, "kind": "created", "toStatus": status, "occurredAt": created, "occurredAtBasis": "crm", "dedupeKey": f"{prefix}:created"})
        elif not first_import:
            rows.append({**base, "kind": "created", "toStatus": status, "occurredAt": now, "occurredAtBasis": "detected", "dedupeKey": f"{prefix}:created"})
        if status in ("won", "lost"):
            # Arrived already closed: on its closing date when there is one (the Dashboard's basis).
            if closing:
                at, basis = _midday(tz_name, closing), "closing_date"
            elif not first_import:
                at, basis = now, "detected"
            else:
                at = None
            if at is not None:
                rows.append({**base, "kind": status, "toStatus": status, "occurredAt": at, "occurredAtBasis": basis, "dedupeKey": f"{prefix}:{status}:{_utc_day(at)}"})
        return rows
    previous = existing.get("dealStatus")
    kind = {"won": "won", "lost": "lost", "open": "reopened"}.get(status)
    if previous != status and kind:
        rows.append(
            {**base, "kind": kind, "fromStatus": previous, "toStatus": status, "occurredAt": now, "occurredAtBasis": "detected", "dedupeKey": f"{prefix}:{kind}:{_utc_day(now)}"}
        )
    return rows


def _quote_activity(source: dict, raw: dict, existing: dict | None, first_import: bool, deal_id: str | None = None, now: datetime | None = None) -> list[dict]:
    """What changed on one quotation since the stored copy, as activity log rows (no entityId yet)."""
    now = now or _now()
    c = to_canonical(raw, (source.get("fieldMappings") or {}).get("quotes"))
    if not c.get("externalId"):
        return []
    external_id = str(c["externalId"])
    status = str(c.get("status") or "draft")
    approval = str(c.get("approvalStatus") or "pending")
    owner = c.get("owner")
    if isinstance(owner, dict):
        owner = owner.get("id") or owner.get("_id")
    customer = c.get("customerCompany") or c.get("customerName")
    base = {
        **_activity_base(source, "quote", external_id),
        "ref": str(c.get("number") or c.get("name") or "Untitled quote"),
        "value": _number(c.get("amount")),
        "currency": str(c.get("currency") or "USD"),
        **({"customerName": str(customer)} if customer else {}),
        **({"dealId": deal_id} if deal_id else {}),
        **({"crmOwnerRef": str(owner)} if owner else {}),
        **({"crmOwnerLabel": str(c["ownerName"])} if c.get("ownerName") else {}),
    }
    prefix = f"{source['_id']}:quote:{external_id}"
    rows: list[dict] = []
    if existing is None:
        created = _parse_date(c.get("createdAt"))
        if created:
            at, basis = created, "crm"
        elif not first_import:
            at, basis = now, "detected"
        else:
            return rows
        rows.append({**base, "kind": "created", "toStatus": status, "occurredAt": at, "occurredAtBasis": basis, "dedupeKey": f"{prefix}:created"})
        if _is_sent_quote_status(status):
            # Arrived already sent: when exactly is unknown, so counted as sent when it was created.
            rows.append({**base, "kind": "sent", "toStatus": status, "occurredAt": at, "occurredAtBasis": "assumed", "dedupeKey": f"{prefix}:sent"})
        # Arrived already accepted or rejected: when is unknown, and is not invented.
        return rows
    if not _is_sent_quote_status(existing.get("quoteStatus")) and _is_sent_quote_status(status):
        rows.append(
            {**base, "kind": "sent", "fromStatus": existing.get("quoteStatus"), "toStatus": status, "occurredAt": now, "occurredAtBasis": "detected", "dedupeKey": f"{prefix}:sent"}
        )
    kind = {"approved": "accepted", "rejected": "rejected"}.get(approval)
    if kind and existing.get("clientApprovalStatus") != approval:
        rows.append(
            {
                **base,
                "kind": kind,
                "fromStatus": existing.get("clientApprovalStatus"),
                "toStatus": approval,
                "occurredAt": now,
                "occurredAtBasis": "detected",
                "dedupeKey": f"{prefix}:{kind}:{_utc_day(now)}",
            }
        )
    return rows


def _record_activity(db, pairs: list, upserted_ids: dict, existing_by_external_id: dict) -> None:
    """Writes the rows of one bulk write, each tied to its HaiVE record; a key already logged is left as it is."""
    try:
        now = _now()
        writes = []
        for index, (_op, rows) in enumerate(pairs):
            if not rows:
                continue
            entity_id = upserted_ids.get(index) or (existing_by_external_id.get(rows[0]["externalId"]) or {}).get("_id")
            for row in rows:
                doc = {**row, "createdAt": now}
                if entity_id is not None:
                    doc["entityId"] = str(entity_id)
                writes.append(UpdateOne({"dedupeKey": doc["dedupeKey"]}, {"$setOnInsert": doc}, upsert=True))
        if writes:
            db.crm_activities.bulk_write(writes, ordered=False)
    except Exception as exc:  # noqa: BLE001 - the log must never fail a sync (a duplicate key from two syncs at once lands here too)
        logger.warning("CRM activity log not fully written: %s", exc)


def _apply_quote_owners_to_deals(source: dict, owner_mapping_by_ref: dict) -> int:
    """No CRM sends an owner on its deals: a deal is owned by its latest quotation's salesperson once that
    salesperson is linked to a HaiVE user (Settings -> Deal Assignment). Never over a deal assigned by hand,
    one whose CRM did send an owner, or one owned some other way; marked so a later "shared account" can undo it."""
    if not owner_mapping_by_ref:
        return 0
    db = get_db()
    latest = db.crm_quotes.aggregate(
        [
            {"$match": {**_source_filter(source), "dealId": {"$nin": [None, ""]}, "quoteStatus": {"$ne": "voided"}}},
            {"$sort": {"createdAt": -1}},
            {"$group": {"_id": "$dealId", "owner": {"$first": "$quoteOwner"}}},
        ]
    )
    writes = []
    for row in latest:
        owner_ref = row.get("owner")
        owner_id = owner_mapping_by_ref.get(str(owner_ref)) if owner_ref else None
        if not owner_id or not ObjectId.is_valid(str(row["_id"])):
            continue
        writes.append(
            UpdateOne(
                {
                    "_id": ObjectId(str(row["_id"])),
                    "organizationId": source["organizationId"],
                    "ownerAssignedManually": {"$ne": True},
                    "externalOwnerRef": {"$in": [None, ""]},
                    "$or": [{"ownerId": {"$in": [None, ""]}}, {"ownerFromQuoteOwnerRef": {"$exists": True}}],
                },
                {"$set": {"ownerId": owner_id, "ownerFromQuoteOwnerRef": str(owner_ref)}},
            )
        )
    if not writes:
        return 0
    return db.crm_deals.bulk_write(writes, ordered=False).modified_count


# ---- deals -------------------------------------------------------------------


def _closed_at(new_closing: str | None, old_closing: str | None, tz_name: str | None, now: datetime | None = None) -> datetime:
    """When a deal that has just turned won/lost was closed. The CRM's own day when
    it dated the closing in that same change — a new closing date that isn't after
    today (Hoops dates a won sale by its job, even one read a few nights late) — at
    midday business time; otherwise now, when the sync saw it."""
    now = now or _now()
    if new_closing and new_closing != old_closing:
        try:
            at = _midday(tz_name or "Asia/Kolkata", new_closing)
        except ValueError:  # not a real day
            return now
        if at <= now:
            return at
    return now


def _deal_update(source, store_id, raw, existing_by_external_id, owner_mapping_by_ref, owner_label_by_ref, details=None, products=None, tz_name=None, first_import=False):
    c = to_canonical(raw, (source.get("fieldMappings") or {}).get("deals"))
    external_id = c.get("externalId")
    if not external_id:
        return None
    external_id = str(external_id)
    existing = existing_by_external_id.get(external_id)
    new_status = map_status(c.get("status"), source.get("statusMapping"))
    raw_closing = _day(c.get("closeDate"))
    fields = {
        **_source_filter(source),
        "sourceProvider": source["provider"],
        "externalId": external_id,
        "name": str(c.get("name") or "Untitled deal"),
        "dealStatus": new_status,
        "monetaryValue": _number(c.get("amount")),
        "expectedClosingDate": raw_closing,
        "stageId": str(c["stage"]) if c.get("stage") is not None else None,
        "pipelineId": str(c["pipeline"]) if c.get("pipeline") is not None else None,
    }
    if store_id:
        fields["storeId"] = store_id
    if details is not None:
        fields["sourceData"] = details
    # The product lines the CRM holds on the deal (only for CRMs that send them).
    # Not an "activity" field: a line being edited doesn't make the deal look freshly worked on.
    if products is not None:
        fields["products"] = products

    # When the deal was closed (closedAt, see the backend's deal.schema.ts) — the date
    # its revenue counts on. Set when a deal stored earlier changes to won/lost (see
    # _closed_at), cleared when it reopens. A deal that first arrives already closed
    # has no known closing time, so none is set (its closing date stands in) — unless
    # it has no closing date either and this isn't the first import: then it was
    # closed since the last sync, so it's dated when the sync saw it (as its activity
    # row is, _deal_activity). Without that it had no date at all, and every
    # "won this month" figure and dashboard silently left it out.
    # The expected closing date is left as the CRM has it. Until 2026-11-25 it was
    # stamped with today here instead, but the next sync wrote the CRM's forecast
    # back, so a deal expected in July and won in November went back to July.
    unset = {}
    if existing is not None and existing.get("dealStatus") != new_status:
        if new_status in ("won", "lost"):
            fields["closedAt"] = _closed_at(raw_closing, existing.get("expectedClosingDate"), tz_name)
        else:
            unset["closedAt"] = ""
    elif existing is None and new_status in ("won", "lost") and not raw_closing and not first_import:
        fields["closedAt"] = _now()

    owner = c.get("owner")
    if owner:
        fields["externalOwnerRef"] = str(owner)
        fields["externalOwnerProvider"] = source["provider"]
        label = owner_label_by_ref.get(str(owner))
        if label:
            fields["externalOwnerLabel"] = label
        mapped_owner_id = owner_mapping_by_ref.get(str(owner))
        # Never overwrite a deal an admin/manager explicitly assigned
        # (Deal.ownerAssignedManually) — that stays authoritative no matter
        # how many times sync runs again; only an unflagged deal (never
        # manually touched) ever gets a mapped owner applied here.
        if mapped_owner_id and not (existing and existing.get("ownerAssignedManually")):
            fields["ownerId"] = mapped_owner_id

    if existing is None or any(existing.get(f) != fields.get(f) for f in _DEAL_ACTIVITY_FIELDS):
        fields["lastActivityAt"] = _now()

    update = {"$set": fields, "$setOnInsert": {"createdAt": _parse_date(c.get("createdAt")) or _now()}}
    if unset:
        update["$unset"] = unset
    return UpdateOne({**_source_filter(source), "externalId": external_id}, update, upsert=True)


def _sync_deals(source: dict, adapter, seen_fields: set, tally: "_Tally | None" = None) -> int:
    db = get_db()
    organization_id = source["organizationId"]
    store_id = _default_store_id(organization_id)
    existing_by_external_id = {
        d["externalId"]: d
        for d in db.crm_deals.find(
            {**_source_filter(source), "externalId": {"$exists": True}},
            {"externalId": 1, "ownerAssignedManually": 1, **{f: 1 for f in _DEAL_ACTIVITY_FIELDS}},
        )
    }
    # ownerId exists only on an unambiguous mapping (exactly one linked
    # user — see deal-owner-mapping.service.ts's own comment); a mapping
    # linking more than one user has no ownerId at all and is deliberately
    # excluded here, not resolved to anything arbitrary.
    owner_mapping_by_ref = {
        m["externalOwnerRef"]: m["ownerId"]
        for m in db.crm_deal_owner_mappings.find(
            {"organizationId": organization_id, "provider": source["provider"], "ownerId": {"$exists": True, "$ne": None}},
            {"externalOwnerRef": 1, "ownerId": 1},
        )
    }
    owner_label_by_ref = {
        q["quoteOwner"]: q["quoteOwnerLabel"]
        for q in db.crm_quotes.find(
            {**_source_filter(source), "quoteOwner": {"$exists": True}, "quoteOwnerLabel": {"$exists": True, "$ne": None}},
            {"quoteOwner": 1, "quoteOwnerLabel": 1},
        )
    }
    first_import = _first_import(source)
    tz_name = _org_timezone(organization_id)
    synced = 0
    for rows in adapter.pages("deals"):
        for raw in rows[:_MAX_FIELD_SAMPLES]:
            seen_fields |= field_paths(raw)
        pairs = []
        for d in rows:
            op = _deal_update(
                source,
                store_id,
                d,
                existing_by_external_id,
                owner_mapping_by_ref,
                owner_label_by_ref,
                adapter.details("deals", d),
                adapter.products(d),
                tz_name=tz_name,
                first_import=first_import,
            )
            if not op:
                if tally:
                    tally.skip("deals", d, (source.get("fieldMappings") or {}).get("deals"))
                continue
            external_id = str(to_canonical(d, (source.get("fieldMappings") or {}).get("deals")).get("externalId"))
            if tally:
                tally.seen("deals", external_id)
            pairs.append((op, _deal_activity(source, d, existing_by_external_id.get(external_id), first_import, tz_name)))
        operations = [op for op, _rows in pairs]
        if operations:
            result = db.crm_deals.bulk_write(operations, ordered=False)
            synced += result.upserted_count + result.modified_count
            _record_activity(db, pairs, result.upserted_ids, existing_by_external_id)
    return synced


# ---- quotes ------------------------------------------------------------------


def _quote_update(source, raw, deal_native_id_by_external_id, existing_by_external_id, owner_mapping_by_ref=None, charges=None):
    c = to_canonical(raw, (source.get("fieldMappings") or {}).get("quotes"))
    external_id = c.get("externalId")
    if not external_id:
        return None
    external_id = str(external_id)
    deal_ref = c.get("dealRef")
    if isinstance(deal_ref, dict):
        deal_ref = deal_ref.get("id") or deal_ref.get("_id")
    deal_id = deal_native_id_by_external_id.get(str(deal_ref)) if deal_ref else None

    client_details = {
        k: v
        for k, v in {
            "companyName": c.get("customerCompany"),
            "contactName": c.get("customerName"),
            "email": c.get("customerEmail"),
            "phone": c.get("customerPhone"),
        }.items()
        if v
    }
    fields = {
        **_source_filter(source),
        "sourceProvider": source["provider"],
        "externalId": external_id,
        "quoteName": str(c.get("name") or "Untitled quote"),
        "quoteStatus": str(c.get("status") or "draft"),
        "clientApprovalStatus": str(c.get("approvalStatus") or "pending"),
        "quoteAmount": _number(c.get("amount")),
        "currency": str(c.get("currency") or "USD"),
        "expirationDate": _day(c.get("expirationDate")),
    }
    owner = c.get("owner")
    if isinstance(owner, dict):
        owner = owner.get("id") or owner.get("_id")
    if owner:
        fields["quoteOwner"] = str(owner)
        # The CRM owner already linked to a HaiVE user (Settings -> Deal Assignment)
        # owns this quotation too.
        mapped_owner_id = (owner_mapping_by_ref or {}).get(str(owner))
        if mapped_owner_id:
            fields["ownerUserId"] = mapped_owner_id
    if c.get("ownerName"):
        fields["quoteOwnerLabel"] = str(c["ownerName"])
    if deal_id:
        fields["dealId"] = str(deal_id)
    if c.get("number"):
        fields["quoteNumber"] = str(c["number"])
    if client_details:
        fields["clientDetails"] = client_details
    # The quotation's own tax and fee lines (only for CRMs that send them): with the deal's
    # product lines they are what the quotation's amount is made of.
    if charges is not None:
        fields["taxes"] = charges.get("taxes") or []
        fields["fees"] = charges.get("fees") or []

    existing = existing_by_external_id.get(external_id)
    if existing is None or any(existing.get(f) != fields.get(f) for f in _QUOTE_ACTIVITY_FIELDS):
        fields["lastActivityAt"] = _now()

    return UpdateOne(
        {**_source_filter(source), "externalId": external_id},
        {"$set": fields, "$setOnInsert": {"createdAt": _parse_date(c.get("createdAt")) or _now()}},
        upsert=True,
    )


def _sync_quotes(source: dict, adapter, seen_fields: set, tally: "_Tally | None" = None) -> int:
    db = get_db()
    organization_id = source["organizationId"]
    deal_native_id_by_external_id = {
        d["externalId"]: str(d["_id"])
        for d in db.crm_deals.find({**_source_filter(source), "externalId": {"$exists": True}}, {"externalId": 1})
    }
    existing_by_external_id = {
        q["externalId"]: q
        for q in db.crm_quotes.find(
            {**_source_filter(source), "externalId": {"$exists": True}}, {"externalId": 1, **{f: 1 for f in _QUOTE_ACTIVITY_FIELDS}}
        )
    }
    mapping = (source.get("fieldMappings") or {}).get("quotes") or {}
    # CRM owner -> HaiVE user, as linked in Settings -> Deal Assignment (shared
    # with deals). ownerId exists only on an unambiguous mapping (exactly one
    # linked user) — a mapping linking more than one user is excluded here,
    # same reasoning as _sync_deals' own owner_mapping_by_ref.
    quote_owner_mapping_by_ref = {
        m["externalOwnerRef"]: m["ownerId"]
        for m in db.crm_deal_owner_mappings.find(
            {"organizationId": source["organizationId"], "provider": source["provider"], "ownerId": {"$exists": True, "$ne": None}},
            {"externalOwnerRef": 1, "ownerId": 1},
        )
    }
    newly_approved: list[str] = []
    first_import = _first_import(source)
    synced = 0
    for rows in adapter.pages("quotes"):
        for raw in rows[:_MAX_FIELD_SAMPLES]:
            seen_fields |= field_paths(raw)
        operations = []
        pairs = []
        for raw in rows:
            op = _quote_update(
                source, raw, deal_native_id_by_external_id, existing_by_external_id, quote_owner_mapping_by_ref, adapter.charges(raw)
            )
            if not op:
                if tally:
                    tally.skip("quotes", raw, mapping)
                continue
            operations.append(op)
            c = to_canonical(raw, mapping)
            if tally:
                tally.seen("quotes", str(c.get("externalId")))
            deal_ref = c.get("dealRef")
            if isinstance(deal_ref, dict):
                deal_ref = deal_ref.get("id") or deal_ref.get("_id")
            deal_id = deal_native_id_by_external_id.get(str(deal_ref)) if deal_ref else None
            pairs.append((op, _quote_activity(source, raw, existing_by_external_id.get(str(c.get("externalId"))), first_import, deal_id)))
            if str(c.get("approvalStatus") or "pending") != "approved":
                continue
            existing = existing_by_external_id.get(str(c.get("externalId")))
            if existing is None or existing.get("clientApprovalStatus") != "approved":
                newly_approved.append(str(c.get("externalId")))
        if operations:
            result = db.crm_quotes.bulk_write(operations, ordered=False)
            synced += result.upserted_count + result.modified_count
            _record_activity(db, pairs, result.upserted_ids, existing_by_external_id)
    if newly_approved:
        _draft_invoices_for_newly_approved(db, source, newly_approved)
    try:
        _apply_quote_owners_to_deals(source, quote_owner_mapping_by_ref)
    except Exception as exc:  # noqa: BLE001 - owners are best-effort; the quotations are already stored
        logger.warning("Deal owners from quotations not applied: %s", exc)
    return synced


# ---- contacts & accounts -------------------------------------------------------


def _sync_simple(source: dict, adapter, module: str, collection: str, seen_fields: set, tally: "_Tally | None" = None) -> int:
    db = get_db()
    mapping = (source.get("fieldMappings") or {}).get(module) or {}
    synced = 0
    for rows in adapter.pages(module):
        for raw in rows[:_MAX_FIELD_SAMPLES]:
            seen_fields |= field_paths(raw)
        operations = []
        for raw in rows:
            c = to_canonical(raw, mapping)
            if not c.get("externalId"):
                if tally:
                    tally.skip(module, raw, mapping)
                continue
            if tally:
                tally.seen(module, str(c["externalId"]))
            fields = {k: v for k, v in c.items() if v not in (None, "") and k not in ("externalId", "createdAt")}
            if module == "contacts" and not fields.get("name"):
                fields["name"] = fields.get("email") or "Unnamed contact"
            if module == "accounts" and not fields.get("name"):
                fields["name"] = "Unnamed company"
            # When the CRM says when the record was created, that date is kept as its own field:
            # createdAt on records stored earlier is only when HaiVE first saw them.
            created = _parse_date(c.get("createdAt"))
            if created:
                fields["sourceCreatedAt"] = created
            operations.append(
                UpdateOne(
                    {**_source_filter(source), "externalId": str(c["externalId"])},
                    {
                        "$set": {**_source_filter(source), "sourceProvider": source["provider"], "externalId": str(c["externalId"]), **fields},
                        "$setOnInsert": {"createdAt": created or _now()},
                    },
                    upsert=True,
                )
            )
        if operations:
            result = db[collection].bulk_write(operations, ordered=False)
            synced += result.upserted_count + result.modified_count
    return synced


# ---- invoices for approved quotes (Phase 20a) --------------------------------


def _draft_invoice_for_approved_quote(db, organization_id: str, quote: dict) -> None:
    """Auto-drafts a royalty Invoice the moment a quote's clientApprovalStatus
    turns 'approved'. Carries over only real values (the quote's own amount);
    every invoice-specific field with no real source starts unset."""
    quote_id = str(quote["_id"])
    if db.royalty_invoices.find_one({"organizationId": organization_id, "quoteId": quote_id}):
        return
    deal = None
    deal_id = quote.get("dealId")
    if deal_id:
        try:
            deal = db.crm_deals.find_one({"_id": ObjectId(deal_id)})
        except Exception:
            deal = None
    counter = db.royalty_invoice_counters.find_one_and_update(
        {"organizationId": organization_id}, {"$inc": {"seq": 1}}, upsert=True, return_document=ReturnDocument.AFTER
    )
    now = _now()
    quote_amount = quote.get("quoteAmount") or 0
    fields: dict = {
        "organizationId": organization_id,
        "quoteId": quote_id,
        "invoiceNumber": f"INV-{counter['seq']:04d}",
        "invoiceDate": now,
        "originalValue": quote_amount,
        "currentValue": quote_amount,
        "currency": quote.get("currency") or "INR",
        "invoiceStatus": "draft",
        "voidStatus": False,
        "source": "auto_from_quote",
        "createdBy": "system:crm-sync",
        "createdAt": now,
        "updatedAt": now,
    }
    if deal:
        fields["dealId"] = str(deal["_id"])
        if deal.get("storeId"):
            fields["storeId"] = deal["storeId"]
        if deal.get("ownerId"):
            fields["salespersonId"] = deal["ownerId"]
    if quote.get("clientDetails"):
        fields["clientDetails"] = quote["clientDetails"]
    db.royalty_invoices.insert_one(fields)


def _draft_invoices_for_newly_approved(db, source: dict, external_ids: list[str]) -> None:
    for quote in db.crm_quotes.find({**_source_filter(source), "externalId": {"$in": external_ids}}):
        try:
            _draft_invoice_for_approved_quote(db, source["organizationId"], quote)
        except Exception:
            logger.exception("Auto-draft invoice failed for quote externalId=%s org=%s", quote.get("externalId"), source["organizationId"])


# ---- running a source ------------------------------------------------------------


_SAMPLES_PER_MODULE = 3
_MAX_SAMPLE_CHARS = 20_000


class _Recording:
    """An adapter that also keeps the first few records of each module it
    reads — what the mapping screen uses to suggest and preview field
    mappings. Everything else is the wrapped adapter's own behaviour."""

    def __init__(self, adapter):
        self._adapter = adapter
        self.samples: dict[str, list[dict]] = {}

    def __getattr__(self, name):
        return getattr(self._adapter, name)

    def pages(self, module: str):
        for rows in self._adapter.pages(module):
            kept = self.samples.setdefault(module, [])
            if len(kept) < _SAMPLES_PER_MODULE:
                kept.extend(rows[: _SAMPLES_PER_MODULE - len(kept)])
            yield rows


# ---- skipped records and records deleted in the CRM ---------------------------------
#
# A record the mapping can't give an ID to can't be stored (it would have nothing to be
# matched on next time). It used to vanish silently; now each sync run says how many were
# skipped and why (crm_sync_runs.failed / .failures, shown in Integrations -> History).
#
# A record deleted in the CRM used to stay in HaiVE for ever, still counted on every
# dashboard. For an adapter that reads its whole list every time (tracks_deletions — today
# Pantheras CRM), a record HaiVE holds that a complete read no longer returned is moved to
# crm_archived_records (kept whole, so it can be looked at or put back) and leaves the live
# collections, which every reader — dashboards, reports, the AI — then agrees on. Guards:
# only after a read that reached the end of the list (not one cut short by its page limit,
# and never an incremental or sample read); never when the read returned nothing; and never
# more than _MAX_REMOVED_SHARE of a module's records in one run (a token that suddenly sees
# less is far likelier than a mass deletion) — that is recorded on the run for a person to look at.

_MAX_FAILURE_SAMPLES = 20
_MAX_REMOVED_SHARE = 0.2
_MAX_REMOVED_ALWAYS_ALLOWED = 10
_COLLECTIONS = {"deals": "crm_deals", "quotes": "crm_quotes", "contacts": "crm_contacts", "accounts": "crm_accounts"}


class _Tally:
    """What one sync run did with each record: the IDs it stored, and the ones it couldn't."""

    def __init__(self):
        self.failed = 0
        self.failures: list[dict] = []
        self.ids: dict[str, set[str]] = {}
        self.removed: dict[str, int] = {}
        self.notes: list[str] = []

    def seen(self, module: str, external_id: str) -> None:
        self.ids.setdefault(module, set()).add(external_id)

    def skip(self, module: str, raw: dict, mapping: dict | None) -> None:
        self.failed += 1
        if len(self.failures) >= _MAX_FAILURE_SAMPLES:
            return
        path = (mapping or {}).get("externalId")
        label = to_canonical(raw, {"name": (mapping or {}).get("name")}).get("name") if (mapping or {}).get("name") else None
        self.failures.append(
            {
                "module": module,
                "reason": f"No record ID in the mapped field '{path}'" if path else "No field is mapped as the record ID",
                **({"record": str(label)[:80]} if label else {}),
            }
        )


def _archive_deleted(source: dict, module: str, seen_ids: set[str], tally: _Tally) -> int:
    db = get_db()
    collection = _COLLECTIONS[module]
    if not seen_ids:
        tally.notes.append(f"{module}: the CRM returned none, so nothing was treated as deleted.")
        return 0
    stored = list(db[collection].find({**_source_filter(source), "externalId": {"$exists": True}}, {"externalId": 1}))
    missing = [d["_id"] for d in stored if str(d.get("externalId")) not in seen_ids]
    if not missing:
        return 0
    if len(missing) > max(_MAX_REMOVED_ALWAYS_ALLOWED, int(len(stored) * _MAX_REMOVED_SHARE)):
        note = (
            f"{module}: {len(missing)} of {len(stored)} records HaiVE holds weren't returned by the CRM — more than expected, "
            "so none were removed. Check the connection's access; they are removed once a read confirms it."
        )
        logger.warning("CRM sync of %s: %s", source.get("label"), note)
        tally.notes.append(note)
        return 0
    now = _now()
    records = list(db[collection].find({"_id": {"$in": missing}, **_source_filter(source)}))
    db.crm_archived_records.insert_many(
        [
            {
                **_source_filter(source),
                "collection": collection,
                "externalId": r.get("externalId"),
                "reason": "deleted_in_crm",
                "archivedAt": now,
                "record": r,
            }
            for r in records
        ]
    )
    result = db[collection].delete_many({"_id": {"$in": [r["_id"] for r in records]}, **_source_filter(source)})
    tally.removed[module] = result.deleted_count
    logger.info("CRM sync of %s: %d %s deleted in the CRM were archived", source.get("label"), result.deleted_count, module)
    return result.deleted_count


def _archive_all_deleted(source: dict, adapter, tally: _Tally, modules: list[str]) -> None:
    if not getattr(adapter, "tracks_deletions", False) or adapter.incremental or adapter.sample_only:
        return
    for module in modules:
        if module not in _COLLECTIONS or module not in getattr(adapter, "complete", set()):
            continue
        try:
            _archive_deleted(source, module, tally.ids.get(module, set()), tally)
        except Exception as exc:  # noqa: BLE001 - the records are already synced; removal is retried next run
            logger.warning("Archiving %s deleted in %s failed: %s", module, source.get("label"), exc)
            tally.notes.append(f"{module}: records deleted in the CRM couldn't be removed this time ({exc.__class__.__name__}).")


def _save_samples(source: dict, samples: dict[str, list[dict]]) -> None:
    import json

    db = get_db()
    for module, records in samples.items():
        if not records:
            continue
        safe = [r for r in records if len(json.dumps(r, default=str)) <= _MAX_SAMPLE_CHARS]
        if safe:
            db.crm_source_samples.update_one(
                {**_source_filter(source), "module": module},
                {"$set": {**_source_filter(source), "module": module, "records": safe, "updatedAt": _now()}},
                upsert=True,
            )


def describe_failure(exc: Exception) -> dict:
    """A failed sync as three things: what to tell a person (never a raw
    exception), what kind of problem it is (so the screen can offer the right
    next step), and the technical detail for whoever has to debug it."""
    raw = f"{exc.__class__.__name__}: {exc}"[:8000]
    text = raw[:800].lower()
    # The kind is judged on the error as raised; what is stored is redacted.
    detail = redaction.scrub(raw, 800)
    if any(k in text for k in ("401", "403", "unauthor", "forbidden", "expired", "not connected", "no credentials", "invalid token", "rejected")):
        kind, message = "auth", "HaiVE couldn't sign in to this CRM. The connection may have expired or been revoked — reconnect it."
    elif "429" in text or "rate limit" in text or "too many requests" in text:
        kind, message = "rate_limit", "The CRM is limiting how fast HaiVE can read from it. The next sync will pick up where this one stopped."
    elif any(k in text for k in ("timeout", "timed out", "connection", "unreachable", "name resolution", "502", "503", "504")):
        kind, message = "unreachable", "The CRM couldn't be reached. This is usually temporary — try again in a few minutes."
    else:
        kind, message = "other", "The sync couldn't be completed. Try again; if it keeps failing, check the connection and the field mapping."
    return {"message": message, "kind": kind, "detail": detail}


def _record_run(source: dict, started: datetime, trigger: str, status_: str, counts: dict, failure: dict | None = None, tally: _Tally | None = None) -> None:
    try:
        get_db().crm_sync_runs.insert_one(
            {
                **_source_filter(source),
                "trigger": trigger,
                "status": status_,
                "startedAt": started,
                "finishedAt": _now(),
                "counts": counts,
                **(
                    {"failed": tally.failed, "failures": tally.failures, "removed": tally.removed, "notes": tally.notes}
                    if tally
                    else {}
                ),
                **({"error": failure["message"], "errorKind": failure["kind"], "errorDetail": failure["detail"]} if failure else {}),
            }
        )
    except Exception:  # noqa: BLE001 - history is a record of the sync, never a reason for it to fail
        logger.exception("Could not record the sync run for %s", source.get("label"))


# ---- nightly sync window (Hoops) -------------------------------------------------
#
# A source with sync.window — Hoops: {"timezone": "Australia/Sydney",
# "start": "19:00", "end": "05:00", "label": "AEST"}, set by the backend's
# provider catalog — is read at most once a night, inside that window,
# whoever asks: the scheduler, "Sync now", or a just-connected CRM. A night
# whose sync failed is retried an hour later, at most three tries a night.
# The backend shows the same schedule (backend/src/data-sources/sync-window.ts)
# — a change here needs the same there.

_WINDOW_RETRY_AFTER = timedelta(minutes=60)
_WINDOW_MAX_TRIES = 3


def _window(source: dict) -> dict | None:
    window = (source.get("sync") or {}).get("window")
    return window if isinstance(window, dict) and window.get("start") and window.get("end") else None


def _minutes(hhmm: str) -> int:
    hours, minutes = str(hhmm).split(":")
    return int(hours) * 60 + int(minutes)


def _window_tz(window: dict) -> tzinfo:
    """A real IANA zone (DST-aware) when the window carries one — e.g.
    Hoops's "Australia/Sydney", which observes AEDT (UTC+11) roughly
    Oct-Apr, not AEST (UTC+10) year-round, matching hoops.py's own
    business_zone() exactly. Falls back to the fixed utcOffsetMinutes only
    for a window saved before `timezone` existed (see provider-catalog.ts's
    own comment — both sides must stay in lockstep)."""
    name = window.get("timezone")
    if name:
        try:
            return ZoneInfo(name)
        except Exception:
            logger.warning("Unknown timezone %r on a sync window; falling back to utcOffsetMinutes", name)
    return timezone(timedelta(minutes=int(window.get("utcOffsetMinutes") or 0)))


def window_night(window: dict, at: datetime):
    """The night `at` falls in (the local date the window opened on), or None outside the window."""
    local = at.astimezone(_window_tz(window))
    now_m, start, end = local.hour * 60 + local.minute, _minutes(window["start"]), _minutes(window["end"])
    if start <= end:
        return local.date() if start <= now_m < end else None
    if now_m >= start:
        return local.date()
    if now_m < end:
        return local.date() - timedelta(days=1)
    return None


def _night_opens(window: dict, night) -> datetime:
    start = _minutes(window["start"])
    return datetime(night.year, night.month, night.day, start // 60, start % 60, tzinfo=_window_tz(window)).astimezone(timezone.utc)


def next_window_opening(window: dict, at: datetime) -> datetime:
    """When the next night's window opens after `at` (tonight's, if it hasn't opened yet)."""
    night = window_night(window, at)
    if night is not None:
        return _night_opens(window, night + timedelta(days=1))
    local_date = at.astimezone(_window_tz(window)).date()
    opens = _night_opens(window, local_date)
    return opens if opens > at else _night_opens(window, local_date + timedelta(days=1))


def window_opens_label(window: dict) -> str:
    """"7:00pm AEST" — when the window opens, as people read it."""
    hours, minutes = (int(p) for p in str(window['start']).split(':'))
    return f"{hours % 12 or 12}:{minutes:02d}{'am' if hours < 12 else 'pm'} {window.get('label') or ''}".strip()


def _window_block(source: dict, now: datetime) -> str | None:
    """Why this source mustn't be read right now, or None if it may be."""
    window = _window(source)
    if not window:
        return None
    name = source.get("label") or "This CRM"
    opens = window_opens_label(window)
    night = window_night(window, now)
    if night is None:
        return f"{name} allows HaiVE to read once a night, after {opens}. The next sync runs then by itself."
    last_ok = _parse_date((source.get("sync") or {}).get("lastSuccessAt"))
    if last_ok and window_night(window, last_ok) == night:
        return f"Already synced tonight — {name} allows one sync a night. The next one runs after {opens} tomorrow."
    return None


def _window_due(source: dict, now: datetime) -> bool:
    if _window_block(source, now):
        return False
    window = _window(source)
    night = window_night(window, now)
    last = _parse_date((source.get("sync") or {}).get("lastSyncAt"))
    if last is None or window_night(window, last) != night:
        return True
    # Tried tonight and it failed: again an hour later, a few times at most.
    tries = get_db().crm_sync_runs.count_documents(
        {**_source_filter(source), "startedAt": {"$gte": _night_opens(window, night)}, "trigger": {"$ne": "push"}}
    )
    return tries < _WINDOW_MAX_TRIES and now - last >= _WINDOW_RETRY_AFTER


# A "running" flag left behind by a crash (or, now, by a slow discover —
# see _sync_in_progress below) stops counting as in-progress after this long.
# One named constant so sync_source()'s own claim and discover_source()'s
# read-only check can never drift apart.
_RUNNING_STALE_AFTER = timedelta(minutes=45)


def _sync_in_progress(source: dict, now: datetime) -> bool:
    """Read-only mirror of sync_source()'s own atomic claim condition below —
    never writes anything, so discover_source() can check "is a sync already
    using this account's one-request-at-a-time budget" without disturbing
    sync_source()'s own run-tracking fields."""
    sync = source.get("sync") or {}
    if sync.get("lastStatus") != "running":
        return False
    running_since = _parse_date(sync.get("runningSince"))
    return running_since is None or now - running_since < _RUNNING_STALE_AFTER


def sync_source(source: dict, modules: tuple[str, ...] | None = None, trigger: str = "scheduled") -> dict:
    """Syncs one data source and records the outcome on it (last sync time,
    status, counts, error) and in its history (crm_sync_runs)."""
    db = get_db()
    wanted = [m for m in (modules or ("deals", "quotes", "contacts", "accounts")) if m in (source.get("modules") or [])]
    window = _window(source)
    if window:
        blocked = _window_block(source, _now())
        if blocked:
            return {"status": "deferred", "message": blocked, "nextRunAt": next_window_opening(window, _now()).isoformat()}
        # One sync at a time (Hoops refuses a second request while one runs); a
        # "running" left behind by a crash stops counting after _RUNNING_STALE_AFTER.
        claimed = db.crm_data_sources.find_one_and_update(
            {
                "_id": source["_id"],
                "$or": [{"sync.lastStatus": {"$ne": "running"}}, {"sync.runningSince": {"$lt": _now() - _RUNNING_STALE_AFTER}}],
            },
            {"$set": {"sync.lastStatus": "running", "sync.runningSince": _now()}},
        )
        if not claimed:
            return {"status": "deferred", "message": f"{source.get('label') or 'This CRM'} is already being synced.", "nextRunAt": None}
    else:
        # runningSince: a page's "being read now" line (and the live refresh) can tell a read in progress from a crashed one.
        db.crm_data_sources.update_one({"_id": source["_id"]}, {"$set": {"sync.lastStatus": "running", "sync.runningSince": _now()}})
    counts: dict[str, int] = {}
    seen: dict[str, set] = {}
    tally = _Tally()
    # Incremental CRMs: fetch only what changed since the *start* of the last
    # successful full run (not the newest timestamp seen — records edited while
    # that run was in progress would otherwise be skipped).
    started = _now()
    try:
        adapter = adapter_for(source)
        if adapter.incremental:
            adapter.since = _parse_date((source.get("sync") or {}).get("cursor"))
            # Records synced before their detail was kept: read everything once more.
            if (
                adapter.stores_details
                and adapter.rereads_for_details
                and db.crm_deals.find_one({**_source_filter(source), "sourceData": {"$exists": False}}, {"_id": 1})
            ):
                adapter.since = None
        if adapter.keeps_state:
            # Saved together with the cursor: without one (never synced, or the mapping changed) the adapter starts afresh.
            saved = (source.get("sync") or {}).get("adapterState")
            adapter.state = dict(saved) if adapter.since is not None and isinstance(saved, dict) else {}
        adapter = _Recording(adapter)
        for module in wanted:
            if module not in adapter.modules or not ((source.get("fieldMappings") or {}).get(module) or {}).get("externalId"):
                continue  # this CRM (or its mapping) doesn't provide the module
            seen[module] = set()
            if module == "deals":
                counts["deals"] = _sync_deals(source, adapter, seen[module], tally)
            elif module == "quotes":
                counts["quotes"] = _sync_quotes(source, adapter, seen[module], tally)
            elif module == "contacts":
                counts["contacts"] = _sync_simple(source, adapter, "contacts", "crm_contacts", seen[module], tally)
            elif module == "accounts":
                counts["accounts"] = _sync_simple(source, adapter, "accounts", "crm_accounts", seen[module], tally)
        _archive_all_deleted(source, adapter, tally, list(seen))
    except Exception as exc:  # recorded on the source, never raised into the scheduler
        # The organization is the data source's own. Does nothing with monitoring off.
        monitoring.job_failure("crm_sync", exc, organization_id=source.get("organizationId"))
        failure = describe_failure(exc)
        logger.warning("CRM sync of %s (org %s) failed: %s", source.get("label"), source.get("organizationId"), failure["detail"])
        db.crm_data_sources.update_one(
            {"_id": source["_id"]},
            {
                "$set": {
                    "sync.lastStatus": "error",
                    "sync.lastError": failure["message"],
                    "sync.lastErrorKind": failure["kind"],
                    "sync.lastErrorDetail": failure["detail"],
                    "sync.lastSyncAt": _now(),
                }
            },
        )
        _record_run(source, started, trigger, "error", counts, failure, tally)
        return {"status": "error", "error": failure["message"], "errorKind": failure["kind"], **counts}

    _save_samples(source, adapter.samples)
    _record_run(source, started, trigger, "ok", counts, tally=tally)
    update = {
        "sync.lastStatus": "ok",
        "sync.lastSyncAt": _now(),
        "sync.lastSuccessAt": _now(),
        "sync.lastCounts": counts,
        "sync.lastFailed": tally.failed,
        "sync.lastRemoved": tally.removed,
    }
    if adapter.incremental and modules is None:
        update["sync.cursor"] = started
        if adapter.keeps_state:
            update["sync.adapterState"] = adapter.state
    for module, paths in seen.items():
        if paths:
            update[f"availableFields.{module}"] = sorted(paths)[:500]
    db.crm_data_sources.update_one(
        {"_id": source["_id"]},
        {"$set": update, "$unset": {"sync.lastError": "", "sync.lastErrorKind": "", "sync.lastErrorDetail": ""}},
    )
    return {"status": "ok", **counts}


def discover_source(source: dict) -> dict:
    """The first look at a newly connected CRM, before anything is synced:
    proves the connection really reads data, and brings back a first page of
    each kind of record — how many, which fields they carry, and a few
    samples for the mapping screen. Writes no CRM records.

    For a one-request-at-a-time provider (a source with sync.window set —
    Hoops today), this politely steps aside if a sync is already using that
    budget rather than contending with it. Confirmed root cause of a real
    "HaiVE couldn't check the connection right now" report on a genuinely
    valid key: discover_source() and sync_source() share the same Hoops API
    key but, before this check, had no awareness of each other at all, so a
    connection check started while the scheduled nightly sync was mid-flight
    made Hoops' OWN 429 ("one request at a time per account" — hoops.py's
    own module comment) land on the discover call, which then retried for
    up to ~110s per list (hoops.py's _RETRY_WAITS) — twice over, once per
    list this function reads (transactions, customers) — easily exceeding
    even a generous external timeout. Failing fast here, before any Hoops
    request is attempted, avoids both the wasted wait and the needless extra
    load on the same rate limit the running sync is already using."""
    provider = source.get("provider") or "unknown"
    organization_id = source.get("organizationId")
    started = time.monotonic()

    def _done(result: dict, adapter_obj: object | None = None) -> dict:
        # requests_made only exists on HoopsAdapter's client today — a
        # structured "retry/request count" hint for the one provider this
        # actually matters for, never assumed to exist for any other.
        requests_made = getattr(getattr(adapter_obj, "client", None), "requests_made", None)
        logger.info(
            "CRM discover: provider=%s org=%s status=%s duration_ms=%d requests_made=%s",
            provider,
            organization_id,
            result.get("status"),
            round((time.monotonic() - started) * 1000),
            requests_made if requests_made is not None else "n/a",
        )
        return result

    window = _window(source)
    if window and _sync_in_progress(source, _now()):
        label = source.get("label") or "This CRM"
        return _done(
            {
                "status": "error",
                "kind": "busy",
                "message": f"{label} is already syncing right now — try the connection check again in a minute.",
                "detail": "A sync for this data source is currently running; Hoops allows only one request at a time per account.",
            }
        )
    try:
        adapter = adapter_for(source)
    except Exception as exc:  # noqa: BLE001
        return _done({"status": "error", **describe_failure(exc)})
    adapter.sample_only = True
    found: dict[str, dict] = {}
    samples: dict[str, list[dict]] = {}
    update: dict = {}
    for module in ("deals", "quotes", "contacts", "accounts"):
        if module not in adapter.modules:
            continue
        try:
            rows = next(iter(adapter.pages(module)), [])
        except Exception as exc:  # noqa: BLE001
            return _done({"status": "error", "module": module, **describe_failure(exc)}, adapter)
        paths: set[str] = set()
        for raw in rows[:_MAX_FIELD_SAMPLES]:
            paths |= field_paths(raw)
        found[module] = {"records": len(rows), "fields": len(paths)}
        samples[module] = rows[:_SAMPLES_PER_MODULE]
        if paths:
            update[f"availableFields.{module}"] = sorted(paths)[:500]
    _save_samples(source, samples)
    if update:
        get_db().crm_data_sources.update_one({"_id": source["_id"]}, {"$set": update})
    return _done({"status": "ok", "modules": found}, adapter)


def _syncable_sources(organization_id: str | None = None) -> list[dict]:
    query: dict = {"status": "active", "provider": {"$in": list(_SYNCABLE)}, "sync.enabled": {"$ne": False}}
    if organization_id:
        query["organizationId"] = organization_id
    # Nobody is working in an archived business, so its CRM isn't polled.
    archived = {str(org["_id"]) for org in get_db().organizations.find({"status": "archived"}, {"_id": 1})}
    return [source for source in get_db().crm_data_sources.find(query) if source.get("organizationId") not in archived]


def _due(source: dict) -> bool:
    if _window(source):
        return _window_due(source, _now())
    sync = source.get("sync") or {}
    last = _parse_date(sync.get("lastSyncAt"))
    interval = max(int(sync.get("intervalMinutes") or 10), 5)
    # A little slack so a 10-minute scheduler tick never skips a 10-minute source.
    return last is None or _now() - last >= timedelta(minutes=interval) - timedelta(seconds=60)


def sync_source_by_id(organization_id: str, data_source_id: str) -> dict:
    try:
        source = get_db().crm_data_sources.find_one({"_id": ObjectId(data_source_id), "organizationId": organization_id})
    except Exception:
        source = None
    if not source:
        return {"status": "error", "error": "Data source not found."}
    return sync_source(source, trigger="manual")


def discover_source_by_id(organization_id: str, data_source_id: str) -> dict:
    try:
        source = get_db().crm_data_sources.find_one({"_id": ObjectId(data_source_id), "organizationId": organization_id})
    except Exception:
        source = None
    if not source:
        return {"status": "error", "message": "Data source not found.", "kind": "other", "detail": ""}
    return discover_source(source)


def sync_org(organization_id: str) -> dict:
    """Every connected CRM of one organization, now (after connecting a CRM)."""
    return {str(s["_id"]): sync_source(s) for s in _syncable_sources(organization_id)}


def sync_due_for_org(organization_id: str) -> dict:
    """sync_all_due for one organization's own sources."""
    if not organization_id:
        return {}
    return {str(s["_id"]): sync_source(s) for s in _syncable_sources(organization_id) if _due(s)}


def sync_all_due() -> dict:
    """The scheduler's job — only sources read on a nightly window (Hoops), once a night.
    Every other CRM is read live, when a page that shows its data is opened (refresh_org_live)."""
    summary = {}
    for source in _syncable_sources():
        if _window(source) and _due(source):
            summary[str(source["_id"])] = sync_source(source)
    return summary


# ---- live reads, when a page is opened ---------------------------------------------------

# How fresh a source must be before a page open reads it again. A CRM that returns only what
# changed (Gorilla Dash) is cheap to ask often; one read in full each time (Pantheras CRM:
# 30-100 s per read) is asked less often, so busy pages never hammer its API.
LIVE_MIN_GAP_INCREMENTAL = timedelta(seconds=60)
LIVE_MIN_GAP_FULL = timedelta(minutes=3)
# A "running" left by a crashed read stops blocking after this.
_LIVE_RUNNING_STALE = timedelta(minutes=15)
_live_threads: dict[str, threading.Thread] = {}
_live_lock = threading.Lock()


def live_mode(source: dict) -> str:
    """'nightly' for a source read on its nightly window (Hoops), else 'live'."""
    return "nightly" if _window(source) else "live"


def _live_gap(source: dict) -> timedelta:
    try:
        incremental = bool(adapter_for(source).incremental)
    except Exception:
        incremental = False
    return LIVE_MIN_GAP_INCREMENTAL if incremental else LIVE_MIN_GAP_FULL


def _live_state(source: dict, refreshing: bool) -> dict:
    sync = source.get("sync") or {}
    last = _parse_date(sync.get("lastSyncAt"))
    window = _window(source)
    return {
        "id": str(source["_id"]),
        "provider": source.get("provider"),
        "label": source.get("label"),
        "mode": live_mode(source),
        "lastSyncAt": last.isoformat() if last else None,
        "lastStatus": sync.get("lastStatus"),
        "refreshing": refreshing,
        "nextNightlyAt": next_window_opening(window, _now()).isoformat() if window else None,
    }


def refresh_org_live(organization_id: str) -> dict:
    """A page showing this business's CRM data was opened: read every live source that is
    stale, in the background, and say what is being read. Returns at once — the page shows
    what it has and updates itself when the reads finish. Nightly sources (Hoops) are never
    read here; a source already being read, or read moments ago, is left alone."""
    now = _now()
    states = []
    db = get_db()
    for source in _syncable_sources(organization_id):
        key = str(source["_id"])
        if _window(source):
            states.append(_live_state(source, False))
            continue
        sync = source.get("sync") or {}
        last = _parse_date(sync.get("lastSyncAt"))
        with _live_lock:
            busy = key in _live_threads and _live_threads[key].is_alive()
        if busy:
            states.append(_live_state(source, True))
            continue
        if last and now - last < _live_gap(source):
            states.append(_live_state(source, False))
            continue
        # One read at a time per source, across every process: claim it.
        claimed = db.crm_data_sources.find_one_and_update(
            {
                "_id": source["_id"],
                "$or": [{"sync.lastStatus": {"$ne": "running"}}, {"sync.runningSince": {"$lt": now - _LIVE_RUNNING_STALE}}],
            },
            {"$set": {"sync.lastStatus": "running", "sync.runningSince": now}},
        )
        if not claimed:
            states.append(_live_state(source, True))
            continue

        def run(src: dict = source, src_key: str = key) -> None:
            try:
                sync_source(src, trigger="live")
            except Exception as exc:  # sync_source records its own failures; this is a last resort
                logger.warning("Live read of %s failed: %s", src_key, exc)
            finally:
                with _live_lock:
                    _live_threads.pop(src_key, None)

        thread = threading.Thread(target=run, name=f"crm-live-{key}", daemon=True)
        with _live_lock:
            _live_threads[key] = thread
        thread.start()
        states.append(_live_state(source, True))
    return {"sources": states}


# ---- names kept for existing callers (routes/sync.py, main.py) -------------------


def sync_deals_for_org(organization_id: str) -> int:
    return sum(int(sync_source(s, ("deals",)).get("deals", 0)) for s in _syncable_sources(organization_id))


def sync_quotes_for_org(organization_id: str) -> int:
    return sum(int(sync_source(s, ("quotes",)).get("quotes", 0)) for s in _syncable_sources(organization_id))


def sync_all_orgs() -> dict:
    return sync_all_due()


def sync_all_quote_orgs() -> dict:
    # Quotes now sync together with each source's other modules (sync_all_due).
    return {}
