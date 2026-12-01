"""Governance over autonomous workflows (6.2 to 6.5): the real engine, the real
tool boundary and a real MongoDB. Models, billing and the outside system behind
a tool are faked (phase5_harness).

Needs GOVERNANCE_TEST_MONGO_URI (see phase6_harness)."""

import os
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from bson import ObjectId

from tests.phase5_harness import ORG, USER, WorkflowTest, action_step, raw_plan, read_step, reply
from tests.phase6_harness import MANAGER, MONGO_URI, _Client

from app.agent.autonomy import service
from app.tools import registry

EMAIL = {"to": "boss@example.com", "subject": "S", "body": "B"}


@unittest.skipUnless(MONGO_URI, "set GOVERNANCE_TEST_MONGO_URI to a throwaway MongoDB")
class GovernedWorkflowTest(WorkflowTest):
    def setUp(self):
        environment = patch.dict(os.environ, {"PHASE5_TEST_MONGO_URI": MONGO_URI})
        environment.start()
        self.addCleanup(environment.stop)
        super().setUp()
        self.sent: list[dict] = []

        def send(tool_input, context):
            self.sent.append(dict(tool_input))
            return f"Email sent to {tool_input['to']}."

        patches = [
            patch("app.memory.mongo_client.get_client", return_value=_Client(self.db)),
            patch("app.agent.governance.config.ENABLED", True),
            # The real tool boundary, with only the mail server replaced.
            patch("app.agent.autonomy.actions.execute_tool", registry.execute_tool),
            patch.dict(registry._HANDLERS, {"send_email": send}),
            patch("app.tools.registry.rate_limit_allow", return_value=True),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)
        for user_id, role in ((USER, "owner"), (MANAGER, "manager")):
            self.db.users.insert_one(
                {"_id": ObjectId(user_id), "organizationId": ORG, "roles": [role], "active": True}
            )
        self.set_policy()
        self.plan = raw_plan(action_step("send", payload=EMAIL))

    def set_policy(self, **settings):
        self.db.agent_governance_policies.update_one(
            {"_id": ORG}, {"$set": {"enabled": True, **settings}}, upsert=True
        )

    def require_manager(self):
        self.set_policy(approvalRules=[{"category": "communication", "approverLevel": "manager"}])

    def deny(self, **resources):
        self.db.agent_permission_rules.update_one(
            {"_id": f"{ORG}:user:{USER}"},
            {"$set": {"organizationId": ORG, "subjectType": "user", "subjectId": USER, "deny": resources}},
            upsert=True,
        )

    def manager_decides(self, status="approved"):
        self.db.agent_approvals.update_one(
            {"organizationId": ORG, "status": "pending"},
            {"$set": {
                "status": status, "decidedBy": MANAGER, "decidedAt": datetime.now(timezone.utc),
                "open": status == "approved",
            }},
        )

    def approval_states(self):
        return [a["status"] for a in self.db.agent_approvals.find({}).sort("createdAt", 1)]

    def audit_types(self):
        return [e["eventType"] for e in self.db.agent_audit_events.find({"organizationId": ORG}).sort("seq", 1)]

    # --- compatibility

    def test_a_governed_organization_with_no_rules_works_as_before(self):
        workflow = self.run_workflow()
        self.assertEqual(workflow["status"], "awaiting_approval")
        done = self.approve(workflow, "send")
        self.assertEqual(done["status"], "completed")
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.approval_states(), [])

    # --- central approval

    def test_the_owners_approval_alone_is_not_enough(self):
        self.require_manager()
        workflow = self.run_workflow()
        self.assertEqual(self.approval_states(), ["pending"])
        self.assertTrue(any("manager or admin" in w for w in self.step(workflow, "send")["action"]["warnings"]))
        runs = len(self.billing.of("reserve"))
        with self.assertRaises(service.ServiceError) as raised:
            self.approve(workflow, "send")
        self.assertEqual(raised.exception.code, "policy_approval_pending")
        self.assertEqual((self.sent, len(self.billing.of("reserve"))), ([], runs))

        self.manager_decides()
        self.assertEqual(self.sent, [])  # a central approval alone runs nothing either
        done = self.approve(self.reload(workflow), "send")
        self.assertEqual(done["status"], "completed")
        self.assertEqual(self.sent, [EMAIL])
        self.assertEqual(self.approval_states(), ["consumed"])
        types = self.audit_types()
        for expected in (
            "approval_requested", "approval_consumed", "external_write_started", "external_write_finished",
            "workflow_run_finished", "workflow_step_decision",
        ):
            self.assertIn(expected, types)

    def test_a_rejection_blocks_the_owners_approval(self):
        self.require_manager()
        workflow = self.run_workflow()
        self.manager_decides("rejected")
        with self.assertRaises(service.ServiceError) as raised:
            self.approve(workflow, "send")
        self.assertEqual(raised.exception.code, "policy_approval_refused")
        self.assertEqual(self.sent, [])

    def test_an_approver_demoted_before_execution(self):
        self.require_manager()
        workflow = self.run_workflow()
        self.manager_decides()
        self.db.users.update_one({"_id": ObjectId(MANAGER)}, {"$set": {"roles": ["consultant"]}})
        after = self.approve(workflow, "send")
        self.assertEqual(self.sent, [])
        self.assertEqual(self.step(after, "send")["status"], "awaiting_approval")
        self.assertIn("invalidated", self.approval_states())

    def test_a_rule_added_after_planning_applies_at_execution(self):
        workflow = self.run_workflow()  # no rule yet, so no central request
        self.require_manager()
        with self.assertRaises(service.ServiceError):
            self.approve(workflow, "send")
        self.assertEqual(self.sent, [])

    def test_cancel_and_owner_rejection_close_the_requests(self):
        self.require_manager()
        workflow = self.run_workflow()
        service.cancel(self.actor, workflow["_id"])
        self.assertEqual(self.approval_states(), ["cancelled"])

        other = self.run_workflow(raw_plan(action_step("send", payload={**EMAIL, "subject": "other"})))
        self.approve(other, "send", decision="reject")
        self.assertEqual(self.approval_states(), ["cancelled", "cancelled"])

    # --- permissions and policy

    def test_permission_revoked_before_the_owner_approves(self):
        workflow = self.run_workflow()
        self.deny(tools=["send_email"])
        with self.assertRaises(service.ServiceError) as raised:
            self.approve(workflow, "send")
        self.assertEqual(raised.exception.status, 403)
        self.assertEqual(self.sent, [])

    def test_permission_revoked_while_the_workflow_runs(self):
        self.plan = raw_plan(read_step("look"), action_step("send", payload=EMAIL, depends_on=["look"]))

        def leaf(state):
            self.deny(tools=["send_email"])
            return reply("done")

        self.leaf = leaf
        workflow = self.run_workflow()
        step = self.step(workflow, "send")
        self.assertEqual((step["status"], step["failure"]["category"]), ("blocked", "not_permitted"))
        self.assertEqual(self.sent, [])

    def test_a_blocked_agent_cannot_create_or_start(self):
        workflow = self.create()
        self.deny(agents=["default"])
        for operation in (lambda: self.create(), lambda: service.start(self.actor, workflow["_id"])):
            with self.assertRaises(service.ServiceError) as raised:
                operation()
            self.assertEqual(raised.exception.code, "agent_not_permitted")

    def test_autonomy_without_workflows(self):
        self.set_policy(autonomyLevel="assist")
        with self.assertRaises(service.ServiceError) as raised:
            service.actor_from({"jti": "j", "sub": USER, "organizationId": ORG})
        self.assertEqual(raised.exception.status, 404)

    def test_supervised_autonomy_forces_plan_review(self):
        self.settings["workflow"]["requirePlanReview"] = False
        self.set_policy(autonomyLevel="supervised")
        self.assertEqual(self.create()["status"], "planned")

    # --- budgets and audit

    def test_a_run_tells_billing_which_agent_and_workflow_it_is(self):
        workflow = self.run_workflow()
        self.assertIn({"agent_id": "default", "workflow_id": workflow["_id"]}, self.billing.budget_contexts)

    def test_the_audit_chain_is_unbroken_and_holds_no_content(self):
        self.approve(self.run_workflow(), "send")
        from app.agent.governance import audit

        previous = ""
        events = list(self.db.agent_audit_events.find({"organizationId": ORG}).sort("seq", 1))
        for event in events:
            self.assertEqual((event["prevHash"], event["hash"]), (previous, audit.sign(audit.canonical(event))))
            previous = event["hash"]
        self.assertNotIn("boss@example.com", str(events))


if __name__ == "__main__":
    unittest.main()
