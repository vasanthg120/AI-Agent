"""Phase 2.8: task plans, dependencies, collaboration, context scoping,
verification, error handling and usage accounting.

No real LLM, Mongo or network calls: the planner, the reviewer, the leaf graph
(or the Anthropic client under it) and usage lookups are always mocked.

    .venv/Scripts/python.exe -m unittest tests.test_dynamic_agents_phase28
"""

import json
import sys
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent import anthropic_client, orchestrator  # noqa: E402
from app.agent.dynamic import (  # noqa: E402
    agent_context,
    collaboration,
    master_agent,
    stream_events,
    task_plan,
    verification,
)
from app.agent.dynamic.dynamic_agent import DynamicAgent  # noqa: E402
from app.agent.dynamic.usage_limiter import BudgetExhaustedError, RunningTotal, UsageLimiter  # noqa: E402

M = "app.agent.dynamic.master_agent"
CLEAN = {"objective_met": True, "contradictions": [], "missing_evidence": [], "assumptions": [], "retry": []}


def _reply(text="ok", tools=()):
    return {
        "messages": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]}],
        "tools_used": list(tools),
    }


def _report(status="partial", blockers=(), requests=()):
    body = json.dumps({"status": status, "blockers": list(blockers), "requests": list(requests)})
    return f"\n<coordinator_report>{body}</coordinator_report>"


def _task(state) -> str:
    return state["messages"][-1]["content"][0]["text"]


def _extra(state) -> str:
    return "\n".join(c["text"] for c in state["messages"][-1]["content"][1:])


def _entry(name, **extra):
    return {"id": name, "name": name, "task_description": name, "tools": [], **extra}


def _planner(plans: dict):
    """`plans` maps a task to its sub-agent entries; any other task is direct."""

    def plan(task, **kwargs):
        if task in plans:
            return {"decompose": True, "sub_agents": plans[task]}
        return {"decompose": False}

    return plan


class _Base(unittest.TestCase):
    limits: dict = {}

    def setUp(self):
        patcher = patch(f"{M}.usage_tracker.current_usage", return_value=(0, 0.0))
        self.usage = patcher.start()
        self.addCleanup(patcher.stop)
        if self.limits:
            resolved = master_agent.org_limits.resolve(None)._replace(**self.limits)
            patched = patch(f"{M}.org_limits.resolve", return_value=resolved)
            patched.start()
            self.addCleanup(patched.stop)

    def run_root(self, plans, invoke=None, verdicts=None, **kwargs):
        """Returns (result, states seen by the leaf graph, events, reviewer mock)."""
        states, events, lock = [], [], threading.Lock()

        def record(state):
            with lock:
                states.append(state)
            return (invoke or (lambda s: _reply(f"result of {_task(s)}")))(state)

        kwargs.setdefault("organization_id", None)
        kwargs.setdefault("on_event", events.append)
        planner = plans if callable(plans) else _planner(plans)
        with patch(f"{M}.anthropic_client.plan_dynamic_delegation", side_effect=planner), patch(
            f"{M}.get_graph"
        ) as graph, patch(f"{M}.anthropic_client.verify_delegation_results", side_effect=verdicts) as reviewer, patch(
            f"{M}.time.sleep"
        ):
            graph.return_value.invoke.side_effect = record
            result = master_agent.run_task("root", user_id="u1", conversation_id="c1", request_id="r1", **kwargs)
        return result, states, events, reviewer

    @staticmethod
    def agent(result, name):
        return next(a for a in result["agents"] if a.name == name)

    @staticmethod
    def states_for(states, task):
        return [s for s in states if _task(s).startswith(task)]


class SimpleAndComplexRequestTests(_Base):
    def test_a_simple_request_creates_no_agents_and_pays_for_no_review(self):
        result, states, events, reviewer = self.run_root({}, verdicts=[CLEAN], verify=True)
        self.assertEqual(len(states), 1)
        self.assertEqual(len(result["plan"]), 1)
        self.assertIsNone(result["verification"])
        reviewer.assert_not_called()
        self.assertFalse([e for e in events if e["type"] == "agent_created"])

    def test_every_planned_task_has_a_complete_record(self):
        plans = {
            "root": [
                _entry("sales", tools=["crm_deal", "send_email"], priority=1, required_capabilities=["sales analysis"],
                       expected_output="a table", completion_criteria="all regions covered", model_tier="fast",
                       max_tool_calls=2),
                _entry("plan", depends_on=["sales"]),
            ]
        }
        result, states, _, _ = self.run_root(plans, verdicts=[CLEAN], verify=True)
        root, sales, follow = result["plan"]
        self.assertEqual(sales["parent_task_id"], root["task_id"])
        self.assertEqual(sales["required_capabilities"], ["sales analysis"])
        self.assertEqual(sales["required_tools"], ["crm_deal"])
        self.assertEqual(sales["unavailable_tools"], ["send_email"])  # blocked by the tool policy
        self.assertEqual((sales["priority"], sales["expected_output"], sales["completion_criteria"]),
                         (1, "a table", "all regions covered"))
        self.assertEqual(follow["dependencies"], [sales["task_id"]])
        self.assertEqual({r["status"] for r in result["plan"]}, {"done"})
        sales_state = self.states_for(states, "sales")[0]
        self.assertEqual(sales_state["model_tier"], "fast")
        self.assertIn("all regions covered", _extra(sales_state))
        self.assertIn("send_email", _extra(sales_state))

    def test_the_selected_roles_model_tier_wins_over_the_planners(self):
        _, states, _, _ = self.run_root({"root": [_entry("a", model_tier="fast")]}, model_tier="standard")
        self.assertEqual(states[0]["model_tier"], "standard")


