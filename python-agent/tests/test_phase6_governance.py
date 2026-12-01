"""Phase 6 governance: permissions (6.1), approvals (6.2), policies (6.4) and the
audit trail (6.5). The classes that need a database are in phase6_harness."""

import json
import os
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from tests.phase6_harness import (
    ADMIN, MANAGER, ORG, OTHER_ORG, OTHER_USER, USER, GovernanceTest,
)

from app.agent.dynamic import capabilities, org_limits, specialist_profiles
from app.agent.governance import approvals, audit, catalog, context, gate, policy, redaction
from app.memory.working_memory import cached_execute_tool
from app.tools import registry


_BACKEND = Path(__file__).resolve().parents[2] / "backend" / "src" / "agent-governance"


def governance(policy_values=None, *rules):
    return policy.Governance(
        ORG, {"enabled": True, **(policy_values or {})},
        {(r["subjectType"], r["subjectId"]): r for r in rules},
    )


def rule(subject_type, subject_id, allow=None, deny=None):
    return {"subjectType": subject_type, "subjectId": subject_id, "allow": allow or {}, "deny": deny or {}}


class CatalogTests(unittest.TestCase):
    def test_every_registered_tool_is_classified(self):
        self.assertEqual(sorted(catalog.TOOLS), sorted(d["name"] for d in registry.TOOL_DEFINITIONS))
        for integration, category, approval in catalog.TOOLS.values():
            self.assertIn(integration, catalog.INTEGRATIONS)
            self.assertIn(category, catalog.DATA_CATEGORIES)
            self.assertIn(approval, catalog.APPROVAL_CATEGORIES)

    def test_what_counts_as_a_write(self):
        self.assertTrue(catalog.is_write("send_email", {}))
        self.assertFalse(catalog.is_write("crm_deal", {}))
        self.assertFalse(catalog.is_write("crm_contact", {"action": "list"}))
        self.assertTrue(catalog.is_write("crm_contact", {}))  # defaults to upsert
        self.assertFalse(catalog.is_write("crm_create_task", {"confirmed": False}))
        self.assertTrue(catalog.is_write("crm_create_task", {"confirmed": True}))
        self.assertTrue(catalog.is_write("a_tool_added_later", {}))

    def test_financial_operations_of_generic_tools(self):
        self.assertIn("financial", catalog.approval_categories("zapier", {"tool_name": "xero_create_invoice"}))
        self.assertIn(
            "financial",
            catalog.approval_categories("integration_execute", {"resource_key": "payments", "endpoint_key": "create"}),
        )
        self.assertNotIn("financial", catalog.approval_categories("zapier", {"tool_name": "slack_send_message"}))


