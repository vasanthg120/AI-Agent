"""Phase 4.4: specialists working together on the existing parent-child engine.
See tests/phase4_harness.py for what is faked.

    .venv/Scripts/python.exe -m unittest tests.test_dynamic_agents_phase4_collaboration
"""

import json
import threading
import unittest
from unittest.mock import patch

from tests.phase4_harness import (  # noqa: I001 - adds the project to sys.path
    ORG, EngineTest, briefing_of, entry, message, reply, task_of, tool_call,
)

from app.agent.dynamic import collaboration, tool_policy
from app.tools import registry as tool_registry

OTHER_ORG = "b" * 24


def asks(task, specialist=None, tools=(), text="partly done"):
    request = {"type": "specialist", "task": task, "tools": list(tools)}
    if specialist:
        request["specialist"] = specialist
    block = json.dumps({"status": "partial", "blockers": ["need help"], "requests": [request]})
    return f"{text}\n<coordinator_report>{block}</coordinator_report>"


class HandoffTests(EngineTest):
    def test_a_handoff_passes_the_earlier_specialists_result_and_nothing_else(self):
        plans = {"root": [
            entry("gather", "crm", tools=("crm_contact",)),
            entry("other", "research", tools=("search_documents",)),
            entry("write", "document", tools=(), depends_on=["gather"]),
        ]}
        _, states, _ = self.run_root(plans)
        brief = briefing_of(self.state_for(states, "write"))
        self.assertIn("result of gather", brief)
        self.assertNotIn("result of other", brief)
        self.assertEqual(self.state_for(states, "write")["allowed_tools"], [])

    def test_independent_specialists_run_at_the_same_time(self):
        barrier = threading.Barrier(2, timeout=5)

        def invoke(state):
            barrier.wait()  # raises unless both are running together
            return reply("ok")

        plans = {"root": [entry("a", "crm", tools=("crm_contact",)), entry("b", "finance", tools=("crm_quote",))]}
        result, _, _ = self.run_root(plans, invoke)
        self.assertEqual([a.status for a in result["agents"]], ["done", "done"])

    def test_a_dependent_task_starts_only_after_its_prerequisite(self):
        order = []
        invoke = lambda s: order.append(task_of(s)) or reply("ok")
        plans = {"root": [entry("second", depends_on=["first"]), entry("first", "crm", tools=("crm_contact",))]}
        self.run_root(plans, invoke)
        self.assertEqual(order, ["first", "second"])


class HelpRequestTests(EngineTest):
    def _helped(self, request_reply, **kwargs):
        invoke = lambda s: reply(
            request_reply if task_of(s) == "a" and "additional turn" not in briefing_of(s) else "final"
        )
        plans = {"root": [entry("a", "sales", tools=("crm_deal", "crm_quote")), entry("b")]}
        return self.run_root(plans, invoke, **kwargs)

    def test_a_specialist_can_hand_part_of_its_work_to_another(self):
        result, states, _ = self._helped(asks("check quotes", "finance", ["crm_quote"]))
        helper = self.state_for(states, "check quotes")
        self.assertEqual(helper["allowed_tools"], ["crm_quote"])
        self.assertIn("Finance Specialist", helper["system_prompt"])
        record = next(r for r in result["plan"] if r["description"] == "check quotes")
        self.assertEqual(record["specialist"], "finance")
        self.assertEqual(record["parent_task_id"], self.record(result, "a")["task_id"])

    def test_the_helper_never_gets_a_tool_the_requester_doesnt_hold(self):
        _, states, _ = self._helped(asks("read mail", "communication", ["outlook_lookup", "send_email"]))
        self.assertEqual(self.state_for(states, "read mail")["allowed_tools"], [])

    def test_help_from_an_unavailable_specialist_is_declined_and_stays_partial(self):
        events = []
        result, states, _ = self._helped(
            asks("who", "hr"), org_settings={"disabledSpecialists": ["hr"]}, on_event=events.append
        )
        self.assertNotIn("who", [task_of(s) for s in states])
        self.assertEqual(self.agent(result, "a").status, "partial")
        self.assertIn("declined", [e.get("status") for e in events if e["type"] == "collaboration"])

    def test_the_depth_limit_still_declines_help(self):
        result, states, _ = self._helped(asks("check quotes", "finance"), limits={"max_depth": 1})
        self.assertNotIn("check quotes", [task_of(s) for s in states])
        self.assertIn("depth limit", " ".join(self.agent(result, "a").unresolved))

    def test_asking_again_cannot_loop(self):
        counter = {"n": 0}

        def invoke(state):
            counter["n"] += 1
            return reply(asks(f"help {counter['n']}", "finance"))

        plans = {"root": [entry("a", "sales"), entry("b", "crm", tools=("crm_contact",))]}
        _, states, _ = self.run_root(plans, invoke, limits={"max_depth": 6, "max_agents_per_request": 5})
        self.assertLessEqual(len(states), 10)  # five agents, one extra turn each at most

    def test_the_request_wide_agent_budget_covers_helpers(self):
        result, states, _ = self._helped(asks("check quotes", "finance"), limits={"max_agents_per_request": 2})
        self.assertNotIn("check quotes", [task_of(s) for s in states])

    def test_a_blocker_without_a_request_reaches_the_coordinator(self):
        blocked = 'x\n<coordinator_report>{"status":"blocked","blockers":["no date range"]}</coordinator_report>'
        invoke = lambda s: reply(blocked if task_of(s) == "a" else "ok")
        result, _, _ = self.run_root({"root": [entry("a", "crm", tools=("crm_contact",)), entry("b")]}, invoke)
        task = next(t for t in result["verification"]["tasks"] if t["name"] == "a")
        self.assertEqual(task["status"], "partial")
        self.assertIn("no date range", task["issues"])

    def test_a_specialist_name_in_a_report_is_optional_and_bounded(self):
        _, report = collaboration.extract(asks("t", "x" * 500))
        self.assertEqual(len(report.requests[0]["specialist"]), 40)
        _, report = collaboration.extract(asks("t"))
        self.assertNotIn("specialist", report.requests[0])


