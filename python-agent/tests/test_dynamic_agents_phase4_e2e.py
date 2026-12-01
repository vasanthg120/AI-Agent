"""Phase 4 end to end: from app.agent.orchestrator.run (what the chat route
calls) to the final reply and the events a browser gets.

Real: both gates' wiring, discovery, selection, the factory, the engine, the
LangGraph tool loop, evidence, aggregation, the event adapter and the reply
code. Faked: every model call, every tool's backend, connection checks, the
user's access, organization settings and the trace's database write.

    .venv/Scripts/python.exe -m unittest tests.test_dynamic_agents_phase4_e2e
"""

import json
import threading
import unittest
from unittest.mock import patch

from tests.phase4_harness import (  # noqa: I001 - adds the project to sys.path
    BASE, CLEAN, M, ORG, connections, message, plan, entry, tool_call,
)

from app.agent import cancellation, orchestrator
from app.agent.dynamic import availability
from app.agent.graph import final_text


def block(subject, value, tool, metric="total"):
    return "<findings>" + json.dumps(
        [{"subject": subject, "metric": metric, "value": value, "period": "October", "tool": tool, "kind": "fact"}]
    ) + "</findings>"


class Scenario:
    """`tasks` maps a task to {"calls": [(tool, args)], "reply": text} or to an
    exception to raise. `data` maps a tool to what its lookup returns."""

    def __init__(self, root_plan, tasks, data=None, *, unavailable=(), access=None, limits=None, on_task=None):
        self.root_plan, self.tasks, self.data = root_plan, tasks, data or {}
        self.unavailable, self.limits, self.on_task = unavailable, limits or {}, on_task
        self.access = access or availability.UserAccess("full")
        self.events, self.synthesis, self.systems, self.executed, self.ran_tools = [], [], {}, [], []
        self._lock = threading.Lock()

    def _llm(self, messages, **call):
        task = next(
            m["content"][0]["text"] for m in reversed(messages)
            if m.get("role") == "user" and isinstance(m.get("content"), list)
        )
        spec = self.tasks[task]
        answered = any(m.get("type") == "function_call_output" for m in messages)
        if not answered:
            with self._lock:
                self.executed.append(task)
                self.systems[task] = call["system_prompt"]
            if self.on_task:
                self.on_task(task)
        if isinstance(spec, Exception):
            raise spec
        if spec.get("calls") and not answered:
            return [tool_call(f"{task}{i}", name, json.dumps(args)) for i, (name, args) in enumerate(spec["calls"])], "anthropic"
        return [message(spec["reply"])], "anthropic"

    def _tool(self, name, tool_input, context, allowed_tools=None):
        if allowed_tools is not None and name not in allowed_tools:
            return f"Tool '{name}' is not permitted in this context."
        with self._lock:
            self.ran_tools.append((name, context["organization_id"], context["user_id"], context["agent_instance_id"]))
        return self.data.get(name, "[]")

    def _synthesize(self, messages, **kwargs):
        self.synthesis.append((messages[-1]["content"], kwargs["system_prompt"]))
        return [message("FINAL ANSWER")]

    def run(self):
        def planner(task, **call):
            if task == "request":
                return self.root_plan
            return {"decompose": False, "direct_tools": list(call["available_tools"])}

        patches = [
            connections(self.unavailable),
            patch("app.agent.dynamic.availability.load_user_access", return_value=self.access),
            patch(f"{M}.org_limits.settings_for", return_value={}),
            patch(f"{M}.org_limits.resolve", return_value=BASE._replace(**{"max_retries": 0, **self.limits})),
            patch("app.agent.orchestrator.org_limits.resolve", return_value=BASE._replace(**self.limits)),
            patch(f"{M}.usage_tracker.current_usage", return_value=(0, 0.0)),
            patch("app.agent.dynamic.runner.ENABLED", True),
            patch("app.agent.dynamic.runner.SPECIALISTS_ENABLED", True),
            patch("app.agent.dynamic.runner.org_limits.is_org_enabled", return_value=True),
            patch("app.agent.orchestrator.trivial_router.trivial_plan", return_value=None),
            patch("app.agent.orchestrator.anthropic_client.classify_request",
                  return_value={"mode": "delegate", "assignments": [], "reasoning": ""}),
            patch(f"{M}.anthropic_client.plan_dynamic_delegation", side_effect=planner),
            patch(f"{M}.anthropic_client.verify_delegation_results", return_value=CLEAN),
            patch("app.agent.orchestrator.anthropic_client.call", side_effect=self._synthesize),
            patch("app.agent.orchestrator.anthropic_client.critique_response", return_value={"complete": True}),
            patch("app.agent.orchestrator.anthropic_client.suggest_follow_ups", return_value=[]),
            patch("app.agent.graph.call_llm", side_effect=self._llm),
            patch("app.agent.graph.cached_execute_tool", side_effect=self._tool),
            patch("app.agent.dynamic.execution_report.save"),
            patch(f"{M}.time.sleep"),
        ]
        for item in patches:
            item.start()
        try:
            self.result = orchestrator.run({
                "messages": [{"role": "user", "content": "request"}], "pending_calls": [], "tools_used": [],
                "rounds": 0, "provider": "", "user_id": "u1", "organization_id": ORG,
                "conversation_id": "conv-e2e", "request_id": "r-e2e", "on_event": self.events.append,
                "system_prompt": None, "allowed_tools": None,
            })
        finally:
            for item in reversed(patches):
                item.stop()
        self.reply = final_text(self.result)
        return self

    def of_type(self, kind):
        return [e for e in self.events if e["type"] == kind]