class PermissionRuleTests(unittest.TestCase):
    subject = policy.Subject(USER, ("manager", "consultant"))

    def check(self, gov, tool="crm_deal", chain=("default",)):
        return policy.check_tool(gov, self.subject, tool, {}, chain)

    def test_no_rules_restrict_nothing(self):
        self.assertTrue(self.check(governance()).allowed)

    def test_a_deny_at_any_level_wins_over_an_allow_elsewhere(self):
        allow_all = rule("user", USER, allow={"tools": ["crm_deal"]})
        for subject_type, subject_id in (
            ("organization", ORG), ("role", "manager"), ("role", "consultant"), ("user", USER), ("agent", "default"),
        ):
            rules = [rule(subject_type, subject_id, deny={"tools": ["crm_deal"]})]
            if subject_type != "user":
                rules.append(allow_all)  # an allow never lifts a deny
            self.assertEqual(self.check(governance(None, *rules)).code, "tool_not_permitted", subject_type)

    def test_allow_lists_intersect(self):
        gov = governance(
            None,
            rule("organization", ORG, allow={"tools": ["crm_deal", "crm_note"]}),
            rule("user", USER, allow={"tools": ["crm_note", "send_email"]}),
        )
        self.assertTrue(self.check(gov, "crm_note").allowed)
        self.assertFalse(self.check(gov, "crm_deal").allowed)
        # The user's list can't add what the organization's doesn't allow.
        self.assertFalse(self.check(gov, "send_email").allowed)

    def test_an_empty_allow_list_allows_nothing_and_null_is_no_restriction(self):
        self.assertFalse(self.check(governance(None, rule("user", USER, allow={"tools": []}))).allowed)
        self.assertTrue(self.check(governance(None, rule("user", USER, allow={"tools": None}))).allowed)

    def test_agents_capabilities_and_integrations(self):
        blocked_agent = governance(None, rule("organization", ORG, deny={"agents": ["sales"]}))
        self.assertEqual(self.check(blocked_agent, chain=("sales",)).code, "agent_not_permitted")
        no_crm = governance(None, rule("role", "manager", deny={"integrations": ["crm"]}))
        self.assertEqual(self.check(no_crm).code, "integration_not_permitted")
        covering = catalog.capabilities_of("crm_deal", ORG)
        self.assertTrue(covering)
        every = governance(None, rule("user", USER, deny={"capabilities": covering}))
        self.assertEqual(self.check(every).code, "capability_not_permitted")

    def test_one_custom_connector_can_be_blocked_on_its_own(self):
        gov = governance(None, rule("organization", ORG, deny={"integrations": ["custom:hubspot"]}))
        blocked = policy.check_tool(gov, self.subject, "integration_execute", {"provider": "HubSpot"}, ())
        other = policy.check_tool(gov, self.subject, "integration_execute", {"provider": "Pipedrive"}, ())
        self.assertFalse(blocked.allowed)
        self.assertTrue(other.allowed)

    def test_a_parent_agents_rule_applies_to_its_children(self):
        gov = governance(None, rule("agent", "specialist:research", deny={"tools": ["crm_deal"]}))
        child = ("default", "specialist:research", "specialist:sales")
        self.assertFalse(self.check(gov, chain=child).allowed)
        self.assertTrue(self.check(gov, chain=("default", "specialist:sales")).allowed)

    def test_a_child_cannot_regain_what_a_parent_may_not_use(self):
        gov = governance(
            None,
            rule("agent", "default", allow={"tools": ["crm_note"]}),
            rule("agent", "specialist:sales", allow={"tools": ["crm_note", "crm_deal"]}),
        )
        self.assertFalse(self.check(gov, chain=("default", "specialist:sales")).allowed)

    def test_data_access_rules(self):
        gov = governance({"dataAccessRules": [{"category": "crm", "allowedRoles": ["admin"]}]})
        self.assertEqual(self.check(gov).code, "data_access_denied")
        self.assertTrue(policy.check_tool(gov, policy.Subject(ADMIN, ("admin",)), "crm_deal", {}, ()).allowed)
        listed = governance({"dataAccessRules": [{"category": "crm", "allowedUserIds": [USER]}]})
        self.assertTrue(self.check(listed).allowed)


class BusinessHourTests(unittest.TestCase):
    HOURS = {"enabled": True, "timezone": "Asia/Kolkata", "days": [1, 2, 3, 4, 5], "start": "09:00", "end": "18:00"}

    def at(self, text, hours=None):
        return policy.within_business_hours(hours or self.HOURS, datetime.fromisoformat(text))

    def test_in_the_organizations_timezone(self):
        # Monday 30 November 2026, 10:00 and 20:00 in India.
        self.assertTrue(self.at("2026-11-30T04:30:00+00:00"))
        self.assertFalse(self.at("2026-11-30T14:30:00+00:00"))
        self.assertFalse(self.at("2026-11-29T04:30:00+00:00"))  # Sunday

    def test_an_overnight_window_belongs_to_the_day_it_started(self):
        hours = {**self.HOURS, "timezone": "UTC", "days": [5], "start": "22:00", "end": "06:00"}
        self.assertTrue(self.at("2026-11-27T23:00:00+00:00", hours))  # Friday night
        self.assertTrue(self.at("2026-11-28T05:00:00+00:00", hours))  # Saturday early
        self.assertFalse(self.at("2026-11-28T23:00:00+00:00", hours))

    def test_a_setting_that_cannot_be_read_is_closed(self):
        self.assertFalse(self.at("2026-11-30T04:30:00+00:00", {**self.HOURS, "timezone": "Mars/Base"}))
        self.assertFalse(self.at("2026-11-30T04:30:00+00:00", {**self.HOURS, "start": "nine"}))

    def test_scope(self):
        gov = governance({"businessHours": {**self.HOURS, "scope": "writes"}})
        night = datetime.fromisoformat("2026-11-30T20:00:00+00:00")
        self.assertTrue(policy.check_business_hours(gov, write=False, now=night).allowed)
        self.assertFalse(policy.check_business_hours(gov, write=True, now=night).allowed)


