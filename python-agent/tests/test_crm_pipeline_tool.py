"""crm_pipeline_summary: the AI agent's answers to "how many leads", "what is my
pipeline", "which deals are pending", "expected revenue", "quotations awaiting
approval", "who needs a follow-up", "who hasn't been contacted" and "what needs
attention" come from the business's own synced CRM records — exact figures, one
business only, and only what the person asking may see.

Two businesses share one real MongoDB database (see tests/mongo_test_db.py);
business B's figures are chosen so any leak into A's answers would show.
"""

import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from bson import ObjectId

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.tools import crm_pipeline_tool as tool, team_visibility  # noqa: E402
from tests.mongo_test_db import requires_mongo, throwaway_db  # noqa: E402

NOW = datetime(2026, 12, 17, 6, 0, tzinfo=timezone.utc)  # 11:30 in Asia/Kolkata
ORG_A, ORG_B = str(ObjectId()), str(ObjectId())
OWNER_A, REP_A, OWNER_B = str(ObjectId()), str(ObjectId()), str(ObjectId())


def days_ago(n):
    return NOW - timedelta(days=n)


def body(answer: str) -> dict:
    return json.loads(answer.split("\n", 1)[1])


@requires_mongo
class CrmPipelineToolTest(unittest.TestCase):
    def setUp(self):
        self.db = db = throwaway_db(self)
        db.organizations.insert_many([{"_id": ObjectId(ORG_A), "timezone": "Asia/Kolkata"}, {"_id": ObjectId(ORG_B)}])
        db.users.insert_many(
            [
                {"_id": ObjectId(OWNER_A), "organizationId": ORG_A, "roles": ["owner"]},
                {"_id": ObjectId(REP_A), "organizationId": ORG_A, "roles": ["sales"]},
                {"_id": ObjectId(OWNER_B), "organizationId": ORG_B, "roles": ["owner"]},
            ]
        )
        self.src_a = str(
            db.crm_data_sources.insert_one(
                {"organizationId": ORG_A, "provider": "pantheras", "key": "pantheras", "label": "Pantheras CRM", "status": "active",
                 "isDefault": True, "modules": ["deals", "quotes", "contacts"], "terminology": {"deal": "Deal"},
                 "sync": {"lastStatus": "ok", "lastSuccessAt": days_ago(0) - timedelta(minutes=5)}}
            ).inserted_id
        )
        src_b = str(
            db.crm_data_sources.insert_one(
                {"organizationId": ORG_B, "provider": "pantheras", "key": "pantheras", "label": "Pantheras CRM", "status": "active",
                 "isDefault": True, "modules": ["deals", "quotes", "contacts"], "sync": {"lastStatus": "ok", "lastSuccessAt": days_ago(1)}}
            ).inserted_id
        )
        a = {"organizationId": ORG_A, "dataSourceId": self.src_a}
        db.crm_deals.insert_many(
            [
                {**a, "externalId": "a1", "name": "Overdue rep deal", "dealStatus": "open", "monetaryValue": 1000, "expectedClosingDate": "2026-12-10",
                 "ownerId": REP_A, "lastActivityAt": days_ago(30), "createdAt": days_ago(60)},
                {**a, "externalId": "a2", "name": "January deal", "dealStatus": "open", "monetaryValue": 2000, "expectedClosingDate": "2027-01-15",
                 "ownerId": OWNER_A, "lastActivityAt": days_ago(1), "createdAt": days_ago(10)},
                {**a, "externalId": "a3", "name": "Undated deal", "dealStatus": "open", "monetaryValue": 500, "ownerId": OWNER_A,
                 "lastActivityAt": days_ago(2), "createdAt": days_ago(2)},
                {**a, "externalId": "a4", "name": "Won in December", "dealStatus": "won", "monetaryValue": 3000, "closedAt": datetime(2026, 12, 5, tzinfo=timezone.utc),
                 "expectedClosingDate": "2026-10-01", "ownerId": OWNER_A},
                {**a, "externalId": "a5", "name": "Won in November", "dealStatus": "won", "monetaryValue": 700, "expectedClosingDate": "2026-11-10", "ownerId": OWNER_A},
                {**a, "externalId": "a6", "name": "Lost in December", "dealStatus": "lost", "monetaryValue": 100, "closedAt": datetime(2026, 12, 2, tzinfo=timezone.utc), "ownerId": OWNER_A},
            ]
        )
        db.crm_quotes.insert_many(
            [
                {**a, "externalId": "q1", "quoteNumber": "T-1", "quoteName": "Signage", "quoteStatus": "published", "clientApprovalStatus": "pending",
                 "quoteAmount": 800, "clientDetails": {"companyName": "Acme", "email": "c1@x.example"}, "expirationDate": "2026-12-20",
                 "createdAt": days_ago(20), "lastActivityAt": days_ago(20), "ownerUserId": REP_A},
                {**a, "externalId": "q2", "quoteName": "Draft", "quoteStatus": "draft", "clientApprovalStatus": "pending", "quoteAmount": 9000, "createdAt": days_ago(3)},
                {**a, "externalId": "q3", "quoteName": "Approved", "quoteStatus": "published", "clientApprovalStatus": "approved", "quoteAmount": 7000, "createdAt": days_ago(3)},
                {**a, "externalId": "q4", "quoteNumber": "T-4", "quoteName": "Banners", "quoteStatus": "published", "clientApprovalStatus": "pending",
                 "quoteAmount": 400, "clientDetails": {"companyName": "Beta", "email": "c2@x.example"}, "createdAt": days_ago(2), "lastActivityAt": days_ago(2)},
            ]
        )
        db.crm_contacts.insert_many(
            [
                {**a, "externalId": f"c{i}", "name": f"Contact {i}", **({"email": f"c{i}@x.example"} if i != 5 else {}), "createdAt": days_ago(i)}
                for i in range(1, 6)
            ]
        )
        db.customer_tasks.insert_many(
            [
                {"organizationId": ORG_A, "customerKeys": ["e:c3@x.example"], "title": "Call Contact 3", "status": "open",
                 "dueDate": datetime(2026, 12, 15, 9, tzinfo=timezone.utc), "assigneeId": OWNER_A, "assigneeName": "Owner A"},
                {"organizationId": ORG_A, "customerKeys": [], "title": "Later", "status": "open",
                 "dueDate": datetime(2026, 12, 30, 9, tzinfo=timezone.utc), "assigneeId": OWNER_A},
            ]
        )
        b = {"organizationId": ORG_B, "dataSourceId": src_b}
        db.crm_deals.insert_one({**b, "externalId": "a1", "name": "B's big deal", "dealStatus": "open", "monetaryValue": 99999, "expectedClosingDate": "2026-12-10", "ownerId": OWNER_B})
        db.crm_quotes.insert_one({**b, "externalId": "qb", "quoteName": "B quote", "quoteStatus": "published", "clientApprovalStatus": "pending", "quoteAmount": 55555,
                                  "clientDetails": {"email": "c4@x.example"}, "createdAt": days_ago(1)})
        db.crm_contacts.insert_one({**b, "externalId": "cb", "name": "B person", "email": "b@b.example"})
        db.customer_tasks.insert_one({"organizationId": ORG_B, "customerKeys": ["e:c4@x.example"], "title": "B task", "status": "open", "dueDate": days_ago(1), "assigneeId": OWNER_B})

        self.refreshed: list[str] = []
        for p in (
            mock.patch.object(tool, "get_db", return_value=db),
            mock.patch.object(team_visibility, "get_db", return_value=db),
            mock.patch("app.integrations.crm_mongo_sync.refresh_org_live", side_effect=self.refreshed.append),
        ):
            p.start()
            self.addCleanup(p.stop)

    def ask(self, question, user=OWNER_A, org=ORG_A, **extra):
        return tool.run({"question": question, **extra}, {"organization_id": org, "user_id": user}, now=NOW)

    # ---- the questions -----------------------------------------------------------------

    def test_overview_counts_leads_pipeline_and_this_months_results(self):
        answer = self.ask("overview")
        self.assertIn("From Pantheras CRM (last synced 2026-12-17", answer)
        self.assertIn("Amounts in INR", answer)
        data = body(answer)
        self.assertEqual(data["contacts"], 5)
        self.assertIn("no separate leads module", data["leads"])
        self.assertEqual(
            data["deals"],
            {"open": 3, "openValue": 3500.0, "openOverdue": 1, "wonThisMonth": 1, "wonValueThisMonth": 3000.0, "lostThisMonth": 1,
             "wonAllTime": 2, "wonValueAllTime": 3700.0, "wonWithNoDate": 0, "total": 6},
        )
        self.assertEqual(data["quotationsAwaitingApproval"], {"count": 2, "value": 1200.0})
        self.assertEqual(data["openFollowUpTasks"], {"count": 2, "overdue": 1})

    def test_pending_deals_soonest_first_with_overdue_flagged(self):
        data = body(self.ask("pending_deals"))
        self.assertEqual((data["openDeals"], data["openValue"], data["overdue"]), (3, 3500.0, 1))
        self.assertEqual([d["id"] for d in data["deals"]], ["a1", "a2", "a3"])
        self.assertTrue(data["deals"][0]["overdue"])

    def test_expected_revenue_by_month_unweighted(self):
        data = body(self.ask("expected_revenue", days=90))
        self.assertIn("Unweighted", data["basis"])
        self.assertEqual(data["byMonth"], [{"month": "2027-01", "deals": 1, "value": 2000.0}])
        self.assertEqual(data["expectedInWindow"], 2000.0)
        self.assertEqual(data["pastExpectedCloseStillOpen"], {"deals": 1, "value": 1000.0})
        self.assertEqual(data["openWithNoCloseDate"], {"deals": 1, "value": 500.0})
        self.assertEqual(data["alreadyWonThisMonth"], {"deals": 1, "value": 3000.0})

    def test_quotations_awaiting_approval_exclude_drafts_and_answered_ones(self):
        data = body(self.ask("quotes_awaiting_approval"))
        self.assertEqual((data["count"], data["value"], data["expiringWithin7Days"]), (2, 1200.0, 1))
        self.assertEqual([q["number"] for q in data["quotations"]], ["T-1", "T-4"])

    def test_follow_ups_tasks_waiting_quotations_and_late_deals(self):
        data = body(self.ask("follow_ups", days=7))
        self.assertEqual([t["task"] for t in data["tasks"]["items"]], ["Call Contact 3"])
        self.assertEqual(data["tasks"]["items"][0]["customer"], "c3@x.example")
        self.assertEqual([q["number"] for q in data["quotationsWaitingOnCustomer"]["items"]], ["T-1"])
        self.assertEqual([d["id"] for d in data["dealsPastExpectedClose"]["items"]], ["a1"])

    def test_uncontacted_contacts_have_no_quotation_or_task(self):
        data = body(self.ask("uncontacted"))
        # c1, c2 quoted; c3 has a task; c5 has no email. Business B's quotation and task for c4 don't count.
        self.assertEqual([c["email"] for c in data["contacts"]], ["c4@x.example"])
        self.assertEqual((data["notYetReached"], data["contactsWithoutEmail"]), (1, 1))
        self.assertIn("not proof nobody spoke to them", data["basis"])

    def test_attention_lists_late_idle_deals_and_expiring_quotations(self):
        data = body(self.ask("attention", days=14))
        by_id = {i["id"]: i for i in data["items"]}
        self.assertEqual(set(by_id), {"a1", "q1"})
        self.assertEqual(len(by_id["a1"]["reasons"]), 2)
        self.assertIn("expires on 2026-12-20", by_id["q1"]["reasons"])
        self.assertEqual(data["valueAtStake"], 1800.0)
        self.assertEqual(data["overdueFollowUpTasks"], 1)

    def test_revenue_history_by_closing_month(self):
        data = body(self.ask("revenue_history"))
        months = {m["month"]: m for m in data["months"]}
        self.assertEqual(list(months)[-1], "2026-12")
        self.assertEqual((months["2026-12"]["wonDeals"], months["2026-12"]["wonValue"], months["2026-12"]["lostDeals"]), (1, 3000.0, 1))
        self.assertEqual((months["2026-11"]["wonDeals"], months["2026-11"]["wonValue"]), (1, 700.0))
        self.assertNotIn("wonWithNoDate", data)

    def test_a_won_deal_with_no_date_is_still_counted(self):
        # No closedAt, no expected closing date: in no month, but never silently left out.
        self.db.crm_deals.insert_one({"organizationId": ORG_A, "dataSourceId": self.src_a, "externalId": "a7", "name": "Undated win",
                                      "dealStatus": "won", "monetaryValue": 250, "ownerId": OWNER_A})
        history = body(self.ask("revenue_history"))
        self.assertEqual((history["wonWithNoDate"]["wonDeals"], history["wonWithNoDate"]["wonValue"]), (1, 250.0))
        self.assertEqual(sum(m["wonDeals"] for m in history["months"]), 2)
        deals = body(self.ask("overview"))["deals"]
        self.assertEqual((deals["wonAllTime"], deals["wonValueAllTime"], deals["wonWithNoDate"]), (3, 3950.0, 1))

    # ---- whose data -----------------------------------------------------------------------

    def test_another_business_never_appears(self):
        for question in tool.QUESTIONS:
            answer = self.ask(question)
            for leak in ("99999", "55555", "B's big deal", "B quote", "B person", "B task", "b@b.example"):
                self.assertNotIn(leak, answer, f"{question} leaked {leak}")

    def test_each_business_sees_its_own(self):
        data = body(self.ask("overview", user=OWNER_B, org=ORG_B))
        self.assertEqual((data["deals"]["open"], data["deals"]["openValue"], data["contacts"]), (1, 99999.0, 1))
        self.assertEqual(data["quotationsAwaitingApproval"], {"count": 1, "value": 55555.0})

    def test_a_sales_rep_sees_only_their_own_deals_quotations_and_tasks(self):
        answer = self.ask("overview", user=REP_A)
        self.assertIn("only the deals, quotations and tasks of the people you can see", answer)
        data = body(answer)
        self.assertEqual((data["deals"]["open"], data["deals"]["openValue"], data["deals"]["wonThisMonth"]), (1, 1000.0, 0))
        self.assertEqual(data["quotationsAwaitingApproval"], {"count": 1, "value": 800.0})
        self.assertEqual(data["openFollowUpTasks"]["count"], 0)

    def test_the_organization_comes_from_the_request_never_the_input(self):
        answer = tool.run({"question": "overview", "organization_id": ORG_B}, {"organization_id": ORG_A, "user_id": OWNER_A}, now=NOW)
        self.assertNotIn("99999", answer)
        self.assertEqual(tool.run({"question": "overview"}, {"user_id": OWNER_A}, now=NOW), "No organization context available.")

    # ---- sources and freshness ---------------------------------------------------------------

    def test_an_unknown_source_is_named_not_guessed(self):
        self.assertIn("No connected CRM matches 'hoops'", self.ask("overview", source="hoops"))

    def test_a_stale_copy_is_refreshed_in_the_background(self):
        self.ask("overview")
        self.assertEqual(self.refreshed, [ORG_A])

    def test_a_failed_last_sync_is_stated(self):
        self.db.crm_data_sources.update_one({"organizationId": ORG_A}, {"$set": {"sync.lastStatus": "error", "sync.lastError": "Sign-in rejected"}})
        self.assertIn("the latest sync FAILED (Sign-in rejected)", self.ask("overview"))

    def test_no_crm_connected(self):
        self.db.crm_data_sources.delete_many({"organizationId": ORG_A})
        self.assertIn("No CRM is connected yet", self.ask("overview"))


if __name__ == "__main__":
    unittest.main()