def lookup(tool, text, args=None):
    return {"calls": [(tool, args or {})], "reply": text}


class EndToEndTests(unittest.TestCase):
    def assert_no_internal_text(self, scenario):
        everything = scenario.reply + json.dumps(scenario.events)
        for hidden in ("<findings>", "<coordinator_report>", "[agent '"):
            self.assertNotIn(hidden, everything)

    def test_1_crm_customer_research(self):
        s = Scenario(
            plan(entry("find", "crm", tools=("crm_contact",)), entry("background", "research", tools=("search_business_context",)),
                 required=("crm_records", "business_knowledge_search")),
            {"find": lookup("crm_contact", "Acme has 2 contacts.", {"action": "list"}),
             "background": lookup("search_business_context", "Acme is a signage client.", {"query": "Acme"})},
            {"crm_contact": "2 contacts for Acme", "search_business_context": "Acme: signage client"},
        ).run()
        self.assertEqual(s.reply, "FINAL ANSWER")
        self.assertEqual({t[0] for t in s.ran_tools}, {"crm_contact", "search_business_context"})
        self.assertEqual({(t[1], t[2]) for t in s.ran_tools}, {(ORG, "u1")})
        self.assertTrue(all(t[3].startswith("dyn-") for t in s.ran_tools))
        self.assertEqual({e["specialist"] for e in s.of_type("agent_created")}, {"CRM Specialist", "Research Specialist"})
        self.assertEqual(s.of_type("agent_verification")[0]["completed"], 2)
        self.assertEqual(len(s.of_type("agent_catalog")), 1)
        self.assert_no_internal_text(s)

    def test_2_sales_and_finance_report(self):
        s = Scenario(
            plan(entry("pipeline", "sales", tools=("crm_deal",)), entry("values", "finance", tools=("crm_quote",))),
            {"pipeline": lookup("crm_deal", "Pipeline 9000. " + block("pipeline", "9000", "crm_deal")),
             "values": lookup("crm_quote", "Quoted 4100. " + block("quotes", "4100", "crm_quote"))},
            {"crm_deal": '{"value": 9000}', "crm_quote": '{"quoteAmount": 4100}'},
        ).run()
        sent, system = s.synthesis[0]
        self.assertIn("pipeline total (October): 9000 [confirmed_in_source; source: crm_deal]", sent)
        self.assertIn("quotes total (October): 4100 [confirmed_in_source", sent)
        self.assertIn("verification report", system.lower())
        self.assertEqual(len(s.synthesis), 1)  # one final answer
        self.assert_no_internal_text(s)

    def test_3_customer_payment_analysis_says_what_cannot_be_checked(self):
        s = Scenario(
            plan(entry("customers", "crm", tools=("crm_contact",)), entry("quotes", "finance", tools=("crm_quote",)),
                 required=("crm_records", "invoice_payment_status")),
            {"customers": lookup("crm_contact", "Customers listed.", {"action": "list"}),
             "quotes": lookup("crm_quote", "Quotes listed.")},
            {"crm_contact": "contacts", "crm_quote": "quotes"},
        ).run()
        self.assertIn("**Not available:** Invoices and payments (no tool available to agents reads invoices or payments)",
                      s.reply)
        self.assertIn("Invoices and payments", s.synthesis[0][0])
        for system in s.systems.values():
            self.assertIn("never claim, estimate or imply it", system)
        self.assertEqual(s.of_type("agent_verification")[0]["unavailable"], 1)

    def test_4_multi_specialist_business_report(self):
        s = Scenario(
            plan(entry("revenue", "finance", tools=("crm_quote",)), entry("sales", "sales", tools=("crm_deal",)),
                 entry("calculate", "analytics", tools=(), depends_on=["revenue", "sales"]),
                 entry("write", "document", tools=(), depends_on=["calculate"])),
            {"revenue": lookup("crm_quote", "Quoted 4100."), "sales": lookup("crm_deal", "Won 3 deals."),
             "calculate": {"reply": "Average 1366."}, "write": {"reply": "# Report"}},
            {"crm_quote": "4100", "crm_deal": "3 won"},
        ).run()
        self.assertEqual(s.executed[2:], ["calculate", "write"])
        self.assertEqual(len([e for e in s.of_type("agent_created")]), 4)
        self.assertEqual(s.of_type("agent_verification")[0], {
            "type": "agent_verification", "completed": 4, "partial": 0, "failed": 0, "conflicts": 0,
            "unresolved_conflicts": 0, "approvals_pending": 0, "unavailable": 0,
        })
        self.assertEqual(s.reply, "FINAL ANSWER")

    def test_5_unavailable_integration(self):
        s = Scenario(
            plan(entry("dash", tools=("gorilladash_lookup",), required_capabilities=["gorilladash_data"]),
                 entry("crm", "crm", tools=("crm_contact",)), required=("gorilladash_data",)),
            {"dash": {"reply": "I could not check Gorilla Dash."},
             "crm": lookup("crm_contact", "Contacts found.", {"action": "list"})},
            {"crm_contact": "contacts"},
            unavailable=("gorilladash_lookup", "gorilladash_action"),
        ).run()
        self.assertNotIn("gorilladash_lookup", [t[0] for t in s.ran_tools])
        self.assertIn("**Not available:** Gorilla Dash data", s.reply)

    def test_6_task_requiring_approval(self):
        s = Scenario(
            plan(entry("task", "crm", tools=("crm_create_task",)), entry("who", "crm", tools=("crm_contact",))),
            {"task": lookup("crm_create_task", "The follow-up task has been created.", {"source": "zoho", "subject": "Call"}),
             "who": lookup("crm_contact", "Found.", {"action": "list"})},
            {"crm_create_task": "PREVIEW — not created yet. Show this to the user and ask them to confirm:\n{}",
             "crm_contact": "contacts"},
        ).run()
        self.assertIn("Needs your approval, nothing was changed", s.reply)
        self.assertIn("**Only partly completed:** task", s.reply)
        self.assertIn("NOTHING was created", s.synthesis[0][0])
        self.assertEqual(s.of_type("agent_verification")[0]["approvals_pending"], 1)

    def test_7_one_failed_specialist(self):
        s = Scenario(
            plan(entry("good", "crm", tools=("crm_contact",)), entry("bad", "finance", tools=("crm_quote",))),
            {"good": lookup("crm_contact", "Found.", {"action": "list"}), "bad": ValueError("sk-internal-detail")},
            {"crm_contact": "contacts"},
        ).run()
        self.assertIn("**Not completed:** bad", s.reply)
        self.assertNotIn("sk-internal-detail", s.reply + json.dumps(s.events))
        self.assertEqual(s.of_type("agent_verification")[0]["failed"], 1)
        statuses = {e["agent"]: e["status"] for e in s.of_type("agent_report")[0]["agents"]}
        self.assertEqual(statuses, {"good": "done", "bad": "failed"})

    def test_8_conflicting_specialist_results(self):
        s = Scenario(
            plan(entry("a", "finance", tools=("crm_quote",)), entry("b", "sales", tools=("crm_deal",))),
            {"a": lookup("crm_quote", "Total 4100. " + block("Acme", "4100", "crm_quote")),
             "b": lookup("crm_deal", "Total 5200. " + block("Acme", "5200", "crm_deal"))},
            {"crm_quote": "amount 4100", "crm_deal": "value 5200"},
        ).run()
        self.assertIn("**Sources disagree** on Acme total (October): 4100 (crm_quote) vs 5200 (crm_deal)", s.reply)
        self.assertEqual(s.of_type("agent_verification")[0]["unresolved_conflicts"], 1)

    def test_9_execution_budget_exceeded(self):
        s = Scenario(
            plan(entry("a", "crm", tools=("crm_contact",)), entry("b", "finance", tools=("crm_quote",))),
            {"a": {"reply": "done a"}, "b": {"reply": "done b"}},
            limits={"max_model_calls": 1},  # planning uses it
        ).run()
        self.assertEqual(s.executed, [])
        self.assertEqual(s.synthesis, [])  # no further model call
        self.assertIn("reached its spending or call limit", s.reply)
        self.assertIn("**Not completed:**", s.reply)
        reasons = {e.get("reason") for e in s.of_type("agent_report")[0]["agents"]}
        self.assertEqual(reasons, {"budget_exceeded"})

    def test_10_cancelled_during_delegation(self):
        s = Scenario(
            plan(entry("first", "crm", tools=("crm_contact",)), entry("second", depends_on=["first"])),
            {"first": {"reply": "partial text"}, "second": {"reply": "never"}},
            on_task=lambda task: cancellation.request_cancel("conv-e2e", "u1", ORG),
        ).run()
        self.assertEqual(s.executed, ["first"])
        self.assertEqual(s.synthesis, [])
        self.assertIn("Stopped before the answer was finished", s.reply)
        reasons = {e.get("reason") for e in s.of_type("agent_report")[0]["agents"]}
        self.assertEqual(reasons, {"cancelled"})

    def test_a_simple_request_creates_no_agent(self):
        s = Scenario(
            plan(entry("x", "crm", tools=("crm_contact",), task_description="x"), complexity="simple"),
            {"request": lookup("crm_contact", "You have 2 contacts.", {"action": "list"})},
            {"crm_contact": "2"},
        ).run()
        self.assertEqual(s.of_type("agent_created"), [])
        self.assertEqual(s.reply, "You have 2 contacts.")

    def test_another_users_cancel_does_not_stop_this_request(self):
        s = Scenario(
            plan(entry("a", "crm", tools=("crm_contact",)), entry("b")),
            {"a": {"reply": "ok"}, "b": {"reply": "ok"}},
            on_task=lambda task: cancellation.request_cancel("conv-e2e", "u1", "b" * 24),
        ).run()
        self.assertEqual(s.reply, "FINAL ANSWER")


if __name__ == "__main__":
    unittest.main()