class ApprovalRuleTests(unittest.TestCase):
    def test_the_strictest_matching_rule_wins(self):
        gov = governance({"approvalRules": [
            {"category": "communication", "approverLevel": "manager", "expiresInHours": 48, "allowSelfApproval": True},
            {"category": "any", "approverLevel": "admin", "expiresInHours": 12},
        ]})
        requirement = policy.approval_requirement(gov, "send_email", {})
        self.assertEqual(requirement["approverLevel"], "admin")
        self.assertEqual(requirement["expiresInHours"], 12)
        self.assertFalse(requirement["allowSelfApproval"])

    def test_an_unreadable_approver_level_means_admin(self):
        gov = governance({"approvalRules": [{"category": "any", "approverLevel": "anyone"}]})
        self.assertEqual(policy.approval_requirement(gov, "send_email", {})["approverLevel"], "admin")

    def test_no_matching_rule_needs_nothing(self):
        gov = governance({"approvalRules": [{"category": "crm_write"}]})
        self.assertIsNone(policy.approval_requirement(gov, "send_email", {}))


class SwitchedOffTests(unittest.TestCase):
    def test_with_the_platform_switch_off_nothing_is_read(self):
        with patch("app.memory.mongo_client.get_client", side_effect=AssertionError("database read")), \
                patch("app.agent.governance.config.ENABLED", False):
            self.assertIsNone(policy.load(ORG))
            self.assertIsNone(gate.check_agent(ORG, USER, None))
            self.assertEqual(gate.billing_context("x"), {})
            self.assertFalse(gate.requires_metering(ORG))
            context.bind("r", "a")
            self.assertEqual(context.chain("r"), ())

    def test_an_organization_that_has_not_opted_in_is_not_governed(self):
        with patch("app.agent.governance.config.ENABLED", True), \
                patch("app.memory.mongo_client.get_client") as client:
            collection = client.return_value.get_database.return_value.agent_governance_policies
            for stored in (None, {"enabled": False}, {"autonomyLevel": "disabled"}):
                collection.find_one.return_value = stored
                self.assertIsNone(policy.load(ORG))