class PlanValidationTests(unittest.TestCase):
    def _validated(self, *entries):
        specs = task_plan.parse(list(entries), "parent")
        task_plan.validate_dependencies(specs)
        return {s.key: s.invalid for s in specs}

    def test_unknown_self_and_circular_dependencies_are_rejected(self):
        invalid = self._validated(
            _entry("a", depends_on=["ghost"]), _entry("b", depends_on=["b"]),
            _entry("c", depends_on=["d"]), _entry("d", depends_on=["c"]), _entry("e"),
        )
        self.assertIn("unknown", invalid["a"])
        self.assertIn("itself", invalid["b"])
        self.assertIn("circular", invalid["c"])
        self.assertIn("circular", invalid["d"])
        self.assertIsNone(invalid["e"])

    def test_malformed_values_fall_back_to_safe_defaults(self):
        spec = task_plan.parse(
            [_entry("a", priority=99, model_tier="huge", max_tool_calls=-1, context={"conversation": "all", "memory": "yes"})],
            "parent",
        )[0]
        self.assertEqual((spec.priority, spec.model_tier, spec.max_tool_calls, spec.history, spec.needs_memory),
                         (3, None, None, None, None))
        self.assertIn("depends_on", task_plan.parse([_entry("a", depends_on="b")], "p")[0].invalid)

    def test_order_puts_prerequisites_first_then_priority(self):
        specs = task_plan.parse(
            [_entry("last", depends_on=["first"], priority=1), _entry("other", priority=5), _entry("first", priority=2)], "p"
        )
        self.assertEqual([s.key for s in task_plan.execution_order(specs)], ["first", "last", "other"])


class DependencyAndParallelTests(_Base):
    def test_independent_tasks_run_in_parallel_and_a_dependent_waits_for_both(self):
        together = threading.Barrier(2, timeout=10)
        finished = []

        def invoke(state):
            task = _task(state)
            if task in ("sales", "payments"):
                together.wait()  # raises unless both are running at once
            else:
                self.assertEqual(sorted(finished), ["payments", "sales"])
            finished.append(task)
            return _reply(f"result of {task}")

        plans = {"root": [_entry("sales"), _entry("payments"), _entry("followup", depends_on=["sales", "payments"])]}
        result, states, events, _ = self.run_root(plans, invoke)
        self.assertEqual([a.status for a in result["agents"]], ["done"] * 3)
        brief = _extra(self.states_for(states, "followup")[0])
        self.assertIn("result of sales", brief)
        self.assertIn("result of payments", brief)
        self.assertNotIn("result of sales", _extra(self.states_for(states, "payments")[0]))
        waiting = [e["agent"] for e in events if e.get("status") == "waiting"]
        self.assertEqual(waiting, ["followup"])

    def test_a_failed_prerequisite_blocks_its_dependents_and_stays_in_the_result(self):
        def invoke(state):
            if _task(state) == "sales":
                raise PermissionError("no")
            return _reply()

        plans = {"root": [_entry("sales"), _entry("plan", depends_on=["sales"]), _entry("mail", depends_on=["plan"]),
                          _entry("other")]}
        result, states, _, _ = self.run_root(plans, invoke)
        self.assertEqual({_task(s) for s in states}, {"sales", "other"})
        self.assertEqual([(a.name, a.status) for a in result["agents"]],
                         [("sales", "failed"), ("plan", "failed"), ("mail", "failed"), ("other", "done")])
        self.assertEqual(self.agent(result, "plan").error_category, "dependency_failed")
        self.assertEqual((result["verification"]["failed"], result["verification"]["completed"]), (3, 1))
        self.assertIn("sales, plan, mail", verification.disclosure(result["verification"]))

    def test_a_partial_prerequisite_is_passed_on_and_marked_partial(self):
        def invoke(state):
            if _task(state) == "sales":
                return _reply("half the data" + _report(blockers=["region B unavailable"]))
            return _reply()

        result, states, _, _ = self.run_root({"root": [_entry("sales"), _entry("plan", depends_on=["sales"])]}, invoke)
        brief = _extra(self.states_for(states, "plan")[0])
        self.assertIn("sales (status: partial)", brief)
        self.assertEqual(self.agent(result, "sales").result, "half the data")  # the report never reaches the answer
        self.assertEqual(self.agent(result, "sales").blockers, ["region B unavailable"])

    def test_a_task_waiting_for_a_duplicate_waits_for_the_one_that_runs(self):
        plans = {"root": [_entry("a"), {**_entry("a"), "id": "copy"}, _entry("b", depends_on=["copy"])]}
        result, states, _, _ = self.run_root(plans)
        self.assertEqual([_task(s) for s in states], ["a", "b"])
        self.assertEqual(self.agent(result, "b").status, "done")
        self.assertEqual(result["verification"]["failed"], 0)  # a covered duplicate is not a failure

    def test_two_branches_never_run_the_same_task(self):
        plans = {
            "root": [_entry("x"), _entry("y", depends_on=["x"])],
            "x": [_entry("shared check")],
            "y": [_entry("shared check")],
        }
        result, states, _, _ = self.run_root(plans)
        self.assertEqual(len(self.states_for(states, "shared check")), 1)
        self.assertEqual(
            [a.error_category for a in result["agents"] if a.status == "failed"], ["duplicate"]
        )
        self.assertIsNone(verification.disclosure(result["verification"]))

    def test_cancellation_stops_tasks_that_have_not_started(self):
        cancel = threading.Event()

        def invoke(state):
            cancel.set()
            return _reply("partial text")

        result, states, _, reviewer = self.run_root(
            {"root": [_entry("a"), _entry("b", depends_on=["a"])]}, invoke, verdicts=[CLEAN],
            cancel_event=cancel, verify=True,
        )
        self.assertEqual(len(states), 1)
        self.assertEqual(self.agent(result, "b").error, "cancelled")
        reviewer.assert_not_called()


