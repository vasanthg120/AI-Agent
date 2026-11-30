"""The chat agent's view of Haive's findings and reviewed calls: the same
visibility as the app (owner sees the business, staff only what is about them),
read from the database, never from what the model asks for. Real local Mongo,
throwaway ids, cleaned up afterwards."""

import json
import unittest
from datetime import datetime, timedelta, timezone

from bson import ObjectId

from app.memory.mongo_client import get_db
from app.tools import call_reviews_tool, insights_tool


class InsightsToolsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db = get_db()
        cls.org = str(ObjectId())
        cls.owner = ObjectId()
        cls.staff = ObjectId()
        cls.db.users.insert_many(
            [
                {"_id": cls.owner, "organizationId": cls.org, "roles": ["owner"], "name": "Olivia Owner", "linkedLoginUserId": "x"},
                {"_id": cls.staff, "organizationId": cls.org, "roles": ["user"], "name": "Priya Sales"},
            ]
        )
        now = datetime.now(timezone.utc)
        cls.db.ai_insights.insert_many(
            [
                {"organizationId": cls.org, "key": "biz", "status": "open", "priority": "medium", "confidence": 0.9, "agent": "sales", "title": "Deals gone quiet", "businessName": "Spec", "evidence": [{"label": "Deal A", "value": "₹9,00,000"}]},
                {"organizationId": cls.org, "key": "call", "status": "open", "priority": "high", "confidence": 0.8, "agent": "calls", "title": "Priya's call scored 4/10", "subjectUserId": str(cls.staff), "businessName": "Spec"},
            ]
        )
        cls.db.ai_actions.insert_many(
            [
                {"organizationId": cls.org, "idempotencyKey": "spec-1", "status": "proposed", "kind": "give_task", "title": "Ask Priya to go through the review", "subjectUserId": str(cls.staff), "createdAt": now},
                {"organizationId": cls.org, "idempotencyKey": "spec-2", "status": "proposed", "kind": "deal_follow_up_task", "title": "Follow-up task: Deal A", "createdAt": now},
            ]
        )
        cls.db.call_sessions.insert_one(
            {
                "organizationId": cls.org,
                "userId": str(cls.staff),
                "overallScore": 4.2,
                "createdAt": now - timedelta(days=1),
                "headline": "Polo shirts",
                "evaluation": {"analysis": {"objections": [{"objection": "Too expensive", "handling": "not_handled"}]}, "conclusion": {"verdict": "Lost the price conversation."}},
            }
        )

    @classmethod
    def tearDownClass(cls):
        for name in ("users", "ai_insights", "ai_actions", "call_sessions"):
            cls.db[name].delete_many({"organizationId": cls.org})

    def ctx(self, user):
        return {"organization_id": self.org, "user_id": str(user)}

    def test_the_owner_sees_every_finding_most_important_first(self):
        out = json.loads(insights_tool.run({}, self.ctx(self.owner)))
        self.assertEqual([f["title"] for f in out["findings"]], ["Priya's call scored 4/10", "Deals gone quiet"])
        self.assertEqual(out["findings"][1]["evidence"], ["Deal A: ₹9,00,000"])

    def test_staff_see_only_what_is_about_them(self):
        out = json.loads(insights_tool.run({}, self.ctx(self.staff)))
        self.assertEqual([f["title"] for f in out["findings"]], ["Priya's call scored 4/10"])

    def test_staff_never_see_a_task_their_manager_may_give_them(self):
        self.assertEqual(insights_tool.run({"action": "actions"}, self.ctx(self.staff)), "No actions are waiting for approval.")
        owner_view = json.loads(insights_tool.run({"action": "actions"}, self.ctx(self.owner)))
        self.assertEqual(len(owner_view["waitingForApproval"]), 2)

    def test_reviewed_calls_with_findings_for_someone_who_may_see_them(self):
        out = json.loads(call_reviews_tool.run({"person": "priya"}, self.ctx(self.owner)))
        self.assertEqual(out["calls"][0]["scoreOutOf10"], 4.2)
        self.assertEqual(out["calls"][0]["objectionsNotHandled"], ["Too expensive"])
        self.assertEqual(out["calls"][0]["salesperson"], "Priya Sales")

    def test_staff_cannot_read_a_colleagues_calls_by_naming_them(self):
        self.assertEqual(call_reviews_tool.run({"person": "olivia"}, self.ctx(self.staff)), "No one called 'olivia' whose calls you can see.")

    def test_no_organization_means_nothing(self):
        self.assertEqual(insights_tool.run({}, {"user_id": str(self.owner)}), "No organization context available.")


if __name__ == "__main__":
    unittest.main()