class RuntimePermissionTests(GovernanceTest):
    def test_a_denied_tool_never_runs_and_is_recorded(self):
        self.set_rule("user", USER, deny={"tools": ["crm_deal"]})
        reply = self.run_tool("crm_deal", {})
        self.assertTrue(reply.startswith("Tool 'crm_deal' is not permitted"), reply)
        self.assertEqual(self.ran("crm_deal"), 0)
        blocked = self.events("tool_blocked")
        self.assertEqual([(e["tool"], e["actorUserId"]) for e in blocked], [("crm_deal", USER)])

    def test_accounts_that_may_not_act_for_the_organization(self):
        for user in (OTHER_USER, "9" * 24, "not-an-id"):
            self.assertIn("not permitted", self.run_tool("crm_deal", {}, user=user), user)
        self.set_user(USER, active=False)
        self.assertIn("not permitted", self.run_tool("crm_deal", {}))
        self.set_user(USER, active=True, aiAccessEnabled=False)
        self.assertIn("not permitted", self.run_tool("crm_deal", {}))
        self.assertEqual(self.calls, [])

    def test_one_organizations_rules_and_records_never_reach_another(self):
        self.set_rule("organization", ORG, deny={"tools": ["crm_deal"]})
        self.set_policy(OTHER_ORG)
        reply = self.run_tool("crm_deal", {}, user=OTHER_USER, organization=OTHER_ORG)
        self.assertEqual(reply, "crm_deal data")
        self.assertEqual({e["organizationId"] for e in self.events(organization=OTHER_ORG)}, {OTHER_ORG})
        self.assertEqual(self.events(), [])

    def test_a_rule_naming_another_organization_changes_nothing(self):
        self.set_rule("user", USER, deny={"tools": ["crm_deal"]}, organization=OTHER_ORG)
        self.assertEqual(self.run_tool("crm_deal", {}), "crm_deal data")

    def test_revocation_applies_to_the_very_next_call(self):
        self.assertEqual(self.run_tool("crm_deal", {}), "crm_deal data")
        self.set_rule("user", USER, deny={"tools": ["crm_deal"]})
        self.assertIn("not permitted", self.run_tool("crm_deal", {}))
        self.assertEqual(self.ran("crm_deal"), 1)

    def test_a_cached_result_is_not_served_after_revocation(self):
        """Needs Redis; without it there is no cache to serve from."""
        from app.cache.redis_client import get_client

        try:
            get_client().ping()
        except Exception:
            self.skipTest("Redis isn't reachable")
        tool_input = {"action": "list", "marker": str(time.time())}
        tool_context = self.context()
        with patch("app.tools.registry._validate_input", return_value=None):
            first = cached_execute_tool("crm_deal", tool_input, tool_context)
            again = cached_execute_tool("crm_deal", tool_input, tool_context)
            self.assertEqual((first, again, self.ran("crm_deal")), ("crm_deal data", "crm_deal data", 1))
            self.set_rule("user", USER, deny={"tools": ["crm_deal"]})
            revoked = cached_execute_tool("crm_deal", tool_input, tool_context)
            self.assertIn("not permitted", revoked)
            self.set_rule("user", USER)
            # The refusal itself wasn't cached over the real result.
            self.assertEqual(cached_execute_tool("crm_deal", tool_input, tool_context), "crm_deal data")

    def test_a_specialists_rule_follows_its_sub_agents(self):
        self.set_rule("agent", "specialist:research", deny={"tools": ["crm_deal"]})
        context.bind("req-1", None)
        self.addCleanup(context.unbind, "req-1")
        context.register_instance("req-1", "parent", "research", None)
        context.register_instance("req-1", "child", "sales", "parent")
        reply = self.run_tool("crm_deal", {}, agent_instance_id="child", parent_agent_id="parent")
        self.assertIn("not permitted", reply)
        blocked = self.events("tool_blocked")[-1]
        self.assertEqual(
            (blocked["parentExecutionId"], blocked["executionId"], blocked["specialistId"]),
            ("req-1", "child", "sales"),
        )

    def test_the_selected_agent(self):
        self.set_rule("role", "agent_user", deny={"agents": ["sales_consultant"]})
        self.assertIsNotNone(gate.check_agent(ORG, USER, "sales_consultant"))
        self.assertIsNone(gate.check_agent(ORG, USER, None))
        self.assertIsNone(gate.check_agent(ORG, ADMIN, "sales_consultant"))
        self.assertIsNotNone(gate.check_agent(ORG, OTHER_USER, None))
        self.assertEqual(self.events("agent_blocked")[0]["agentId"], "sales_consultant")

    def test_a_made_up_agent_id_is_the_default_agent(self):
        """It runs as the unrestricted default assistant, so that is what the
        rules and budgets must see."""
        self.set_rule("user", USER, deny={"agents": ["default"]})
        self.db.agent_roles.insert_one({"organizationId": ORG, "slug": "mine", "status": "active"})
        self.db.agent_roles.insert_one({"organizationId": OTHER_ORG, "slug": "theirs", "status": "active"})
        self.db.agent_roles.insert_one({"organizationId": ORG, "slug": "draft", "status": "draft"})
        for made_up in ("anything", "theirs", "draft", "specialist:research"):
            self.assertIsNotNone(gate.check_agent(ORG, USER, made_up), made_up)
            self.assertEqual(gate.billing_context(made_up, organization_id=ORG), {"agent_id": "default"}, made_up)
            context.bind("req-x", made_up, ORG)
            self.addCleanup(context.unbind, "req-x")
            self.assertEqual(context.chain("req-x"), ("default",), made_up)
        self.assertIsNone(gate.check_agent(ORG, USER, "mine"))
        self.assertEqual(gate.billing_context("mine", organization_id=ORG), {"agent_id": "mine"})

    def test_an_unreadable_policy_refuses(self):
        with patch("app.agent.governance.policy.get_db", side_effect=RuntimeError("down")):
            reply = self.run_tool("crm_deal", {})
            self.assertIn("couldn't be checked", reply)
            self.assertIsNotNone(gate.check_agent(ORG, USER, None))
            self.assertFalse(gate.delegation_allowed(ORG))
        self.assertEqual(self.calls, [])

    def test_blocked_capabilities_are_not_offered_to_the_planner(self):
        self.set_rule("user", USER, deny={"agents": ["specialist:finance"], "capabilities": ["email_reading"]})
        overrides = gate.restrict_overrides({"disabledCapabilities": ["kept"]}, ORG, USER, None)
        self.assertEqual(overrides["disabledCapabilities"], ["kept", "email_reading"])
        self.assertEqual(overrides["disabledSpecialists"], ["finance"])


