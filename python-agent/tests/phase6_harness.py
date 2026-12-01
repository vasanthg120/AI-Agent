"""Shared harness for the Phase 6 governance tests (not a test module).

These are integration tests: governance runs against a REAL MongoDB and the real
tool boundary (app.tools.registry.execute_tool), with Redis for the tool cache
and rate limit when one is reachable. Only a tool's own handler (the call to an
outside system) is replaced.

Set GOVERNANCE_TEST_MONGO_URI to a THROWAWAY MongoDB. Without it the database
tests are skipped. The harness uses only the database `haive_phase6_test` there,
and drops it.
"""

import os
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from bson import ObjectId  # noqa: E402

from app.agent.governance import audit  # noqa: E402
from app.tools import registry  # noqa: E402

MONGO_URI = os.environ.get("GOVERNANCE_TEST_MONGO_URI", "")
DATABASE = "haive_phase6_test"
ORG = "a" * 24
OTHER_ORG = "b" * 24
USER = "c" * 24
OTHER_USER = "d" * 24
ADMIN = "e" * 24
MANAGER = "f" * 24


class _Client:
    """app.memory.mongo_client.get_db asks for the database "agent"; it gets the
    throwaway one."""

    def __init__(self, database):
        self.database = database

    def get_database(self, name):
        return self.database


@unittest.skipUnless(MONGO_URI, "set GOVERNANCE_TEST_MONGO_URI to a throwaway MongoDB")
class GovernanceTest(unittest.TestCase):
    """`self.calls` records every tool handler that really ran."""

    def setUp(self):
        from pymongo import MongoClient

        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=3000, tz_aware=False)
        self.addCleanup(client.close)
        client.drop_database(DATABASE)
        self.db = client[DATABASE]
        self.calls: list[tuple[str, dict]] = []
        self.replies = {"send_email": "Email sent to boss@example.com."}

        def handler_for(name):
            def handler(tool_input, context):
                self.calls.append((name, dict(tool_input)))
                return self.replies.get(name, f"{name} data")

            return handler

        patches = [
            patch("app.memory.mongo_client.get_client", return_value=_Client(self.db)),
            patch("app.agent.governance.config.ENABLED", True),
            patch.dict(registry._HANDLERS, {name: handler_for(name) for name in registry._HANDLERS}),
            # The limit has its own tests; many calls are made here.
            patch("app.tools.registry.rate_limit_allow", return_value=True),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

        self.add_user(USER, ["agent_user"])
        self.add_user(ADMIN, ["admin"])
        self.add_user(MANAGER, ["manager"])
        self.add_user(OTHER_USER, ["owner"], organization=OTHER_ORG)
        self.set_policy()
        audit.ensure_indexes()

    # --- setup

    def add_user(self, user_id, roles, *, organization=ORG, **extra):
        self.db.users.insert_one(
            {"_id": ObjectId(user_id), "organizationId": organization, "roles": roles, "active": True, **extra}
        )

    def set_user(self, user_id, **values):
        self.db.users.update_one({"_id": ObjectId(user_id)}, {"$set": values})

    def set_policy(self, organization=ORG, **settings):
        self.db.agent_governance_policies.update_one(
            {"_id": organization}, {"$set": {"enabled": True, **settings}}, upsert=True
        )

    def set_rule(self, subject_type, subject_id, *, allow=None, deny=None, organization=ORG):
        self.db.agent_permission_rules.update_one(
            {"_id": f"{organization}:{subject_type}:{subject_id}"},
            {"$set": {
                "organizationId": organization, "subjectType": subject_type, "subjectId": subject_id,
                "allow": allow or {}, "deny": deny or {},
            }},
            upsert=True,
        )

    def require_approval(self, category="communication", **extra):
        self.set_policy(approvalRules=[{"id": "r1", "category": category, "approverLevel": "manager", **extra}])

    # --- driving

    def context(self, user=USER, organization=ORG, request_id="req-1", **extra):
        return {
            "user_id": user, "organization_id": organization, "conversation_id": "conv-1",
            "request_id": request_id, **extra,
        }

    def run_tool(self, name, tool_input, **context):
        return registry.execute_tool(name, tool_input, self.context(**context))

    def email(self, **context):
        return self.run_tool(
            "send_email", {"to": "boss@example.com", "subject": "S", "body": "B"}, **context
        )

    def ran(self, name):
        return sum(1 for called, _ in self.calls if called == name)

    def approvals(self, **query):
        return list(self.db.agent_approvals.find(query).sort("createdAt", 1))

    def decide(self, approval, decision="approved", by=MANAGER, comment=""):
        """What the backend's decision writes (agent-governance/approvals.service.ts;
        its own tests cover who may call it)."""
        self.db.agent_approvals.update_one(
            {"_id": approval["_id"], "status": "pending"},
            {"$set": {
                "status": decision, "decidedBy": by, "comment": comment, "open": decision == "approved",
                "decidedAt": datetime.now(timezone.utc),
            }},
        )

    def events(self, event_type=None, organization=ORG):
        query = {"organizationId": organization}
        if event_type:
            query["eventType"] = event_type
        return list(self.db.agent_audit_events.find(query).sort("seq", 1))

    def assert_chain_intact(self, organization=ORG):
        previous = ""
        events = self.events(organization=organization)
        for position, event in enumerate(events, start=1):
            self.assertEqual(event["seq"], position)
            self.assertEqual(event["prevHash"], previous)
            self.assertEqual(event["hash"], audit.sign(audit.canonical(event)))
            previous = event["hash"]
        return events