class AgentBudgetTests(_Base):
    limits = {"max_agents_per_request": 2}

    def test_tasks_beyond_the_budget_are_reported_and_prerequisites_get_slots_first(self):
        plans = {"root": [_entry("report", depends_on=["data"]), _entry("data"), _entry("extra", priority=5)]}
        result, states, _, _ = self.run_root(plans)
        self.assertEqual([_task(s) for s in states], ["data", "report"])
        self.assertEqual(result["verification"]["unscheduled"], ["extra"])
        self.assertEqual(result["plan"][0]["status"], "partial")  # the parent is not "done"
        self.assertIn("extra", verification.disclosure(result["verification"]))


class RecursionAndParentTests(_Base):
    def test_a_parent_receives_its_childrens_results_and_dependents_see_them(self):
        plans = {
            "root": [_entry("sales"), _entry("plan", depends_on=["sales"])],
            "sales": [_entry("revenue"), _entry("lost deals")],
        }
        result, states, events, _ = self.run_root(plans)
        brief = _extra(self.states_for(states, "plan")[0])
        self.assertIn("result of revenue", brief)
        self.assertIn("result of lost deals", brief)
        by_name = {r["assigned_agent"]: r for r in result["plan"]}
        self.assertEqual(by_name["revenue"]["parent_task_id"], by_name["sales"]["task_id"])
        self.assertEqual(by_name["sales"]["status"], "done")
        sales_updates = [e["status"] for e in events if e.get("type") == "agent_progress" and e["agent"] == "sales"]
        self.assertEqual(sales_updates, ["running", "done"])

    def test_a_parent_whose_children_all_failed_is_not_reported_as_successful(self):
        def invoke(state):
            if _task(state) in ("r1", "r2"):
                raise PermissionError("no")
            return _reply()

        plans = {"root": [_entry("sales"), _entry("plan", depends_on=["sales"])], "sales": [_entry("r1"), _entry("r2")]}
        result, states, _, _ = self.run_root(plans, invoke)
        by_name = {r["assigned_agent"]: r for r in result["plan"]}
        self.assertEqual((by_name["sales"]["status"], by_name["plan"]["status"]), ("failed", "failed"))
        self.assertFalse(self.states_for(states, "plan"))

    def test_an_agent_that_must_return_a_schema_is_never_decomposed(self):
        schema = {"type": "object"}
        plans = {"root": [_entry("a", output_schema=schema)], "a": [_entry("child")]}
        result, states, _, _ = self.run_root(plans, lambda s: _reply("{}"))
        self.assertEqual(len(states), 1)
        self.assertEqual(self.agent(result, "a").status, "done")