class PolicyLimitTests(GovernanceTest):
    def test_depth_and_run_time_only_tighten(self):
        base = org_limits.resolve(None)
        self.set_policy(maxDelegationDepth=1, maxExecutionSeconds=30)
        tightened = gate.tighten_limits(ORG, base)
        self.assertEqual((tightened.max_depth, tightened.max_execution_seconds), (1, 30))
        self.set_policy(maxDelegationDepth=99, maxExecutionSeconds=999_999)
        self.assertEqual(gate.tighten_limits(ORG, base), base)

    def test_autonomy_levels(self):
        expected = {
            "disabled": (False, False, False), "assist": (True, False, False),
            "supervised": (True, True, True), "standard": (True, True, False),
            "nonsense": (False, False, False),
        }
        for level, values in expected.items():
            self.set_policy(autonomyLevel=level)
            self.assertEqual(
                (gate.delegation_allowed(ORG), gate.workflows_allowed(ORG), gate.plan_review_forced(ORG)),
                values, level,
            )

    def test_business_hours_stop_a_write_at_execution(self):
        self.set_policy(businessHours={
            "enabled": True, "scope": "writes", "timezone": "UTC", "days": [], "start": "00:00", "end": "23:59",
        })
        self.assertIn("business hours", self.email())
        self.assertEqual(self.ran("send_email"), 0)
        self.assertEqual(self.run_tool("crm_deal", {}), "crm_deal data")

    def test_a_hard_budget_forbids_unmetered_work(self):
        self.assertFalse(gate.requires_metering(ORG))
        self.db.governance_budgets.insert_one({"organizationId": ORG, "enabled": True, "hardLimit": True})
        self.assertTrue(gate.requires_metering(ORG))
        self.assertFalse(gate.requires_metering(OTHER_ORG))

    def test_reserve_fails_closed_only_when_a_hard_budget_applies(self):
        import requests

        from app.billing import client

        with patch("app.billing.client.requests.post", side_effect=requests.ConnectionError("down")):
            self.assertEqual(client.reserve(ORG, USER, "r", "c")["reservationId"], "")
            self.db.governance_budgets.insert_one({"organizationId": ORG, "enabled": True, "hardLimit": True})
            with self.assertRaises(client.InsufficientCreditsError):
                client.reserve(ORG, USER, "r", "c")


