"""Answers sales questions from the CRM records HaiVE has synced: how many
leads, the pipeline, pending deals, expected revenue, quotations awaiting
approval, who needs a follow-up, which contacts nobody has reached yet, and
what needs attention.

Why a tool of its own: crm_deal / crm_quote pass one page of the CRM's own API
through to the model (25 rows, no totals), and crm_source_records lists
records. Neither can say "how many" or "how much" without the model guessing
from a partial page. This tool counts and sums every synced record of one data
source and says how fresh that copy is.

Rules it keeps:
- The organization comes from the request context only, never from the model.
- One data source at a time — the one chosen for dashboards unless the user
  names another — so two CRMs' figures are never added together (the same rule
  as the backend's dataSourceScopePlugin).
- Who may see what follows app.tools.team_visibility (the backend's
  TeamScopeService): owners/admins see every deal, quotation and task; a store
  manager their store's people; everyone else their own. Contacts carry no
  owner and are shown as crm_source_records shows them.
- Figures are what the CRM sent: no probabilities, no invented weighting. When
  a source can't answer (no separate leads module, no deal values) it says so.
- Won and lost deals are dated as the dashboards date them
  (backend crm/deal-filter.util.ts): the day of closedAt, else the expected
  closing date.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from bson import ObjectId
from bson.errors import InvalidId

from app.memory.mongo_client import get_db
from app.tools.team_visibility import viewer

logger = logging.getLogger(__name__)

QUESTIONS = (
    "overview",
    "pending_deals",
    "expected_revenue",
    "quotes_awaiting_approval",
    "follow_ups",
    "uncontacted",
    "attention",
    "revenue_history",
)

SPEC = {
    "name": "crm_pipeline_summary",
    "description": (
        "Real counts, totals and lists from the business's synced CRM (Pantheras CRM, Hoops, HubSpot… — the one "
        "chosen for dashboards unless 'source' names another). Use it for: how many leads/contacts/deals there are "
        "(overview), the sales pipeline and its value (overview), which deals are pending (pending_deals), expected "
        "revenue (expected_revenue), quotations awaiting approval (quotes_awaiting_approval), which customers need "
        "a follow-up (follow_ups), which leads/contacts have not been contacted (uncontacted), what needs attention "
        "(attention), and won revenue by month (revenue_history). Every answer says which CRM it came from and when "
        "it was last synced — repeat that to the user. Prefer this over crm_deal/crm_quote for any count, total or "
        "'which … need …' question; never estimate a figure this tool didn't return."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "question": {"type": "string", "enum": list(QUESTIONS)},
            "source": {"type": "string", "description": "A CRM's name or key (e.g. 'Pantheras', 'hoops'). Omit for the dashboard's CRM."},
            "days": {
                "type": "integer",
                "minimum": 1,
                "maximum": 365,
                "description": (
                    "expected_revenue: how far ahead to look (default 90). attention/follow_ups: how many days without "
                    "a change makes a deal or quotation stale (default 14 / 7). revenue_history: ignored (6 months)."
                ),
            },
            "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "Most records listed (default 15)."},
        },
        "required": ["question"],
    },
}

# Approval words that mean the customer has answered; anything else on a sent quotation is still awaiting.
_APPROVAL_DONE = {"approved", "accepted", "rejected", "declined", "lost"}
# Never a sent quotation (crm_mongo_sync._is_sent_quote_status).
_NOT_SENT = {"draft", "voided"}
# backend/src/data-sources/scope-currency.ts currencyOf(): set on the source, else the provider's, else INR.
_PROVIDER_CURRENCY = {"hoops": "AUD"}
_CONTACT_SCAN_LIMIT = 20_000


# ---- context --------------------------------------------------------------------


def _org_timezone(db, organization_id: str) -> str:
    try:
        org = db.organizations.find_one({"_id": ObjectId(organization_id)}, {"timezone": 1}) or {}
    except (InvalidId, TypeError):
        org = {}
    return org.get("timezone") or "Asia/Kolkata"


def _usable_sources(db, organization_id: str) -> list[dict]:
    return list(db.crm_data_sources.find({"organizationId": organization_id, "status": {"$ne": "disconnected"}}))


def _choose_source(sources: list[dict], wanted: str | None) -> tuple[dict | None, str | None]:
    """(source, problem). Named: that source. Otherwise the dashboard's default."""
    if wanted:
        w = wanted.strip().lower()
        exact = [s for s in sources if w in (str(s["_id"]), str(s.get("key", "")).lower(), str(s.get("label", "")).lower())]
        loose = [s for s in sources if w in str(s.get("label", "")).lower() or w in str(s.get("provider", "")).lower()]
        match = exact[0] if exact else (loose[0] if len(loose) == 1 else None)
        if not match:
            names = ", ".join(str(s.get("label")) for s in sources) or "none"
            return None, f"No connected CRM matches '{wanted}'. Connected: {names}."
        return match, None
    default = next((s for s in sources if s.get("isDefault")), None)
    if default:
        return default, None
    external = [s for s in sources if s.get("provider") != "haive_native"]
    if len(external) == 1:
        return external[0], None
    if not sources:
        return None, "No CRM is connected yet. Ask the user to connect one on the Integrations page."
    return None, "Several CRMs are connected and none is the default — ask which one: " + ", ".join(str(s.get("label")) for s in sources) + "."