class CollaborationTests(_Base):
    SPECIALIST = {"type": "specialist", "task": "dig into region B", "tools": ["crm_deal", "outlook_lookup"]}

    def _invoke_asking(self, request, final="consolidated answer"):
        def invoke(state):
            task = _task(state)
            if task == "sales":
                if "additional turn" in _extra(state):
                    return _reply(final)
                return _reply("first look" + _report(requests=[request]))
            return _reply("region B detail", tools=["crm_deal"])

        return invoke

    def test_a_specialist_is_created_under_the_requester_which_then_consolidates(self):
        result, states, events, _ = self.run_root(
            {"root": [_entry("sales", tools=["crm_deal"])]}, self._invoke_asking(self.SPECIALIST)
        )
        sales = self.agent(result, "sales")
        specialist = sales.children[0]
        self.assertEqual((specialist.parent_id, specialist.depth), (sales.id, 2))
        self.assertEqual(specialist.allowed_tools, ["crm_deal"])  # never more than the requester holds
        self.assertEqual((sales.status, sales.result), ("done", "consolidated answer"))
        turns = self.states_for(states, "sales")
        self.assertEqual(len(turns), 2)
        self.assertIn("region B detail", _extra(turns[1]))
        # Both the requester's own work and the specialist's reach synthesis.
        self.assertEqual({a.name for a in result["agents"]}, {"sales", specialist.name})
        self.assertIn(
            ("specialist", "granted"), [(e["kind"], e["status"]) for e in events if e["type"] == "collaboration"]
        )
        statuses = [e["status"] for e in events if e.get("type") == "agent_progress" and e["agent"] == "sales"]
        self.assertEqual(statuses, ["running", "waiting", "running", "done"])

    def test_an_agent_gets_one_extra_turn_and_cannot_loop(self):
        again = "still stuck" + _report(requests=[self.SPECIALIST])
        result, states, _, _ = self.run_root({"root": [_entry("sales")]}, self._invoke_asking(self.SPECIALIST, again))
        sales = self.agent(result, "sales")
        self.assertEqual(len(self.states_for(states, "sales")), 2)
        self.assertEqual(len(sales.children), 1)
        self.assertEqual(sales.status, "partial")
        self.assertIn("only one extra turn", " ".join(sales.unresolved))

    def test_a_failed_extra_turn_keeps_the_earlier_result(self):
        def invoke(state):
            if "additional turn" in _extra(state):
                raise PermissionError("no")
            if _task(state) == "sales":
                return _reply("first look" + _report(requests=[self.SPECIALIST]))
            return _reply("detail")

        result, _, _, _ = self.run_root({"root": [_entry("sales")]}, invoke)
        sales = self.agent(result, "sales")
        self.assertEqual((sales.status, sales.result), ("partial", "first look"))

    def test_a_retry_request_is_bounded_by_the_retry_limit(self):
        request = {"type": "retry", "reason": "try another filter"}
        result, states, _, _ = self.run_root({"root": [_entry("sales")]}, self._invoke_asking(request))
        self.assertEqual(len(states), 2)
        self.assertEqual(self.agent(result, "sales").retry_count, 1)
        with patch.object(master_agent.limits, "MAX_RETRIES", 0):
            result, states, _, _ = self.run_root({"root": [_entry("sales")]}, self._invoke_asking(request))
        self.assertEqual(len(states), 1)
        self.assertIn("retry limit", " ".join(self.agent(result, "sales").unresolved))

    def test_a_resolve_conflict_request_is_escalated_to_verification(self):
        request = {"type": "resolve_conflict", "reason": "two totals disagree"}
        result, _, events, _ = self.run_root({"root": [_entry("sales")]}, self._invoke_asking(request))
        self.assertIn("two totals disagree", " ".join(result["verification"]["tasks"][0]["issues"]))
        self.assertIn("escalated", [e.get("status") for e in events if e["type"] == "collaboration"])

    def test_a_root_agent_is_not_offered_the_report_protocol(self):
        text = "answer" + _report()
        result, states, _, _ = self.run_root({}, lambda s: _reply(text))
        self.assertNotIn("coordinator_report", states[0]["system_prompt"])
        self.assertEqual(result["final_text"], text)

    def test_only_a_trailing_block_is_a_report_and_junk_means_incomplete(self):
        middle = 'x <coordinator_report>{"status": "blocked"}</coordinator_report> and more'
        self.assertEqual(collaboration.extract(middle), (middle, None))
        clean, report = collaboration.extract("x <coordinator_report>not json</coordinator_report>")
        self.assertEqual((clean, report.status, report.requests), ("x", "partial", []))
        _, report = collaboration.extract("x" + _report(requests=[{"type": "shell", "task": "rm"}] * 9))
        self.assertEqual(report.requests, [])


class CollaborationDepthTests(_Base):
    limits = {"max_depth": 1}

    def test_the_depth_limit_also_applies_to_specialists(self):
        invoke = CollaborationTests()._invoke_asking(CollaborationTests.SPECIALIST)
        result, states, _, _ = self.run_root({"root": [_entry("sales")]}, invoke)
        sales = self.agent(result, "sales")
        self.assertEqual((len(states), sales.children, sales.status), (1, [], "partial"))
        self.assertIn("depth limit", " ".join(sales.unresolved))


