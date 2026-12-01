"""Phase 5.1: task understanding and plan validation. No model call is made."""

import unittest
from unittest.mock import patch

from tests.phase5_harness import ORG, USER, BASE, Phase5Test, action_step, raw_plan, read_step

from app.agent.autonomy import action_catalog, config, planner
from app.agent.dynamic import availability, specialist_profiles, tool_policy

GOAL = "Review our open deals, check the quotes and email a summary to boss@example.com by Friday."


class PlannerTest(Phase5Test):
    def catalog(self, tools=None):
        catalog = availability.discover(
            ORG, USER, tool_policy.permitted_tools(tools), settings_overrides=self.settings
        )
        specialist_profiles.discover(catalog, settings_overrides=self.settings)
        return catalog

    def check(self, tool, role_tools=None, actions_enabled=True):
        return action_catalog.blocked_reason(
            tool, organization_id=ORG, user_id=USER, access=self.access, role_tools=role_tools,
            actions_enabled=actions_enabled,
        )

    def build(self, raw, **kwargs):
        return planner.build_plan(
            raw, GOAL, catalog=self.catalog(), action_check=lambda t: self.check(t, **kwargs), today="2026-11-30"
        )

    def test_complex_request_becomes_a_structured_plan(self):
        raw = raw_plan(
            read_step("deals", tools=["crm_deal"], specialist="sales", selection_confidence=0.9),
            read_step("quotes", tools=["crm_quote"], required_capabilities=["sales_pipeline"]),
            action_step("mail", payload={"to": "boss@example.com"}, depends_on=["deals", "quotes"]),
            expected_outcomes=["a summary is sent"], constraints=["only open deals"], deadline="2026-12-04",
            priority="high", required_capabilities=["sales_pipeline", "invoice_payment_status"],
        )
        plan = self.build(raw)

        self.assertEqual(plan["understanding"]["deadline"], "2026-12-04")
        self.assertFalse(plan["understanding"]["deadlinePassed"])
        self.assertEqual(plan["understanding"]["priority"], "high")
        self.assertEqual(plan["understanding"]["constraints"], ["only open deals"])
        deals, quotes, mail = plan["steps"]
        self.assertEqual([deals["id"], quotes["id"], mail["id"]], ["s1", "s2", "s3"])
        self.assertEqual(mail["dependsOn"], ["s1", "s2"])
        self.assertEqual(deals["specialist"], "sales")
        self.assertEqual(deals["tools"], ["crm_deal"])
        self.assertEqual(plan["requirements"]["approvalSteps"], ["s3"])
        self.assertEqual(plan["requirements"]["readOnlySteps"], ["s1", "s2"])
        # A capability nothing here can do is named, not guessed around.
        self.assertIn("invoice_payment_status", [u["id"] for u in plan["requirements"]["unmetCapabilities"]])

    def test_every_write_needs_approval_whatever_the_plan_says(self):
        raw = raw_plan({**action_step("mail"), "requires_approval": False, "requiresApproval": False})
        self.assertTrue(self.build(raw)["steps"][0]["requiresApproval"])

    def test_a_read_step_never_gets_a_write_tool(self):
        raw = raw_plan(read_step("sneaky", tools=["send_email", "integration_execute", "remember", "crm_deal"]))
        step = self.build(raw)["steps"][0]
        self.assertEqual(step["tools"], ["crm_deal"])
        self.assertIn("send_email", step["missingTools"])
        self.assertEqual(step["kind"], "read")

    def test_missing_information_is_asked_for_instead_of_invented(self):
        raw = raw_plan(missing=[{"question": "Who should receive it?", "blocking": True}])
        plan = self.build(raw)
        self.assertEqual(plan["steps"], [])
        self.assertEqual(plan["questions"], [{"question": "Who should receive it?", "blocking": True, "answer": None}])

    def test_a_plan_with_no_steps_and_no_blocking_question_is_refused(self):
        with self.assertRaises(planner.PlanError):
            self.build(raw_plan(missing=[{"question": "Anything else?", "blocking": False}]))

    def test_invalid_structures_are_refused_whole(self):
        cases = {
            "cycle": raw_plan(read_step("a", depends_on=["b"]), read_step("b", depends_on=["a"])),
            "unknown dependency": raw_plan(read_step("a", depends_on=["zz"])),
            "self dependency": raw_plan(read_step("a", depends_on=["a"])),
            "duplicate task": raw_plan(read_step("a", "same task"), read_step("b", "same task")),
            "duplicate id": raw_plan(read_step("a", "one"), read_step("a", "two")),
            "unsupported action": raw_plan(action_step("pay", tool="integration_execute")),
            "no task": raw_plan({"id": "a", "title": "a", "kind": "read"}),
            "bad kind": raw_plan({"id": "a", "title": "a", "task": "t", "kind": "write"}),
            "too many": raw_plan(*[read_step(f"x{i}") for i in range(config.MAX_STEPS + 1)]),
            "not a dict": raw_plan("do it"),
        }
        for name, raw in cases.items():
            with self.subTest(name), self.assertRaises(planner.PlanError):
                self.build(raw)

    def test_a_disconnected_integration_blocks_only_the_step_that_needs_it(self):
        self.unavailable.add("gmail_lookup")
        self.unavailable.add("outlook_lookup")
        plan = self.build(raw_plan(read_step("mail", tools=["gmail_lookup"]), read_step("deals")))
        self.assertEqual(self.step(plan, "mail")["status"], "blocked")
        self.assertEqual(self.step(plan, "mail")["failure"]["category"], "integration_unavailable")
        self.assertEqual(self.step(plan, "deals")["status"], "pending")
        self.assertIn("gmail_lookup", plan["requirements"]["unavailableTools"])

    def test_actions_are_blocked_by_settings_permissions_role_and_connection(self):
        cases = [
            ("disabled", dict(actions_enabled=False)),
            ("tools_not_allowed", dict(role_tools=["crm_deal"])),
        ]
        for code, kwargs in cases:
            with self.subTest(code):
                step = self.build(raw_plan(action_step("mail")), **kwargs)["steps"][0]
                self.assertEqual((step["status"], step["failure"]["category"]), ("blocked", code))
        self.access = availability.UserAccess("permissions", frozenset({"customers:view"}))
        step = self.build(raw_plan(action_step("task", tool="crm_create_task")))["steps"][0]
        self.assertEqual(step["failure"]["category"], "not_permitted")
        self.access = availability.UNKNOWN_ACCESS
        self.assertEqual(self.check("send_email")[0], "not_permitted")
        self.access = availability.UserAccess("full")
        self.unavailable.add("crm_create_task")
        self.assertEqual(self.check("crm_create_task")[0], "not_connected")

    def test_email_is_not_offered_without_a_mail_server(self):
        # send_email would answer "Stub: would email ..." and look successful.
        with patch("app.config.settings.smtp_host", ""):
            self.assertEqual(self.check("send_email")[0], "not_connected")

    def test_the_model_is_only_offered_what_the_user_may_use(self):
        self.access = availability.UserAccess("permissions", frozenset())
        catalog = self.catalog()
        tool = planner.plan_tool(catalog, [])
        step = tool["input_schema"]["properties"]["steps"]["items"]["properties"]
        self.assertNotIn("crm_deal", step["tools"]["items"].get("enum", []))
        self.assertEqual(step["kind"]["enum"], ["read"])
        self.assertNotIn("action", step)
        schema = planner.plan_tool(catalog, ["send_email"])["input_schema"]["properties"]["steps"]["items"]
        self.assertEqual(schema["properties"]["action"]["properties"]["tool"]["enum"], ["send_email"])

    def test_confirmed_is_never_part_of_an_action_input(self):
        self.assertNotIn("confirmed", action_catalog.input_schema("crm_create_task")["properties"])
        step = self.build(raw_plan(action_step(
            "task", tool="crm_create_task", payload={"subject": "x", "confirmed": True, "extra": 1}
        )))["steps"][0]
        self.assertEqual(step["action"]["draft"], {"subject": "x"})

    def test_an_unreadable_deadline_is_dropped_and_a_past_one_flagged(self):
        self.assertIsNone(planner.understanding_from({"deadline": "next Friday"}, today="2026-11-30")["deadline"])
        self.assertTrue(planner.understanding_from({"deadline": "2026-01-01"}, today="2026-11-30")["deadlinePassed"])

    def test_estimate_uses_the_server_rates_and_flags_an_unaffordable_plan(self):
        steps = self.build(raw_plan(read_step("a"), read_step("b")))["steps"]
        with patch("app.agent.autonomy.planner.estimate_cost", return_value=0.5) as priced:
            roomy = planner.estimate(steps, budget_limit_usd=2.0)
            tight = planner.estimate(steps, budget_limit_usd=0.1)
        self.assertEqual(priced.call_args.args[2], "anthropic")
        self.assertEqual((roomy["percentOfBudget"], roomy["withinBudget"]), (25, True))
        self.assertFalse(tight["withinBudget"])
        self.assertEqual(roomy["modelCalls"], 7)  # two steps and the final answer
        self.assertEqual(roomy["basis"], "platform_default")

    def test_one_step_plan_has_no_final_synthesis_in_its_estimate(self):
        steps = self.build(raw_plan(read_step("only")))["steps"]
        self.assertEqual(planner.estimate(steps, budget_limit_usd=2.0)["modelCalls"], 3)

    def test_preferences_only_narrow(self):
        self.settings = {"enabled": True, "workflow": {
            "maxParallelSteps": 99, "retentionDays": 1, "maxCostUsd": 50, "actionsEnabled": "yes",
        }}
        prefs = config.preferences(ORG)
        self.assertEqual((prefs.max_parallel_steps, prefs.retention_days), (4, 7))
        self.assertFalse(prefs.actions_enabled)  # only a real true turns writes on
        self.assertLessEqual(config.workflow_cost_limit(BASE, prefs), BASE.max_cost_usd)

    def test_every_gate_is_needed(self):
        flags = ("app.agent.dynamic.runner.ENABLED", "app.agent.dynamic.runner.SPECIALISTS_ENABLED",
                 "app.agent.autonomy.config.AUTONOMY_ENABLED")
        for off in (None, *flags):
            with self.subTest(off=off):
                patches = [patch(flag, flag != off) for flag in flags]
                for item in patches:
                    item.start()
                try:
                    self.assertEqual(config.enabled_for(ORG), off is None)
                    self.assertFalse(config.enabled_for(None))
                    self.settings = {"enabled": False}
                    self.assertFalse(config.enabled_for(ORG))
                    self.settings = {"enabled": True}
                finally:
                    for item in patches:
                        item.stop()


if __name__ == "__main__":
    unittest.main()