def _currency(source: dict) -> str:
    set_ = (source.get("metadata") or {}).get("currency")
    return str(set_ or _PROVIDER_CURRENCY.get(str(source.get("provider")), "INR")).upper()


def _freshness(source: dict) -> str:
    if source.get("provider") == "haive_native":
        return "records created in HaiVE (always current)"
    sync = source.get("sync") or {}
    last = sync.get("lastSuccessAt") or sync.get("lastSyncAt")
    if not last:
        return "not synced yet — no records have been read from this CRM"
    text = f"last synced {_iso(last)}"
    if sync.get("lastStatus") == "error":
        text += f"; the latest sync FAILED ({sync.get('lastError') or 'see Integrations'}), so figures may be out of date"
    elif sync.get("lastStatus") == "running":
        text += "; a sync is running now"
    return text


def _start_refresh(organization_id: str, source: dict) -> None:
    """Asks for a background read of stale live sources (the same call a page open makes).
    Never waits and never fails the answer: the figures below are the current copy."""
    if source.get("provider") == "haive_native":
        return
    try:
        from app.integrations.crm_mongo_sync import refresh_org_live

        refresh_org_live(organization_id)
    except Exception as exc:  # noqa: BLE001 - freshness is best effort
        logger.info("Live refresh before crm_pipeline_summary didn't start: %s", exc)


# ---- values -----------------------------------------------------------------------


def _aware(value) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


def _iso(value) -> str | None:
    at = _aware(value)
    return at.strftime("%Y-%m-%d %H:%M UTC") if at else None


def _ymd(value) -> str | None:
    return value[:10] if isinstance(value, str) and re.match(r"^\d{4}-\d{2}-\d{2}", value) else None


def _money(value) -> float:
    try:
        return round(float(value or 0), 2)
    except (TypeError, ValueError):
        return 0.0


def _closed_day(deal: dict, tz: ZoneInfo) -> str | None:
    """deal-filter.util.ts: a won/lost deal's day is closedAt's day in the business's zone, else its expected closing date."""
    at = _aware(deal.get("closedAt"))
    if at:
        return at.astimezone(tz).strftime("%Y-%m-%d")
    return _ymd(deal.get("expectedClosingDate"))


def _days_since(value, now: datetime) -> int | None:
    at = _aware(value)
    return max((now - at).days, 0) if at else None