class ContextIsolationTests(_Base):
    PARTS = {
        "instructions": "PERSONA RULES",
        "memories": "\n\nRelevant memories about this user:\n- SECRET-MEMORY",
        "documents": "\n\n<document name=\"d\">SECRET-DOCUMENT</document>",
    }
    HISTORY = [
        {"role": "user" if i % 2 == 0 else "assistant", "content": f"turn {i}"} for i in range(12)
    ] + [{"role": "user", "content": "root"}]

    def _run(self, plans, invoke=None):
        full = "".join(self.PARTS.values())
        return self.run_root(plans, invoke, context_parts=self.PARTS, system_prompt=full, base_messages=self.HISTORY)

    def test_a_sub_agent_gets_only_the_context_its_task_asks_for(self):
        _, states, _, _ = self._run({"root": [
            _entry("plain"),
            _entry("remembers", context={"memory": True, "conversation": "none"}),
            _entry("reads", context={"documents": True, "conversation": "full"}),
        ]})
        plain, remembers, reads = (self.states_for(states, n)[0] for n in ("plain", "remembers", "reads"))
        for state in (plain, remembers, reads):
            self.assertTrue(state["system_prompt"].startswith("PERSONA RULES"))
            self.assertIn("root", _extra(state))  # the original request
        self.assertNotIn("SECRET", plain["system_prompt"])
        self.assertEqual([m["content"] for m in plain["messages"][:-1]], [f"turn {i}" for i in range(6, 12)])
        self.assertIn("SECRET-MEMORY", remembers["system_prompt"])
        self.assertNotIn("SECRET-DOCUMENT", remembers["system_prompt"])
        self.assertEqual(len(remembers["messages"]), 1)
        self.assertIn("SECRET-DOCUMENT", reads["system_prompt"])
        self.assertEqual(len(reads["messages"]), 13)

    def test_a_grandchild_cannot_get_what_its_parent_was_not_given(self):
        _, states, _, _ = self._run({
            "root": [_entry("parent", context={"conversation": "none"})],
            "parent": [_entry("grandchild", context={"memory": True, "documents": True, "conversation": "full"})],
        })
        self.assertNotIn("SECRET", states[0]["system_prompt"])
        self.assertEqual(len(states[0]["messages"]), 1)

    def test_additional_context_is_granted_only_from_what_the_parent_holds(self):
        def invoke(state):
            if _task(state) == "child" and "additional turn" not in _extra(state):
                return _reply("need more" + _report(requests=[{"type": "additional_context", "context": "memory"}]))
            return _reply("done")

        result, states, _, _ = self._run({"root": [_entry("child")]}, invoke)
        self.assertNotIn("SECRET-MEMORY", states[0]["system_prompt"])
        self.assertIn("SECRET-MEMORY", states[1]["system_prompt"])
        self.assertEqual(self.agent(result, "child").status, "done")

        plans = {"root": [_entry("parent", context={"conversation": "none"})], "parent": [_entry("child")]}
        result, states, _, _ = self._run(plans, invoke)
        self.assertEqual(len(states), 1)
        self.assertEqual(self.agent(result, "child").status, "partial")

    def test_the_planner_is_told_what_exists_but_never_the_content(self):
        notes = []

        def plan(task, **kwargs):
            notes.append(kwargs["context_note"])
            return {"decompose": False}

        self._run(plan)
        self.assertIn("memory, documents", notes[0])
        self.assertIn("turn 11", notes[0])
        self.assertNotIn("SECRET", notes[0])

    def test_the_route_splits_the_prompt_without_changing_it(self):
        from app.routes import chat

        persona = SimpleNamespace(system_prompt="PERSONA")
        parts = chat._context_parts(persona, "PERSONA\n\nmem", "PERSONA\n\nmem\n\ndocs")
        self.assertEqual(parts, {"instructions": "PERSONA", "memories": "\n\nmem", "documents": "\n\ndocs"})
        generic = chat._context_parts(SimpleNamespace(system_prompt=None), None, None)
        self.assertEqual((generic["instructions"], generic["memories"], generic["documents"]),
                         (chat.SYSTEM_PROMPT, "", ""))


class ClarificationTests(_Base):
    def test_a_missing_detail_only_the_user_has_stops_before_any_agent_runs(self):
        def plan(task, **kwargs):
            self.assertTrue(kwargs["allow_clarification"])
            return {"decompose": False, "clarification_question": "Which quarter?"}

        result, states, _, _ = self.run_root(plan)
        self.assertEqual((states, result["needs_user_input"], result["final_text"]), ([], True, "Which quarter?"))

    def test_only_the_root_planner_is_offered_a_question(self):
        self.assertIn("clarification_question", anthropic_client._dynamic_plan_tool([], True)["input_schema"]["properties"])
        self.assertNotIn("clarification_question", anthropic_client._dynamic_plan_tool([])["input_schema"]["properties"])


