"""Phase 4.2 (through the factory) and 4.3: specialist selection on the real
engine. See tests/phase4_harness.py for what is faked.

    .venv/Scripts/python.exe -m unittest tests.test_dynamic_agents_phase4_selection
"""

import unittest
from unittest.mock import patch

from tests.phase4_harness import (  # noqa: I001 - adds the project to sys.path
    ALL_TOOLS, EngineTest, M, ORG, briefing_of, entry, plan, task_of,
)

from app.agent import orchestrator
from app.agent.anthropic_client import _dynamic_plan_tool
from app.agent.dynamic import availability, runner, selection, task_plan

MANAGED_NO_CRM = availability.UserAccess("permissions", frozenset({"ai_agent:create"}))


class DiscoveryBeforePlanningTests(EngineTest):
    def test_the_planner_sees_the_catalog_before_it_assigns_anything(self):
        _, _, planned = self.run_root({}, unavailable=("gorilladash_lookup", "gorilladash_action"))
        call = planned["root"]
        self.assertIn("- finance: Finance Specialist", call["context_note"])
        self.assertIn("invoice_payment_status (Invoices and payments)", call["context_note"])
        self.assertIn("gorilladash_data", call["context_note"])  # listed as not available
        self.assertIn("crm", call["selection"]["specialists"])
        self.assertNotIn("gorilladash_lookup", call["available_tools"])

    def test_unavailable_and_unauthorized_tools_are_never_offered(self):
        _, states, planned = self.run_root(
            {}, access=MANAGED_NO_CRM, unavailable=("gmail_lookup",)
        )
        offered = set(planned["root"]["available_tools"])
        for tool in ("crm_deal", "crm_contact", "crm_quote", "gmail_lookup", "outlook_lookup"):
            self.assertNotIn(tool, offered)
        self.assertLessEqual(set(states[0]["allowed_tools"]), offered)
        for line in planned["root"]["context_note"].splitlines():
            if line.startswith("- ") and "Tools:" in line:
                self.assertNotIn("crm_deal", line.split("Tools:")[1])

    def test_without_phase_4_nothing_is_added(self):
        result, states, planned = self.run_root({}, specialists=False, unavailable=("crm_deal",))
        self.assertNotIn("selection", planned["root"])
        self.assertNotIn("Specialists you can assign", planned["root"]["context_note"] or "")
        self.assertEqual(set(planned["root"]["available_tools"]), set(ALL_TOOLS))
        self.assertNotIn("selection", result)
        self.assertNotIn("tool_scope", result)

    def test_the_runner_passes_the_flag_only_when_it_is_on(self):
        for flag, expected in ((False, False), (True, True)):
            with patch("app.agent.dynamic.runner.ENABLED", True), \
                    patch("app.agent.dynamic.runner.SPECIALISTS_ENABLED", flag), \
                    patch("app.agent.dynamic.runner.org_limits.is_org_enabled", return_value=True), \
                    patch("app.agent.dynamic.runner.master_agent.run_task") as run_task:
                runner.run("t", organization_id=ORG)
            self.assertEqual(run_task.call_args.kwargs.get("specialists", False), expected)

    def test_a_broken_discovery_falls_back_to_the_earlier_behaviour(self):
        with patch(f"{M}.availability.discover", side_effect=RuntimeError("boom")):
            result, _, planned = self.run_root({})
        self.assertNotIn("selection", planned["root"])
        self.assertEqual(result["agents"][0].status, "done")