def _deal_row(d: dict, today: str, now: datetime) -> dict:
    close = _ymd(d.get("expectedClosingDate"))
    row = {
        "name": d.get("name"),
        "value": _money(d.get("monetaryValue")),
        "status": d.get("dealStatus"),
        "stage": d.get("stageId"),
        "expectedClose": close,
        "owner": d.get("externalOwnerLabel") or d.get("externalOwnerRef"),
        "daysSinceLastChange": _days_since(d.get("lastActivityAt") or d.get("createdAt"), now),
        "id": d.get("externalId") or str(d.get("_id")),
    }
    if d.get("dealStatus") == "open" and close and close < today:
        row["overdue"] = True
    return {k: v for k, v in row.items() if v not in (None, "")}


def _quote_row(q: dict, today: str, now: datetime) -> dict:
    client = q.get("clientDetails") or {}
    expires = _ymd(q.get("expirationDate"))
    row = {
        "number": q.get("quoteNumber"),
        "name": q.get("quoteName"),
        "customer": client.get("companyName") or client.get("contactName"),
        "email": client.get("email"),
        "amount": _money(q.get("quoteAmount")),
        "status": q.get("quoteStatus"),
        "approval": q.get("clientApprovalStatus"),
        "created": _ymd(_iso(q.get("createdAt")) or ""),
        "expires": expires,
        "daysSinceLastChange": _days_since(q.get("lastActivityAt") or q.get("createdAt"), now),
        "id": q.get("externalId") or str(q.get("_id")),
    }
    if expires and expires < today:
        row["expired"] = True
    return {k: v for k, v in row.items() if v not in (None, "")}


# ---- reading -------------------------------------------------------------------------


class _Reader:
    """Every query of one answer: one organization, one source, the caller's visibility."""

    def __init__(self, db, organization_id: str, source: dict, people: list[str] | None):
        self.db = db
        self.org = organization_id
        self.source_id = str(source["_id"])
        self.native = source.get("provider") == "haive_native"
        self.people = people

    def _scope(self) -> dict:
        if self.native:
            # Records with no source tag are the HaiVE workspace's (data-source-scope.plugin.ts).
            return {"organizationId": self.org, "$or": [{"dataSourceId": self.source_id}, {"dataSourceId": {"$exists": False}}]}
        return {"organizationId": self.org, "dataSourceId": self.source_id}

    def _and(self, *parts: dict) -> dict:
        parts = [p for p in parts if p]
        return parts[0] if len(parts) == 1 else {"$and": parts}

    def deals(self, extra: dict | None = None, fields: tuple[str, ...] = ()) -> list[dict]:
        owner = {"ownerId": {"$in": self.people}} if self.people is not None else {}
        projection = {f: 1 for f in ("name", "monetaryValue", "dealStatus", "stageId", "expectedClosingDate", "closedAt",
                                      "lastActivityAt", "createdAt", "externalId", "externalOwnerLabel", "externalOwnerRef", *fields)}
        return list(self.db.crm_deals.find(self._and(self._scope(), owner, extra or {}), projection))

    def quotes(self, extra: dict | None = None) -> list[dict]:
        owner = {"ownerUserId": {"$in": self.people}} if self.people is not None else {}
        projection = {f: 1 for f in ("quoteName", "quoteNumber", "quoteAmount", "quoteStatus", "clientApprovalStatus", "clientDetails",
                                      "expirationDate", "createdAt", "lastActivityAt", "externalId")}
        return list(self.db.crm_quotes.find(self._and(self._scope(), owner, extra or {}), projection))

    def awaiting_quotes(self) -> list[dict]:
        return [
            q
            for q in self.quotes()
            if str(q.get("quoteStatus") or "draft").lower() not in _NOT_SENT
            and str(q.get("clientApprovalStatus") or "pending").lower() not in _APPROVAL_DONE
        ]

    def contacts_count(self) -> int:
        return self.db.crm_contacts.count_documents(self._scope())

    def open_tasks(self) -> list[dict]:
        # HaiVE's own follow-up tasks (customer_tasks) — the business's, not one CRM's.
        query: dict = {"organizationId": self.org, "status": "open"}
        if self.people is not None:
            query["assigneeId"] = {"$in": self.people}
        return list(self.db.customer_tasks.find(query, {"title": 1, "dueDate": 1, "assigneeName": 1, "customerKeys": 1, "priority": 1}))