class VerificationTests(_Base):
    def test_evidence_separates_lookups_from_assumptions(self):
        def invoke(state):
            if _task(state) == "data":
                return _reply("rows", tools=["crm_deal"])
            if _task(state) == "broken":
                result = _reply("guess", tools=["crm_deal"])
                result["messages"].insert(0, {"type": "function_call_output", "call_id": "1", "output": "Tool 'crm_deal' failed: x"})
                return result
            return _reply("words")

        plans = {"root": [_entry("data"), _entry("built", depends_on=["data"]), _entry("guess"), _entry("broken")]}
        result, _, _, _ = self.run_root(plans, invoke)
        evidence = {t["name"]: t["evidence"] for t in result["verification"]["tasks"]}
        self.assertEqual(evidence, {"data": "tool_backed", "built": "from_prerequisites",
                                    "guess": "unsupported", "broken": "unsupported"})
        self.assertFalse(result["verification"]["performed"])
        self.assertIn("No independent review", verification.for_synthesis(result["verification"]))

    def test_a_reviewer_cannot_turn_a_failure_into_success(self):
        def invoke(state):
            if _task(state) == "bad":
                raise PermissionError("no")
            return _reply()

        result, _, _, reviewer = self.run_root(
            {"root": [_entry("good"), _entry("bad")]}, invoke, verdicts=[CLEAN], verify=True
        )
        report = result["verification"]
        self.assertTrue(report["performed"])
        self.assertIs(report["objective_met"], False)
        self.assertEqual(reviewer.call_args.kwargs["request_id"], "r1")
        self.assertEqual({r["name"]: r["status"] for r in reviewer.call_args.args[1]}, {"good": "done", "bad": "failed"})

    def test_the_reviewer_gets_one_bounded_retry_round_then_reviews_again(self):
        answers = iter(["thin", "thorough"])

        def verdicts(objective, results, **kwargs):
            task_id = results[0]["task_id"]
            return {**CLEAN, "retry": [{"task_id": task_id, "reason": "too thin"}]}  # asks every time

        result, states, events, reviewer = self.run_root(
            {"root": [_entry("a")]}, lambda s: _reply(next(answers)), verdicts=verdicts, verify=True
        )
        self.assertEqual(len(states), 2)
        self.assertEqual(reviewer.call_count, 2)
        self.assertEqual(self.agent(result, "a").result, "thorough")
        self.assertIn("too thin", _extra(states[1]))
        self.assertIn("retrying", [e.get("status") for e in events])

    def test_a_failing_reviewer_leaves_the_results_marked_unreviewed(self):
        result, _, _, _ = self.run_root({"root": [_entry("a")]}, verdicts=RuntimeError("down"), verify=True)
        self.assertEqual((result["verification"]["performed"], result["agents"][0].status), (False, "done"))

    def test_invalid_structured_output_is_reported_as_failed(self):
        plans = {"root": [_entry("a", output_schema={"type": "object", "required": ["x"]})]}
        result, _, _, _ = self.run_root(plans, lambda s: _reply("{}"))
        self.assertEqual(result["verification"]["tasks"][0]["issues"], ["invalid_structured_output"])


class BudgetEnforcementTests(_Base):
    limits = {"max_model_calls": 2}

    def test_the_review_is_reserved_from_the_same_model_call_budget(self):
        # The two planning calls use the whole budget; the faked graph reserves nothing.
        result, _, _, reviewer = self.run_root({"root": [_entry("a")]}, verdicts=[CLEAN], verify=True)
        reviewer.assert_not_called()
        self.assertFalse(result["verification"]["performed"])


class LimiterTests(unittest.TestCase):
    def test_recorded_spend_is_checked_before_every_model_call(self):
        calls = RunningTotal(10)
        limiter = UsageLimiter(calls, None, spend_exceeded=lambda: True)
        with self.assertRaises(BudgetExhaustedError):
            limiter.reserve_model_call()
        self.assertEqual(calls.total, 0)

    def test_an_agents_own_tool_share_only_tightens_the_request_budget(self):
        shared, own = RunningTotal(5), RunningTotal(1)
        limiter = UsageLimiter(None, shared, agent_tool_calls=own)
        self.assertEqual([limiter.try_reserve_tool_call() for _ in range(3)], [True, False, False])
        self.assertEqual(shared.total, 1)


class StreamingPrivacyTests(unittest.TestCase):
    def test_new_events_carry_only_safe_fields(self):
        out = stream_events.to_client_event({
            "type": "collaboration", "agent": "a", "agent_id": "dyn-abc", "kind": "specialist", "status": "granted",
            "task": "PRIVATE", "reason": "PRIVATE",
        })
        self.assertEqual(out, {"type": "agent_collaboration", "agent": "a", "agent_id": "dyn-abc",
                               "kind": "specialist", "status": "granted"})
        for status in ("waiting", "partial"):
            self.assertEqual(
                stream_events.to_client_event({"type": "agent_progress", "agent": "a", "status": status})["status"], status
            )
        created = stream_events.to_client_event({
            "type": "agent_created", "agent": "a", "parent_id": "PRIVATE", "depends_on": ["PRIVATE", "dyn-ab"],
            "summary": "s" * 500, "task_description": "PRIVATE",
        })
        self.assertNotIn("PRIVATE", json.dumps(created))
        self.assertEqual((created["depends_on"], len(created["summary"])), (["dyn-ab"], 160))
        for event in (
            {"type": "stage", "stage": "PRIVATE"},
            {"type": "collaboration", "agent": "a", "kind": "PRIVATE", "status": "granted"},
        ):
            self.assertIsNone(stream_events.to_client_event(event))