class SelectionTests(EngineTest):
    def test_one_specialist_gets_its_profile_and_only_its_tools(self):
        plans = {"root": plan(entry("a", "finance", tools=("crm_quote", "outlook_lookup")), required=())}
        result, states, _ = self.run_root(plans, system_prompt="PERSONA")
        a = self.state_for(states, "a")
        self.assertEqual(a["allowed_tools"], ["crm_quote"])
        self.assertIn("You are working as the Finance Specialist", a["system_prompt"])
        self.assertTrue(a["system_prompt"].startswith("PERSONA"))
        record = self.record(result, "a")
        self.assertEqual((record["specialist"], record["selection"]["how"]), ("finance", "planner"))
        self.assertEqual(record["unavailable_tools"], ["outlook_lookup"])
        self.assertIn("outlook_lookup", briefing_of(a))

    def test_several_specialists_each_get_their_own(self):
        plans = {"root": plan(entry("a", "finance", tools=("crm_quote",)), entry("b", "crm", tools=("crm_contact",)))}
        result, states, _ = self.run_root(plans)
        self.assertEqual({r["specialist"] for r in result["plan"][1:]}, {"finance", "crm"})
        self.assertNotIn("CRM Specialist", self.state_for(states, "a")["system_prompt"])

    def test_a_specialist_never_gets_more_than_the_requests_own_tools(self):
        plans = {"root": plan(entry("a", "crm", tools=("crm_contact", "crm_note")), entry("b", tools=()))}
        _, states, _ = self.run_root(plans, parent_allowed_tools=["crm_contact"])
        self.assertEqual(self.state_for(states, "a")["allowed_tools"], ["crm_contact"])

    def test_a_simple_request_is_handled_directly(self):
        plans = {"root": plan(entry("a", "crm", tools=("crm_contact",)), complexity="simple")}
        result, states, _ = self.run_root(plans)
        self.assertEqual([task_of(s) for s in states], ["root"])
        self.assertEqual(states[0]["allowed_tools"], ["crm_contact"])
        self.assertEqual(len(result["plan"]), 1)
        self.assertEqual(result["selection"]["complexity"], "simple")

    def test_a_complex_single_specialist_delegation_is_kept(self):
        plans = {"root": plan(entry("a", "crm", tools=("crm_contact",)), complexity="moderate")}
        result, states, _ = self.run_root(plans)
        self.assertEqual([task_of(s) for s in states], ["a"])

    def test_low_confidence_runs_an_ordinary_sub_agent(self):
        plans = {"root": [entry("a", "finance", selection_confidence=0.2), entry("b")]}
        result, states, _ = self.run_root(plans)
        record = self.record(result, "a")
        self.assertIsNone(record["specialist"])
        self.assertEqual(record["selection"]["code"], selection.LOW_CONFIDENCE)
        self.assertNotIn("You are working as", self.state_for(states, "a")["system_prompt"])

    def test_an_unknown_specialist_name_grants_nothing(self):
        plans = {"root": [entry("a", "superuser", tools=("send_email", "crm_deal")), entry("b")]}
        result, states, _ = self.run_root(plans)
        self.assertEqual(self.state_for(states, "a")["allowed_tools"], ["crm_deal"])
        self.assertEqual(self.record(result, "a")["selection"]["code"], selection.UNKNOWN_SPECIALIST)

    def test_an_unavailable_specialist_is_not_run_and_its_dependents_wait_for_nothing(self):
        plans = {"root": [entry("a", "hr", tools=("employee_lookup",)), entry("b"), entry("c", depends_on=["a"])]}
        result, states, _ = self.run_root(plans, org_settings={"disabledSpecialists": ["hr"]})
        self.assertEqual([task_of(s) for s in states], ["b"])
        self.assertEqual(self.record(result, "a")["failure_category"], "specialist_unavailable")
        self.assertEqual(self.record(result, "c")["failure_category"], "dependency_failed")
        self.assertEqual(result["verification"]["completed"], 1)
        self.assertEqual(result["verification"]["failed"], 2)

    def test_a_missing_capability_is_reported_from_the_registry(self):
        plans = {"root": plan(entry("a", "crm", tools=("crm_contact",)), entry("b", "analytics", tools=()),
                              required=("crm_records", "invoice_payment_status", "not-a-capability"))}
        result, states, _ = self.run_root(plans)
        unmet = result["selection"]["unmet"]
        self.assertEqual([u["id"] for u in unmet], ["invoice_payment_status"])
        self.assertIn("no tool available to agents reads invoices", unmet[0]["reason"])
        for state in states:
            self.assertIn("Invoices and payments", state["system_prompt"])

    def test_a_missing_integration_is_reported_and_its_tool_never_granted(self):
        plans = {"root": plan(entry("a", tools=("gorilladash_lookup",), required_capabilities=["gorilladash_data"]),
                              entry("b"))}
        result, states, _ = self.run_root(plans, unavailable=("gorilladash_lookup", "gorilladash_action"))
        self.assertEqual(self.state_for(states, "a")["allowed_tools"], [])
        self.assertEqual(result["selection"]["unmet"][0]["code"], availability.NOT_CONNECTED)

    def test_selection_follows_the_users_permissions(self):
        plans = {"root": [entry("a", "crm", tools=("crm_contact",)), entry("b", "research", tools=("search_documents",))]}
        result, states, _ = self.run_root(plans, access=MANAGED_NO_CRM)
        self.assertEqual(self.record(result, "a")["failure_category"], "specialist_unavailable")
        self.assertEqual([task_of(s) for s in states], ["b"])

    def test_clarification_still_asks_and_runs_nothing(self):
        result, states, _ = self.run_root({"root": {"decompose": False, "clarification_question": "Which month?"}})
        self.assertTrue(result["needs_user_input"])
        self.assertEqual(states, [])

    def test_a_matching_specialist_is_chosen_when_the_planner_names_none(self):
        plans = {"root": [entry("a", tools=("crm_quote",), required_capabilities=["quoted_value_analysis"]),
                          entry("b", tools=("send_email",), required_capabilities=["crm_records"])]}
        result, _, _ = self.run_root(plans)
        self.assertEqual((self.record(result, "a")["specialist"], self.record(result, "a")["selection"]["how"]),
                         ("finance", "matched"))

    def test_matching_never_removes_a_tool_the_plan_asked_for(self):
        plans = {"root": [entry("a", tools=("crm_quote", "outlook_lookup"),
                                required_capabilities=["quoted_value_analysis"]), entry("b")]}
        result, states, _ = self.run_root(plans)
        self.assertIsNone(self.record(result, "a")["specialist"])
        self.assertEqual(set(self.state_for(states, "a")["allowed_tools"]), {"crm_quote", "outlook_lookup"})

    def test_a_specialist_gets_no_planning_call_of_its_own(self):
        plans = {"root": [entry("a", "crm", tools=("crm_contact",)), entry("b")]}
        _, _, planned = self.run_root(plans, limits={"max_depth": 3})
        self.assertNotIn("a", planned)
        self.assertIn("b", planned)

    def test_the_same_task_isnt_given_to_two_specialists(self):
        plans = {"root": [entry("left"), entry("right")],
                 "left": [entry("x", "crm", tools=("crm_contact",), task_description="same work"), entry("y")],
                 "right": [entry("z", "sales", tools=("crm_deal",), task_description="same work"), entry("w")]}
        result, states, _ = self.run_root(plans, limits={"max_depth": 3, "max_agents_per_request": 10})
        self.assertEqual([task_of(s) for s in states].count("same work"), 1)

    def test_decisions_are_traceable_without_the_planners_free_text(self):
        from app.agent.dynamic import execution_report, spend_ledger

        plans = {"root": [entry("a", "crm", tools=("crm_contact",), selection_reason="PRIVATE-REASON"), entry("b")]}
        events = []
        result, _, _ = self.run_root(plans, on_event=events.append)
        record = self.record(result, "a")["selection"]
        self.assertEqual((record["specialist"], record["confidence"], record["confidenceLabel"]), ("crm", 0.9, "high"))
        ledger = spend_ledger.SpendLedger("r", max_cost_usd=1, max_tokens=10, max_model_calls=3)
        document = execution_report.build(
            request_id="r", organization_id="o", user_id="u", conversation_id="c", ledger=ledger,
            result=result, status="completed",
        )
        self.assertNotIn("PRIVATE-REASON", str(document) + str(events))