# ---- answers -------------------------------------------------------------------------


def _overview(r: _Reader, source: dict, today: str, month: str, now: datetime, tz: ZoneInfo) -> dict:
    deals = r.deals()
    open_deals = [d for d in deals if d.get("dealStatus") == "open"]
    won_month = [d for d in deals if d.get("dealStatus") == "won" and (_closed_day(d, tz) or "").startswith(month)]
    lost_month = [d for d in deals if d.get("dealStatus") == "lost" and (_closed_day(d, tz) or "").startswith(month)]
    won_all = [d for d in deals if d.get("dealStatus") == "won"]
    awaiting = r.awaiting_quotes()
    tasks = r.open_tasks()
    terms = source.get("terminology") or {}
    deal_word = terms.get("deal") or "Deal"
    modules = source.get("modules") or []
    contacts = r.contacts_count() if "contacts" in modules or r.native else None
    leads_note = (
        f"{source.get('label')} has no separate leads module: its open {deal_word.lower()}s are its pipeline"
        + (f", and it holds {contacts} contacts (use question 'uncontacted' for those nobody has quoted yet)." if contacts is not None else ".")
    )
    return {
        "leads": leads_note,
        "contacts": contacts,
        "deals": {
            "open": len(open_deals),
            "openValue": round(sum(_money(d.get("monetaryValue")) for d in open_deals), 2),
            "openOverdue": sum(1 for d in open_deals if (_ymd(d.get("expectedClosingDate")) or "9999") < today),
            "wonThisMonth": len(won_month),
            "wonValueThisMonth": round(sum(_money(d.get("monetaryValue")) for d in won_month), 2),
            "lostThisMonth": len(lost_month),
            # Every won deal, whenever it closed: "won this month" alone left the rest unseen.
            "wonAllTime": len(won_all),
            "wonValueAllTime": round(sum(_money(d.get("monetaryValue")) for d in won_all), 2),
            # Won with no date anywhere (no closing time, no expected closing date): in no month's figure.
            "wonWithNoDate": sum(1 for d in won_all if not _closed_day(d, tz)),
            "total": len(deals),
        },
        "quotationsAwaitingApproval": {"count": len(awaiting), "value": round(sum(_money(q.get("quoteAmount")) for q in awaiting), 2)},
        "openFollowUpTasks": {
            "count": len(tasks),
            "overdue": sum(1 for t in tasks if (_aware(t.get("dueDate")) or now + timedelta(days=1)) < now),
        },
        "pipelineByStage": _by_stage(open_deals),
    }


def _by_stage(open_deals: list[dict]) -> list[dict]:
    stages: dict[str, dict] = {}
    for d in open_deals:
        key = str(d.get("stageId") or "no stage")
        s = stages.setdefault(key, {"stage": key, "deals": 0, "value": 0.0})
        s["deals"] += 1
        s["value"] = round(s["value"] + _money(d.get("monetaryValue")), 2)
    return sorted(stages.values(), key=lambda s: -s["value"])[:15]


def _pending(r: _Reader, today: str, now: datetime, limit: int) -> dict:
    open_deals = r.deals({"dealStatus": "open"})
    open_deals.sort(key=lambda d: (_ymd(d.get("expectedClosingDate")) or "9999-99-99", -_money(d.get("monetaryValue"))))
    return {
        "openDeals": len(open_deals),
        "openValue": round(sum(_money(d.get("monetaryValue")) for d in open_deals), 2),
        "overdue": sum(1 for d in open_deals if (_ymd(d.get("expectedClosingDate")) or "9999") < today),
        "listedBy": "expected closing date, soonest (and overdue) first",
        "deals": [_deal_row(d, today, now) for d in open_deals[:limit]],
    }