def _agent(name, status="done", result="part", **extra):
    return DynamicAgent(name=name, task_description=name, allowed_tools=[], depth=1, status=status, result=result,
                        created_by_parent=True, **extra)


class OrchestratorErrorHandlingTests(unittest.TestCase):
    """The real orchestrator.run() with the engine and every model call faked."""

    def _run(self, engine, synthesis=None, cancel_during_engine=False, assignments=(), allowed_tools=None):
        events, states, specialists = [], [], []

        def invoke(state):
            states.append(state)
            return {**_reply("restricted answer"), "tools_used": []}

        def run_engine(*args, **kwargs):
            if cancel_during_engine:
                kwargs_cancel = kwargs["cancel_event"]
                kwargs_cancel.set()
            return engine(**kwargs)

        plan = {"mode": "delegate", "assignments": [{"agent": a, "task": a} for a in assignments], "reasoning": ""}
        with patch("app.agent.orchestrator.trivial_router.trivial_plan", return_value=plan), patch.object(
            orchestrator.dynamic_runner, "ENABLED", True
        ), patch.object(orchestrator.dynamic_runner, "run", side_effect=run_engine), patch(
            "app.agent.orchestrator.get_graph"
        ) as graph, patch(
            "app.agent.orchestrator.anthropic_client.call",
            side_effect=synthesis or (lambda *a, **k: _reply("combined")["messages"]),
        ) as synth, patch(
            "app.agent.orchestrator.anthropic_client.critique_response", return_value={"complete": True}
        ) as critique, patch(
            "app.agent.orchestrator.anthropic_client.suggest_follow_ups", return_value=[]
        ):
            graph.return_value.invoke.side_effect = invoke
            result = orchestrator.run({
                "messages": [{"role": "user", "content": "q"}], "user_id": "u1", "conversation_id": "conv-p28",
                "organization_id": "org-a", "request_id": "r1", "allowed_tools": allowed_tools,
                "context_parts": {"instructions": "x"}, "on_event": events.append,
            })
        return SimpleNamespace(
            text=orchestrator.final_text(result), result=result, events=events, states=states, synth=synth,
            critique=critique,
        )

    @staticmethod
    def _engine(agents, **extra):
        def engine(**kwargs):
            return {"agents": agents, **extra}

        return engine

    def _failed_report(self):
        root = DynamicAgent(name="agent-depth0", task_description="q", allowed_tools=[], depth=0)
        root.children = [_agent("Sales", executed=True), _agent("Payments", "failed", "[failed]", error_category="timeout")]
        return root.children, verification.assess(root)

    def test_the_reply_states_what_failed_whatever_synthesis_wrote(self):
        agents, report = self._failed_report()
        run = self._run(self._engine(agents, verification=report))
        self.assertTrue(run.text.startswith("combined"))
        self.assertIn("**Not completed:** Payments", run.text)
        prompt = str(run.synth.call_args.args[0])
        self.assertIn("Verification report", prompt)
        self.assertIn("[status: failed]", prompt)
        self.assertIn("Never present a task marked", run.synth.call_args.kwargs["system_prompt"])
        self.assertIn({"type": "agent_stage", "stage": "synthesizing"}, run.events)

    def test_a_synthesis_failure_returns_the_results_without_running_anything_again(self):
        agents, report = self._failed_report()
        run = self._run(
            self._engine(agents, verification=report), synthesis=RuntimeError("down"), assignments=("crm",)
        )
        self.assertIn("### Sales", run.text)
        self.assertIn("**Not completed:** Payments", run.text)
        self.assertEqual(run.states, [])  # no specialist and no single loop

    def test_an_engine_crash_after_work_started_never_runs_the_old_path(self):
        def engine(**kwargs):
            kwargs["on_event"]({"type": "agent_progress", "agent": "a", "status": "running"})
            raise RuntimeError("crash")

        run = self._run(engine, assignments=("crm",))
        self.assertIn("couldn't put together a full answer", run.text)
        self.assertEqual(run.states, [])
        run.synth.assert_not_called()

    def test_an_engine_crash_before_any_work_answers_with_sub_agent_restrictions(self):
        def engine(**kwargs):
            raise RuntimeError("crash")

        run = self._run(engine)
        state = run.states[0]
        self.assertTrue(state["agent_instance_id"].startswith("dyn-review-"))  # tool policy on
        self.assertNotIn("send_email", state["allowed_tools"])
        self.assertNotIn("remember", state["allowed_tools"])
        self.assertNotIn("context_parts", state)
        self.assertIn({"type": "agent_stage", "stage": "restricted_fallback"}, run.events)

    def test_a_restricted_fallback_with_no_permitted_tools_never_means_all_tools(self):
        def engine(**kwargs):
            raise RuntimeError("crash")

        run = self._run(engine, allowed_tools=["send_email"], assignments=("crm",))
        self.assertEqual(run.states[0]["allowed_tools"], [])
        self.assertEqual(len(run.states), 1)

    def test_a_cancelled_request_spends_nothing_more_and_still_replies(self):
        agents, report = self._failed_report()
        run = self._run(self._engine(agents, verification=report), cancel_during_engine=True)
        run.synth.assert_not_called()
        run.critique.assert_not_called()
        self.assertIn("Stopped", run.text)
        self.assertIn("### Sales", run.text)

    def test_a_question_for_the_user_is_returned_without_review(self):
        run = self._run(self._engine([_agent("agent-depth0", result="Which quarter?")], needs_user_input=True))
        self.assertEqual(run.text, "Which quarter?")
        run.critique.assert_not_called()


