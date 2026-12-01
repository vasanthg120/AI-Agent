"""Phase 6.1: scheduled and background execution under governance.

The database tests need GOVERNANCE_TEST_MONGO_URI (see phase6_harness) and are
SKIPPED without it. The roster and workflow-identity tests need no database. No
model is called.
"""

import asyncio
import unittest
from unittest.mock import MagicMock, patch

from bson import ObjectId

from phase6_harness import ADMIN, MANAGER, ORG, OTHER_ORG, OTHER_USER, USER, GovernanceTest

from app import mcp_server
from app.agent import crew_reports
from app.agent.governance import gate
from app.routes import reports as reports_routes
from app.routes import workflows as workflow_routes
from app.tools import integration_capabilities_tool, registry
from app.workflows import engine


def background(user_id, **extra):
    """A tool context as the To-Do and EOD agents build it: no organization."""
    return {"user_id": user_id, "organization_id": None, "conversation_id": "todo-agent-crm", **extra}


class ScheduledToolGovernanceTest(GovernanceTest):
    def search(self, context):
        return registry.execute_tool("search_business_context", {"query": "today"}, context)

    def test_a_background_tool_call_is_held_to_the_users_own_organization(self):
        self.set_rule("user", USER, deny={"tools": ["search_business_context"]})
        self.assertIn("not permitted", self.search(background(USER)))
        self.assertEqual(self.calls, [])
        self.assertEqual(self.events("tool_blocked")[-1]["actorUserId"], USER)

    def test_one_organizations_rules_never_apply_to_another(self):
        self.set_rule("organization", ORG, deny={"tools": ["search_business_context"]})
        self.assertIn("not permitted", self.search(background(USER)))
        # OTHER_USER's organization has not turned governance on.
        self.assertEqual(self.search(background(OTHER_USER)), "search_business_context data")

    def test_the_data_scope_of_the_call_is_unchanged(self):
        seen = []
        with patch.dict(registry._HANDLERS, {"search_business_context": lambda i, c: seen.append(c) or "ok"}):
            self.search(background(USER))
        self.assertIsNone(seen[0]["organization_id"])

    def test_a_revoked_permission_applies_to_the_next_scheduled_call(self):
        self.assertEqual(self.search(background(USER)), "search_business_context data")
        self.set_rule("user", USER, deny={"tools": ["search_business_context"]})
        self.assertIn("not permitted", self.search(background(USER)))

    def test_a_deactivated_account_runs_nothing(self):
        self.db.users.update_one({"_id": ObjectId(USER)}, {"$set": {"active": False}})
        self.assertIn("not permitted", self.search(background(USER)))
        self.assertEqual(self.calls, [])

    def test_unbound_work_is_held_to_the_default_agents_rules(self):
        self.set_rule("agent", "default", deny={"tools": ["search_business_context"]})
        self.assertIn("not permitted", self.search(background(USER)))

    def test_an_account_that_cannot_be_read_refuses(self):
        with patch.object(self.db.users, "find_one", side_effect=RuntimeError("down")), \
                patch("app.memory.mongo_client.get_client") as client:
            client.return_value.get_database.return_value.users.find_one.side_effect = RuntimeError("down")
            self.assertIn("couldn't be checked", self.search(background(USER)))
        self.assertEqual(self.calls, [])


class ScheduledReportTest(GovernanceTest):
    def token(self, user=ADMIN, org=ORG):
        return {"sub": user, "organizationId": org}

    def refusal(self, request_id="req-1", **token):
        return reports_routes._report_refusal(self.token(**token), request_id)

    def test_allowed_by_default_and_refused_when_the_report_agent_is_blocked(self):
        self.assertIsNone(self.refusal())
        self.set_rule("organization", ORG, deny={"agents": ["store_manager"]})
        self.assertIsNotNone(self.refusal())
        self.assertEqual(self.events("agent_blocked")[-1]["agentId"], "store_manager")
        self.assertIsNone(self.refusal(user=OTHER_USER, org=OTHER_ORG))

    def test_a_hard_budget_refuses_only_a_report_the_backend_did_not_hold_credits_for(self):
        self.db.governance_budgets.insert_one(
            {"organizationId": ORG, "scope": "organization", "enabled": True, "hardLimit": True}
        )
        self.assertIsNone(self.refusal("req-1"))
        self.assertIn("spending limit", self.refusal(""))

    def test_the_research_search_obeys_policy(self):
        self.set_rule("organization", ORG, deny={"tools": ["search_business_context"]})
        for kwargs in ({"organization_id": ORG}, {"organization_id": None, "governance_organization_id": ORG}):
            reply = crew_reports._fetch_research_context("eod", **kwargs)
            self.assertIn("not permitted", reply)
        self.assertEqual(self.calls, [])

    def test_a_blocked_calendar_is_not_read(self):
        run = MagicMock(return_value="09:00 Meeting")
        with patch.object(crew_reports.outlook_store, "get_valid_access_token", return_value="t"), \
                patch.object(crew_reports.calendar_tool, "run", run):
            self.assertIn("Meeting", crew_reports._fetch_meetings_context([USER], ORG))
            run.reset_mock()
            self.set_rule("organization", ORG, deny={"tools": ["calendar_tool"]})
            self.assertEqual(crew_reports._fetch_meetings_context([USER, ADMIN], ORG), "")
        run.assert_not_called()

    def test_the_roster_keeps_only_this_organizations_people(self):
        self.assertEqual(
            crew_reports._roster_of([USER, OTHER_USER, "junk", MANAGER], ORG, ADMIN), [USER, MANAGER]
        )
        # No organization in the token: the caller's own account decides it.
        self.assertEqual(crew_reports._roster_of([USER, OTHER_USER], None, ADMIN), [USER])