def _expected_revenue(r: _Reader, today: str, month: str, days: int, now: datetime, tz: ZoneInfo) -> dict:
    deals = r.deals()
    horizon = (now.astimezone(tz) + timedelta(days=days)).strftime("%Y-%m-%d")
    by_month: dict[str, dict] = {}
    overdue = {"deals": 0, "value": 0.0}
    undated = {"deals": 0, "value": 0.0}
    for d in deals:
        if d.get("dealStatus") != "open":
            continue
        close, value = _ymd(d.get("expectedClosingDate")), _money(d.get("monetaryValue"))
        bucket = undated if not close else overdue if close < today else by_month.setdefault(close[:7], {"deals": 0, "value": 0.0}) if close <= horizon else None
        if bucket is not None:
            bucket["deals"] += 1
            bucket["value"] = round(bucket["value"] + value, 2)
    won_month = [d for d in deals if d.get("dealStatus") == "won" and (_closed_day(d, tz) or "").startswith(month)]
    return {
        "basis": (
            "Unweighted: the full value of each open deal in the month the CRM expects it to close. The CRM sends no win "
            "probabilities, so none are applied."
        ),
        "window": f"{today} to {horizon}",
        "expectedInWindow": round(sum(b["value"] for b in by_month.values()), 2),
        "byMonth": [{"month": m, **v} for m, v in sorted(by_month.items())],
        "pastExpectedCloseStillOpen": overdue,
        "openWithNoCloseDate": undated,
        "alreadyWonThisMonth": {"deals": len(won_month), "value": round(sum(_money(d.get("monetaryValue")) for d in won_month), 2)},
    }


def _awaiting(r: _Reader, today: str, now: datetime, limit: int) -> dict:
    awaiting = r.awaiting_quotes()
    awaiting.sort(key=lambda q: _aware(q.get("createdAt")) or now)
    soon = (now + timedelta(days=7)).strftime("%Y-%m-%d")
    return {
        "basis": "Sent quotations (not draft or voided) the customer has not yet approved or rejected.",
        "count": len(awaiting),
        "value": round(sum(_money(q.get("quoteAmount")) for q in awaiting), 2),
        "expired": sum(1 for q in awaiting if (_ymd(q.get("expirationDate")) or "9999") < today),
        "expiringWithin7Days": sum(1 for q in awaiting if today <= (_ymd(q.get("expirationDate")) or "0000") <= soon),
        "listedBy": "oldest first",
        "quotations": [_quote_row(q, today, now) for q in awaiting[:limit]],
    }


def _follow_ups(r: _Reader, today: str, now: datetime, days: int, limit: int) -> dict:
    tasks = r.open_tasks()
    due_by = now + timedelta(days=7)
    task_rows = []
    for t in tasks:
        due = _aware(t.get("dueDate"))
        if due and due <= due_by:
            task_rows.append(
                {
                    "task": t.get("title"),
                    "due": due.strftime("%Y-%m-%d"),
                    "overdue": due < now,
                    "assignee": t.get("assigneeName"),
                    "customer": next((k[2:] for k in t.get("customerKeys") or [] if isinstance(k, str) and k.startswith("e:")), None),
                }
            )
    task_rows.sort(key=lambda t: t["due"])
    stale_quotes = [q for q in r.awaiting_quotes() if (_days_since(q.get("lastActivityAt") or q.get("createdAt"), now) or 0) >= days]
    stale_quotes.sort(key=lambda q: -_money(q.get("quoteAmount")))
    overdue_deals = [d for d in r.deals({"dealStatus": "open"}) if (_ymd(d.get("expectedClosingDate")) or "9999") < today]
    overdue_deals.sort(key=lambda d: -_money(d.get("monetaryValue")))
    return {
        "basis": (
            f"(1) HaiVE follow-up tasks overdue or due in the next 7 days; (2) quotations awaiting the customer's answer "
            f"with no change for {days}+ days; (3) open deals past their expected closing date."
        ),
        "tasks": {"count": len(task_rows), "items": task_rows[:limit]},
        "quotationsWaitingOnCustomer": {"count": len(stale_quotes), "items": [_quote_row(q, today, now) for q in stale_quotes[:limit]]},
        "dealsPastExpectedClose": {"count": len(overdue_deals), "items": [_deal_row(d, today, now) for d in overdue_deals[:limit]]},
    }