class _FakeStream:
    def __init__(self, response):
        self._response = response

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def __iter__(self):
        return iter(())

    def get_final_message(self):
        return self._response


class _FakeAnthropic:
    """Stands in for the SDK client only, so every real call site (planner,
    sub-agents through the real graph, review, synthesis, critique,
    suggestions) runs and records its own usage."""

    def __init__(self):
        self.calls = 0
        self._lock = threading.Lock()
        self.messages = self

    def with_options(self, **_options):
        return self

    def _response(self, block):
        with self._lock:
            self.calls += 1
        usage = SimpleNamespace(input_tokens=10, output_tokens=5)
        block.model_dump = lambda: {}
        return SimpleNamespace(content=[block], usage=usage, stop_reason="end_turn")

    def create(self, **kwargs):
        name = kwargs["tool_choice"]["name"]
        if name == "plan_dynamic_delegation":
            text = kwargs["messages"][0]["content"]
            root = text.startswith("Task:\nroot\n")
            data = {"decompose": root, "sub_agents": [_entry("alpha"), _entry("beta")] if root else []}
            if root:
                data["sub_agents"].append(_entry("gamma", depends_on=["alpha"]))
            else:
                data = {"decompose": text.startswith("Task:\nbeta\n"), "sub_agents": [_entry("beta child")]}
        elif name == "verify_delegation_results":
            data = CLEAN
        elif name == "critique_response":
            data = {"complete": True}
        else:
            data = {"suggestions": []}
        return self._response(SimpleNamespace(type="tool_use", input=data))

    def stream(self, **kwargs):
        return _FakeStream(self._response(SimpleNamespace(type="text", text="text")))


class UsageAccountingTests(unittest.TestCase):
    def test_every_model_call_is_recorded_under_the_one_request_id(self):
        fake, rows, lock = _FakeAnthropic(), [], threading.Lock()

        def record(**row):
            with lock:
                rows.append(row)

        resolved = master_agent.org_limits.resolve(None)
        with patch.object(anthropic_client, "_resolve_api_key", return_value="test-key"), patch.object(
            anthropic_client, "_client", return_value=fake
        ), patch("app.observability.execution_store.record_llm_execution", side_effect=record), patch(
            "app.observability.tracing.langfuse_config.record_llm_generation", return_value=(None, None)
        ), patch(f"{M}.usage_tracker.current_usage", return_value=(0, 0.0)), patch(
            f"{M}.org_limits.resolve", return_value=resolved
        ), patch("app.agent.dynamic.execution_report.save"), patch.object(  # never write the trace to a real database
            orchestrator.dynamic_runner, "ENABLED", True
        ), patch.object(
            orchestrator.dynamic_runner.org_limits, "is_org_enabled", return_value=True
        ), patch(
            "app.agent.orchestrator.trivial_router.trivial_plan", return_value={"mode": "delegate", "reasoning": ""}
        ):
            result = orchestrator.run({
                "messages": [{"role": "user", "content": "root"}], "user_id": "u1", "conversation_id": "",
                "organization_id": "org-a", "request_id": "req-billing",
            })

        self.assertEqual(orchestrator.final_text(result), "text")
        self.assertEqual(len(rows), fake.calls)
        self.assertEqual({r["request_id"] for r in rows}, {"req-billing"})
        names = [r["name"] for r in rows]
        self.assertEqual(names.count("dynamic_verify"), 1)
        self.assertEqual(names.count("critique"), 1)
        self.assertEqual(names.count("suggest_follow_ups"), 1)
        # alpha, gamma and beta's child each run once; synthesis is the fourth.
        self.assertEqual(names.count("planner"), 4)
        # root, alpha, beta, gamma and beta's child are each planned once, unless at maximum depth.
        self.assertEqual(names.count("dynamic_plan"), 4)
        self.assertEqual(sum(r["input_tokens"] for r in rows), 10 * fake.calls)
        # Sub-agent rows carry their delegation identity.
        self.assertEqual(len({r["agent_instance_id"] for r in rows if r["agent_instance_id"]}), 3)


if __name__ == "__main__":
    unittest.main()