class ChatApprovalTests(GovernanceTest):
    def setUp(self):
        super().setUp()
        self.require_approval()

    def test_a_write_waits_for_approval_and_then_runs_once(self):
        first = self.email()
        self.assertIn("needs approval", first)
        self.assertEqual(self.ran("send_email"), 0)
        (request,) = self.approvals()
        self.assertEqual((request["status"], request["requestedBy"]), ("pending", USER))

        self.decide(request)
        self.assertEqual(self.email(request_id="req-2"), "Email sent to boss@example.com.")
        self.assertEqual(self.ran("send_email"), 1)

        replay = self.email(request_id="req-3")
        self.assertIn("needs approval", replay)
        self.assertEqual(self.ran("send_email"), 1)
        self.assertEqual([a["status"] for a in self.approvals()], ["consumed", "pending"])

    def test_asking_twice_opens_one_request(self):
        self.email()
        self.email(request_id="req-2")
        self.assertEqual(len(self.approvals()), 1)

    def test_concurrent_requests_open_one(self):
        with ThreadPoolExecutor(8) as pool:
            list(pool.map(lambda n: self.email(request_id=f"r{n}"), range(8)))
        self.assertEqual(len(self.approvals(open=True)), 1)

    def test_one_approval_runs_one_of_many_concurrent_calls(self):
        self.email()
        self.decide(self.approvals()[0])
        with ThreadPoolExecutor(8) as pool:
            replies = list(pool.map(lambda n: self.email(request_id=f"r{n}"), range(8)))
        self.assertEqual(self.ran("send_email"), 1)
        self.assertEqual(sum(r.startswith("Email sent") for r in replies), 1)

    def test_an_approval_is_for_the_exact_input(self):
        self.email()
        self.decide(self.approvals()[0])
        changed = self.run_tool("send_email", {"to": "someone@else.com", "subject": "S", "body": "B"})
        self.assertIn("needs approval", changed)
        self.assertEqual(self.ran("send_email"), 0)

    def test_an_approval_is_not_transferable_between_users(self):
        self.email()
        self.decide(self.approvals()[0])
        self.assertIn("needs approval", self.email(user=ADMIN))
        self.assertEqual(self.ran("send_email"), 0)

    def test_an_expired_approval_does_not_run(self):
        self.email()
        approval = self.approvals()[0]
        self.decide(approval)
        self.db.agent_approvals.update_one(
            {"_id": approval["_id"]}, {"$set": {"expiresAt": datetime.now(timezone.utc) - timedelta(seconds=1)}}
        )
        self.assertIn("needs approval", self.email())
        self.assertEqual(self.ran("send_email"), 0)
        self.assertEqual(self.db.agent_approvals.find_one({"_id": approval["_id"]})["status"], "expired")

    def test_a_rejection_is_not_asked_again(self):
        self.email()
        self.decide(self.approvals()[0], "rejected", comment="Not this one")
        reply = self.email()
        self.assertIn("rejected", reply)
        self.assertIn("Not this one", reply)
        self.assertEqual(len(self.approvals()), 1)

    def test_the_approver_is_checked_again_at_execution(self):
        cases = {
            "demoted": dict(roles=["consultant"]), "deactivated": dict(active=False),
            "moved": dict(organizationId=OTHER_ORG),
        }
        for number, (name, change) in enumerate(cases.items()):
            with self.subTest(name):
                self.set_user(MANAGER, roles=["manager"], active=True, organizationId=ORG)
                tool_input = {"to": "boss@example.com", "subject": name, "body": "B"}
                self.run_tool("send_email", tool_input)
                self.decide(self.approvals(status="pending")[-1])
                self.set_user(MANAGER, **change)
                self.assertIn("needs approval", self.run_tool("send_email", tool_input))
                self.assertEqual(self.ran("send_email"), 0)
        self.assertEqual(len(self.approvals(status="invalidated")), len(cases))

    def test_a_rule_tightened_after_approval_applies(self):
        self.email()
        self.decide(self.approvals()[0])
        self.require_approval(approverLevel="admin")
        self.assertIn("needs approval", self.email())
        self.assertEqual(self.ran("send_email"), 0)

    def test_nobody_approves_their_own_request_by_default(self):
        self.email(user=ADMIN)
        self.decide(self.approvals()[0], by=ADMIN)  # even if the record says so
        self.assertIn("needs approval", self.email(user=ADMIN))
        self.assertEqual(self.ran("send_email"), 0)

    def test_permission_revoked_after_approval(self):
        self.email()
        self.decide(self.approvals()[0])
        self.set_rule("user", USER, deny={"tools": ["send_email"]})
        self.assertIn("not permitted", self.email())
        self.assertEqual(self.ran("send_email"), 0)
        self.assertEqual(self.approvals()[0]["status"], "approved")  # not used up

    def test_a_forged_approval_reference_is_refused(self):
        self.email()
        approval = self.approvals()[0]
        reply = self.email(governance_approval=approval["_id"], governance_execution_ref="made-up")
        self.assertIn("doesn't match", reply)
        self.assertEqual(self.ran("send_email"), 0)

    def test_a_flag_in_the_input_is_not_an_approval(self):
        reply = self.run_tool(
            "crm_create_task", {"source": "zoho", "subject": "x", "confirmed": True}, user=USER
        )
        self.assertEqual(reply, "crm_create_task data")  # no crm_write rule yet
        self.require_approval("crm_write")
        again = self.run_tool("crm_create_task", {"source": "zoho", "subject": "y", "confirmed": True})
        self.assertIn("needs approval", again)

    def test_previews_and_reads_need_no_approval(self):
        self.require_approval("any")
        self.assertEqual(
            self.run_tool("crm_create_task", {"source": "zoho", "subject": "x"}), "crm_create_task data"
        )
        self.assertEqual(self.run_tool("crm_deal", {}), "crm_deal data")
        self.assertEqual(self.approvals(), [])

    def test_unattended_work_cannot_write_what_needs_approval(self):
        self.assertIn("no person asked", self.email(user="*"))
        self.assertEqual(self.ran("send_email"), 0)