def _uncontacted(r: _Reader, limit: int) -> dict:
    db = r.db
    # Reached = quoted (any quotation of the business, from any CRM or HaiVE) or given a HaiVE follow-up task.
    quoted = {str(e).strip().lower() for e in db.crm_quotes.distinct("clientDetails.email", {"organizationId": r.org}) if e}
    tasked = {
        str(k)[2:].strip().lower()
        for k in db.customer_tasks.distinct("customerKeys", {"organizationId": r.org})
        if isinstance(k, str) and k.startswith("e:")
    }
    reached = quoted | tasked
    cursor = (
        db.crm_contacts.find(r._scope(), {"name": 1, "email": 1, "phone": 1, "company": 1, "sourceCreatedAt": 1, "createdAt": 1})
        .sort("createdAt", -1)
        .limit(_CONTACT_SCAN_LIMIT + 1)
    )
    scanned = list(cursor)
    truncated = len(scanned) > _CONTACT_SCAN_LIMIT
    scanned = scanned[:_CONTACT_SCAN_LIMIT]
    no_email = [c for c in scanned if not c.get("email")]
    not_reached = [c for c in scanned if c.get("email") and str(c["email"]).strip().lower() not in reached]
    return {
        "basis": (
            "Contacts whose email has never received a quotation in HaiVE's records and has no HaiVE follow-up task. "
            "Calls, emails or notes made only inside the CRM are not visible here, so treat this as 'no quotation or "
            "task yet', not proof nobody spoke to them."
        ),
        "contactsChecked": len(scanned) - len(no_email),
        "notYetReached": len(not_reached),
        "contactsWithoutEmail": len(no_email),
        **({"note": f"Only the newest {_CONTACT_SCAN_LIMIT} contacts were checked."} if truncated else {}),
        "listedBy": "newest first",
        "contacts": [
            {k: v for k, v in {"name": c.get("name"), "email": c.get("email"), "phone": c.get("phone"), "company": c.get("company"),
                               "added": _ymd(_iso(c.get("sourceCreatedAt") or c.get("createdAt")) or "")}.items() if v}
            for c in not_reached[:limit]
        ],
    }


def _attention(r: _Reader, today: str, now: datetime, days: int, limit: int) -> dict:
    open_deals = r.deals({"dealStatus": "open"})
    items: list[dict] = []
    for d in open_deals:
        reasons = []
        close = _ymd(d.get("expectedClosingDate"))
        if close and close < today:
            reasons.append(f"past its expected closing date ({close})")
        idle = _days_since(d.get("lastActivityAt") or d.get("createdAt"), now)
        if idle is not None and idle >= days:
            reasons.append(f"no change for {idle} days")
        if reasons:
            items.append({"kind": "deal", "reasons": reasons, **_deal_row(d, today, now)})
    soon = (now + timedelta(days=7)).strftime("%Y-%m-%d")
    for q in r.awaiting_quotes():
        expires = _ymd(q.get("expirationDate"))
        reasons = []
        if expires and expires < today:
            reasons.append(f"expired on {expires} without an answer")
        elif expires and expires <= soon:
            reasons.append(f"expires on {expires}")
        idle = _days_since(q.get("lastActivityAt") or q.get("createdAt"), now)
        if idle is not None and idle >= days:
            reasons.append(f"waiting on the customer for {idle} days")
        if reasons:
            items.append({"kind": "quotation", "reasons": reasons, **_quote_row(q, today, now)})
    items.sort(key=lambda i: -(i.get("value") or i.get("amount") or 0))
    tasks = r.open_tasks()
    return {
        "basis": f"Open deals past their expected close or unchanged {days}+ days; quotations awaiting approval that expired, expire within 7 days or have waited {days}+ days. Highest value first.",
        "count": len(items),
        "valueAtStake": round(sum(i.get("value") or i.get("amount") or 0 for i in items), 2),
        "overdueFollowUpTasks": sum(1 for t in tasks if (_aware(t.get("dueDate")) or now + timedelta(days=1)) < now),
        "items": items[:limit],
    }