class RosterWithoutRecordsTest(unittest.TestCase):
    def test_records_that_cannot_be_read_leave_nobody_in(self):
        with patch.object(crew_reports, "get_db", side_effect=RuntimeError("down")):
            self.assertEqual(crew_reports._roster_of([USER], ORG, ADMIN), [])


class BackgroundWorkflowTest(GovernanceTest):
    def setUp(self):
        super().setUp()
        self.ran: list[dict] = []
        patcher = patch.dict(
            engine._WORKFLOWS,
            {"probe": engine.Workflow("probe", "probe", lambda c: self.ran.append(c) or {"ok": True})},
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_organization_comes_from_the_users_record_never_the_input(self):
        engine.run_workflow("probe", {"user_id": USER, "governance_organization_id": OTHER_ORG})
        self.assertEqual(self.ran[0]["governance_organization_id"], ORG)

    def test_a_blocked_agent_runs_no_workflow(self):
        self.set_rule("user", USER, deny={"agents": ["default"]})
        with self.assertRaises(engine.WorkflowNotPermitted):
            engine.run_workflow("probe", {"user_id": USER})
        self.assertEqual(self.ran, [])

    def test_a_hard_budget_stops_an_unmetered_workflow(self):
        self.db.governance_budgets.insert_one(
            {"organizationId": ORG, "scope": "organization", "enabled": True, "hardLimit": True}
        )
        with self.assertRaises(engine.WorkflowNotPermitted):
            engine.run_workflow("probe", {"user_id": USER})
        self.assertEqual(self.events("agent_blocked")[-1]["category"], "unmetered_background_job")

    def test_an_alert_only_budget_stops_nothing(self):
        self.db.governance_budgets.insert_one(
            {"organizationId": ORG, "scope": "organization", "enabled": True, "hardLimit": False}
        )
        engine.run_workflow("probe", {"user_id": USER})
        self.assertEqual(len(self.ran), 1)

    def test_a_request_body_cannot_choose_the_user_or_organization(self):
        body = workflow_routes.RunWorkflowRequest(
            context={"user_id": OTHER_USER, "organization_id": OTHER_ORG, "filename": "a.txt"}
        )
        workflow_routes.run("probe", body, {"sub": USER, "organizationId": ORG})
        self.assertEqual(
            (self.ran[0]["user_id"], self.ran[0]["organization_id"], self.ran[0]["filename"]), (USER, ORG, "a.txt")
        )


class GovernanceOffTest(unittest.TestCase):
    def test_nothing_is_read_and_the_context_is_unchanged(self):
        with patch("app.agent.governance.config.ENABLED", False), \
                patch("app.memory.mongo_client.get_client", side_effect=AssertionError("read")):
            self.assertEqual(engine._governed({"user_id": USER}), {"user_id": USER})
            self.assertIsNone(gate.governing_organization(background(USER)))
            self.assertIsNone(gate.unattended_refusal(ORG, USER, None, metered=False))
            self.assertIsNone(reports_routes._report_refusal({"sub": USER, "organizationId": ORG}, ""))
            self.assertIsNone(crew_reports._calendar_ticket(ORG))
            self.assertTrue(integration_capabilities_tool._may_list_crm_sources({}))


class OtherEntryPointTest(GovernanceTest):
    def test_an_unknown_agent_is_refused_even_when_default_is_unrestricted(self):
        self.assertIsNone(gate.check_agent(ORG, USER, None))
        self.assertIsNone(gate.check_agent(ORG, USER, "default"))
        self.assertIsNone(gate.check_agent(ORG, USER, "store_manager"))
        self.assertIsNotNone(gate.check_agent(ORG, USER, "made-up"))

    def test_mcp_applies_the_locked_agents_rules(self):
        self.set_rule("agent", "sales_consultant", deny={"tools": ["web_search"]})
        payload = {"roles": ["agent_user"], "assignedAgentId": "sales_consultant"}
        self.assertEqual(mcp_server._locked_agent_id(payload), "sales_consultant")
        self.assertIsNone(mcp_server._locked_agent_id({"roles": ["admin", "agent_user"], "assignedAgentId": "x"}))
        tokens = [
            (mcp_server._current_user_id, mcp_server._current_user_id.set(USER)),
            (mcp_server._current_org_id, mcp_server._current_org_id.set(ORG)),
            (mcp_server._current_agent_id, mcp_server._current_agent_id.set("sales_consultant")),
        ]
        try:
            reply = asyncio.run(mcp_server._call_tool("web_search", {"query": "x"}))
        finally:
            for variable, token in tokens:
                variable.reset(token)
        self.assertIn("not permitted", reply[0].text)
        self.assertEqual(self.calls, [])

    def test_a_locked_agent_that_no_longer_exists_runs_no_tool(self):
        reply = registry.execute_tool(
            "web_search", {"query": "x"}, {"user_id": USER, "organization_id": ORG, "governance_agent_id": "gone"}
        )
        self.assertIn("not permitted", reply)
        self.assertEqual(self.calls, [])

    def test_blocked_crm_source_names_are_not_listed(self):
        context = {"user_id": USER, "organization_id": ORG}
        self.assertTrue(integration_capabilities_tool._may_list_crm_sources(context))
        self.set_rule("user", USER, deny={"tools": ["crm_source_records"]})
        self.assertFalse(integration_capabilities_tool._may_list_crm_sources(context))


if __name__ == "__main__":
    unittest.main()