class AuditTrailTests(GovernanceTest):
    def test_reads_and_writes_are_recorded_without_their_content(self):
        self.run_tool("crm_deal", {})
        self.run_tool("send_email", {"to": "boss@example.com", "subject": "Salary 90000", "body": "sk-abc private"})
        types = [e["eventType"] for e in self.assert_chain_intact()]
        self.assertEqual(types, ["data_access", "external_write_started", "external_write_finished"])
        stored = str(self.events())
        for private in ("boss@example.com", "Salary 90000", "sk-abc private"):
            self.assertNotIn(private, stored)

    def test_a_write_that_cannot_be_recorded_does_not_happen(self):
        with patch("app.agent.governance.audit.append", side_effect=audit.AuditUnavailable("down")):
            self.assertIn("not permitted", self.email())
            self.assertEqual(self.run_tool("crm_deal", {}), "crm_deal data")  # a read still answers
        self.assertEqual(self.ran("send_email"), 0)

    def test_concurrent_writers_make_one_unbroken_chain(self):
        with ThreadPoolExecutor(12) as pool:
            list(pool.map(lambda n: audit.require(ORG, "test", executionId=str(n)), range(60)))
        self.assertEqual(len(self.assert_chain_intact()), 60)

    def test_writers_without_a_shared_lock_still_make_one_chain(self):
        """As two processes would: only the unique position keeps them apart."""
        with patch("app.agent.governance.audit._lock_for", side_effect=lambda o: threading.Lock()):
            with ThreadPoolExecutor(6) as pool:
                list(pool.map(lambda n: audit.require(ORG, "test", executionId=str(n)), range(30)))
        self.assertEqual(len(self.assert_chain_intact()), 30)

    def test_changed_and_removed_records_are_detectable(self):
        for number in range(4):
            audit.require(ORG, "test", executionId=str(number))
        self.db.agent_audit_events.update_one({"_id": f"{ORG}:2"}, {"$set": {"outcome": "edited"}})
        second = self.db.agent_audit_events.find_one({"_id": f"{ORG}:2"})
        self.assertNotEqual(second["hash"], audit.sign(audit.canonical(second)))
        # A removed tail: the next record continues from the head, leaving a gap.
        self.db.agent_audit_events.delete_many({"organizationId": ORG, "seq": {"$gte": 3}})
        self.assertEqual(audit.require(ORG, "test")["seq"], 5)

    def test_each_organization_has_its_own_chain(self):
        audit.require(ORG, "test")
        audit.require(OTHER_ORG, "test")
        audit.require(ORG, "test")
        self.assertEqual([e["seq"] for e in self.assert_chain_intact()], [1, 2])
        self.assertEqual([e["seq"] for e in self.assert_chain_intact(OTHER_ORG)], [1])

    def test_delegated_executions_record_parent_and_child_ids(self):
        from app.agent.dynamic import execution_report

        execution_report.save({
            "organizationId": ORG, "requestId": "parent-1", "userId": USER, "status": "partial",
            "childAgentCount": 1, "budget": {"spentTokens": 10, "modelCalls": 2},
            "tasks": [{
                "taskId": "child-1", "parentTaskId": None, "agentRole": "Analyst", "status": "failed",
                "failureReason": "timed_out", "selection": {"specialist": "sales"},
                "lookups": [{"tool": "crm_deal"}],
            }],
        })
        parent, child = self.assert_chain_intact()
        self.assertEqual((parent["eventType"], parent["executionId"]), ("delegated_execution", "parent-1"))
        self.assertEqual(
            (child["parentExecutionId"], child["executionId"], child["specialistId"], child["reason"]),
            ("parent-1", "child-1", "sales", "timed_out"),
        )