def _revenue_history(r: _Reader, tz: ZoneInfo, now: datetime) -> dict:
    local = now.astimezone(tz)
    months = []
    y, m = local.year, local.month
    for _ in range(6):
        months.append(f"{y:04d}-{m:02d}")
        y, m = (y - 1, 12) if m == 1 else (y, m - 1)
    months.reverse()
    totals = {mo: {"month": mo, "wonDeals": 0, "wonValue": 0.0, "lostDeals": 0} for mo in months}
    undated = {"wonDeals": 0, "wonValue": 0.0}
    for d in r.deals({"dealStatus": {"$in": ["won", "lost"]}}):
        day = _closed_day(d, tz)
        if not day and d.get("dealStatus") == "won":
            # No date to put it in a month: counted here, never silently dropped.
            undated["wonDeals"] += 1
            undated["wonValue"] = round(undated["wonValue"] + _money(d.get("monetaryValue")), 2)
            continue
        row = totals.get((day or "")[:7])
        if not row:
            continue
        if d.get("dealStatus") == "won":
            row["wonDeals"] += 1
            row["wonValue"] = round(row["wonValue"] + _money(d.get("monetaryValue")), 2)
        else:
            row["lostDeals"] += 1
    result = {"basis": "Won deals by the month they were closed (the dashboards' rule).", "months": list(totals.values())}
    if undated["wonDeals"]:
        result["wonWithNoDate"] = {**undated, "note": "Won, but the CRM gives no closing date, so they are in no month above. Mention them."}
    return result


# ---- entry -------------------------------------------------------------------------------


def run(tool_input: dict, context: dict, now: datetime | None = None) -> str:
    organization_id = context.get("organization_id")
    if not organization_id:
        return "No organization context available."
    question = tool_input.get("question") or "overview"
    if question not in QUESTIONS:
        return f"Unknown question '{question}'. Choose one of: {', '.join(QUESTIONS)}."
    db = get_db()
    source, problem = _choose_source(_usable_sources(db, organization_id), tool_input.get("source"))
    if not source:
        return problem or "No CRM data source found."
    _start_refresh(organization_id, source)

    visible = viewer(context.get("user_id", ""), organization_id)
    people = visible.get("people")
    reader = _Reader(db, organization_id, source, people)
    tz = ZoneInfo(_org_timezone(db, organization_id))
    now = now or datetime.now(timezone.utc)
    local = now.astimezone(tz)
    today, month = local.strftime("%Y-%m-%d"), local.strftime("%Y-%m")
    limit = max(1, min(int(tool_input.get("limit") or 15), 50))
    days = tool_input.get("days")

    if question == "overview":
        body = _overview(reader, source, today, month, now, tz)
    elif question == "pending_deals":
        body = _pending(reader, today, now, limit)
    elif question == "expected_revenue":
        body = _expected_revenue(reader, today, month, int(days or 90), now, tz)
    elif question == "quotes_awaiting_approval":
        body = _awaiting(reader, today, now, limit)
    elif question == "follow_ups":
        body = _follow_ups(reader, today, now, int(days or 7), limit)
    elif question == "uncontacted":
        body = _uncontacted(reader, limit)
    elif question == "attention":
        body = _attention(reader, today, now, int(days or 14), limit)
    else:
        body = _revenue_history(reader, tz, now)

    scope = "every person's records" if people is None else "only the deals, quotations and tasks of the people you can see (your own unless you manage a store)"
    header = (
        f"From {source.get('label')} ({_freshness(source)}). Today is {today} ({tz.key}). Amounts in {_currency(source)}. "
        f"Visibility: {scope}."
    )
    return header + "\n" + json.dumps(body, ensure_ascii=False, default=str)[:12000]