class PlannerSchemaTests(unittest.TestCase):
    def test_the_selection_fields_exist_only_with_a_catalog(self):
        plain = _dynamic_plan_tool(["crm_deal"])["input_schema"]["properties"]
        self.assertNotIn("task_analysis", plain)
        self.assertNotIn("specialist", plain["sub_agents"]["items"]["properties"])
        tool = _dynamic_plan_tool(["crm_deal"], selection={"specialists": ["crm"], "capabilities": ["crm_records"]})
        properties = tool["input_schema"]["properties"]
        self.assertEqual(properties["sub_agents"]["items"]["properties"]["specialist"]["enum"], ["crm"])
        self.assertIn("task_analysis", properties)

    def test_with_no_specialist_available_none_can_be_named(self):
        tool = _dynamic_plan_tool([], selection={"specialists": [], "capabilities": ["crm_records"]})
        self.assertNotIn("specialist", tool["input_schema"]["properties"]["sub_agents"]["items"]["properties"])

    def test_junk_confidence_is_ignored(self):
        values = [1.5, -1, "0.9", True, float("nan"), None]
        specs = task_plan.parse([{"id": str(i), "task_description": str(i), "selection_confidence": v}
                                 for i, v in enumerate(values)], "p")
        self.assertEqual([s.selection_confidence for s in specs], [None] * len(values))


class ReflectionScopeTests(unittest.TestCase):
    def test_the_corrective_round_cant_regain_a_removed_tool(self):
        scope = orchestrator._review_scope({"allowed_tools": None}, {"tool_scope": ["search_documents"]})
        self.assertEqual(scope["allowed_tools"], ["search_documents"])
        self.assertTrue(scope["agent_instance_id"].startswith("dyn-review-"))

    def test_without_phase_4_the_scope_is_unchanged(self):
        scope = orchestrator._review_scope({"allowed_tools": None}, {})
        self.assertEqual(scope["allowed_tools"], ALL_TOOLS)


if __name__ == "__main__":
    unittest.main()