class RedactionTests(GovernanceTest):
    SECRETS = (
        "sk-ant-abcdefghijklmnopqrstuvwxyz123456", "Bearer abcdef1234567890XYZ", "password=hunter2secret",
        "mongodb://admin:s3cretpw@db.local", "4111 1111 1111 1111", "pat_abcdefghij1234567890",
    )

    def test_audit_text_is_redacted(self):
        text = " ; ".join(self.SECRETS) + " ; jane.doe@example.com"
        audit.require(ORG, "test", reason=text, details={"note": text})
        stored = str(self.events())
        for secret in (
            "sk-ant-abc", "abcdef1234567890XYZ", "hunter2secret", "s3cretpw", "4111 1111", "pat_abcdefghij",
            "jane.doe@example.com",
        ):
            self.assertNotIn(secret, stored)
        self.assertIn("j***@example.com", stored)

    def test_an_approval_keeps_what_a_person_needs_and_no_credentials(self):
        self.require_approval("integration")
        self.run_tool("integration_execute", {
            "provider": "x", "resource_key": "r", "endpoint_key": "e",
            "body": {"apiKey": "live-key-123456", "password": "hunter2", "amount": 40, "to": "jane@example.com"},
        })
        payload = self.approvals()[0]["payload"]["body"]
        self.assertEqual(payload["apiKey"], redaction.REDACTED)
        self.assertEqual(payload["password"], redaction.REDACTED)
        self.assertEqual((payload["amount"], payload["to"]), (40, "jane@example.com"))



class ContractTests(unittest.TestCase):
    """What the backend shows and hashes must match what is enforced here."""

    def test_the_backend_catalog_matches(self):
        shared = json.loads((_BACKEND / "governance-catalog.contract.json").read_text(encoding="utf-8"))
        self.assertEqual(
            shared["tools"],
            {name: {"integration": v[0], "dataCategory": v[1], "approvalCategory": v[2]}
             for name, v in catalog.TOOLS.items()},
        )
        self.assertEqual(shared["integrations"], list(catalog.INTEGRATIONS))
        self.assertEqual([c["id"] for c in shared["capabilities"]],
                         [c.id for c in capabilities.registry.all(None)])
        self.assertEqual([s["id"] for s in shared["specialists"]],
                         [p.id for p in specialist_profiles.profiles.all(None)])

    def test_the_audit_hash_form(self):
        fixture = json.loads(
            (Path(__file__).parent / "fixtures" / "governance_audit_contract.json").read_text(encoding="utf-8")
        )
        with patch.dict(os.environ, {"AUDIT_HMAC_SECRET": fixture["secret"]}):
            self.assertEqual(audit.canonical(fixture["record"]), fixture["canonical"])
            self.assertEqual(audit.sign(fixture["canonical"]), fixture["hash"])


if __name__ == "__main__":
    unittest.main()