class FailureAndLimitTests(EngineTest):
    PLANS = {"root": [entry("a", "crm", tools=("crm_contact",)), entry("b", "finance", tools=("crm_quote",))]}

    def test_a_transient_failure_is_retried_within_the_limit(self):
        attempts = {"a": 0}

        def invoke(state):
            if task_of(state) == "a":
                attempts["a"] += 1
                if attempts["a"] == 1:
                    raise ConnectionError("temporary")
            return reply("ok")

        result, _, _ = self.run_root(self.PLANS, invoke, limits={"max_retries": 1})
        self.assertEqual((attempts["a"], self.agent(result, "a").status), (2, "done"))

    def test_one_failed_specialist_never_makes_the_request_a_success(self):
        def invoke(state):
            if task_of(state) == "a":
                raise ValueError("bad")
            return reply("ok")

        result, _, _ = self.run_root(self.PLANS, invoke, limits={"max_retries": 0})
        self.assertEqual((result["verification"]["completed"], result["verification"]["failed"]), (1, 1))

    def test_cancellation_stops_later_specialists_and_marks_them(self):
        cancel = threading.Event()

        def invoke(state):
            cancel.set()
            return reply("ok")

        plans = {"root": [entry("a", "crm", tools=("crm_contact",)), entry("b", depends_on=["a"])]}
        result, states, _ = self.run_root(plans, invoke, cancel_event=cancel)
        self.assertEqual([task_of(s) for s in states], ["a"])
        self.assertEqual({r["failure_category"] for r in result["plan"][1:]}, {"cancelled"})

    def test_the_shared_model_call_budget_covers_all_specialists(self):
        llm = lambda messages, call: [message("ok")]
        result, _, _ = self.run_root(self.PLANS, llm=llm, limits={"max_model_calls": 2})
        statuses = sorted(a.status for a in result["agents"])
        self.assertEqual(statuses, ["done", "failed"])  # one call went to planning
        self.assertEqual(
            [a.error_category for a in result["agents"] if a.status == "failed"], ["budget_exhausted"]
        )

    def test_a_specialist_tool_limit_only_tightens(self):
        plans = {"root": [entry("a", "crm", tools=("crm_contact",), max_tool_calls=1), entry("b")]}
        calls = []

        def llm(messages, call):
            if any(m.get("type") == "function_call_output" for m in messages):
                return [message("done")]
            return [tool_call(1, "crm_contact", '{"action":"list"}'),
                    tool_call(2, "crm_contact", '{"action":"list","limit":2}')]

        result, _, _ = self.run_root(plans, llm=llm, tool_result=lambda *a, **k: calls.append(a) or "rows")
        self.assertEqual(self.agent(result, "a").status, "partial")


class IsolationAndWriteSafetyTests(EngineTest):
    def test_every_specialist_runs_as_the_requesting_user_and_organization(self):
        plans = {"root": [entry("a", "crm", tools=("crm_contact",)), entry("b", "finance", tools=("crm_quote",))]}
        _, states, _ = self.run_root(plans, organization_id=OTHER_ORG)
        self.assertEqual({(s["organization_id"], s["user_id"]) for s in states}, {(OTHER_ORG, "u1")})
        self.assertEqual(len({s["agent_instance_id"] for s in states}), 2)

    def test_a_plan_cannot_change_the_organization(self):
        plans = {"root": [entry("a", "crm", tools=("crm_contact",), organization_id=OTHER_ORG), entry("b")]}
        _, states, _ = self.run_root(plans)
        self.assertEqual({s["organization_id"] for s in states}, {ORG})

    def test_no_specialist_can_run_a_write_even_if_its_model_asks_to(self):
        reached = []
        for name, args in (("send_email", {"to": "x@y.z", "subject": "s", "body": "b"}),
                           ("crm_contact", {"action": "upsert", "email": "x@y.z"}),
                           ("remember", {"text": "t"}),
                           ("integration_execute", {"provider": "p", "resource_key": "r", "endpoint_key": "e"})):
            with patch.dict(tool_registry._HANDLERS, {name: lambda i, c, n=name: reached.append(n)}), \
                    patch("app.tools.registry.rate_limit_allow", return_value=True), \
                    patch("app.tools.registry._traced"):
                text = tool_registry.execute_tool(
                    name, args, {"user_id": "u1", "agent_instance_id": "dyn-1"}, allowed_tools=[name]
                )
            self.assertIn("not permitted", text, name)
        self.assertEqual(reached, [])

    def test_a_confirmed_write_from_a_specialist_is_downgraded_to_a_preview(self):
        safe, refused = tool_policy.check("crm_create_task", {"source": "zoho", "subject": "s", "confirmed": True})
        self.assertIsNone(refused)
        self.assertFalse(safe["confirmed"])


if __name__ == "__main__":
    unittest.main()
