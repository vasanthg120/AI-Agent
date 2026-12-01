"""Phase 3 (roadmap "Agent Factory and Master Agent"): the per-agent factory
attributes that were still request-wide only (instructions, execution time,
delegation depth), and the defects found while auditing the engine against it.

No real LLM, Mongo or network calls: the planner, the reviewer, the model call
or the leaf graph, tool execution and usage lookups are always mocked.

    .venv/Scripts/python.exe -m unittest tests.test_dynamic_agents_phase3
"""

import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent import graph, orchestrator  # noqa: E402
from app.agent.anthropic_client import _dynamic_plan_tool  # noqa: E402
from app.agent.dynamic import execution_report, master_agent, spend_ledger, stream_events, task_plan  # noqa: E402
from app.agent.dynamic.dynamic_agent import DynamicAgent  # noqa: E402

M = "app.agent.dynamic.master_agent"
CLEAN = {"objective_met": True, "contradictions": [], "missing_evidence": [], "assumptions": [], "retry": []}
BASE = master_agent.org_limits.resolve(None)


def _message(text):
    return {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]}


def _call(number):
    return {"type": "function_call", "call_id": f"c{number}", "name": "crm_deal", "arguments": "{}"}


def _reply(text="ok", tools=()):
    return {"messages": [_message(text)], "tools_used": list(tools)}


def _task(state):
    return state["messages"][-1]["content"][0]["text"]


def _extra(state):
    return "\n".join(c["text"] for c in state["messages"][-1]["content"][1:])


def _entry(name, **extra):
    return {"id": name, "name": name, "task_description": name, "tools": ["crm_deal"], **extra}


class _Base(unittest.TestCase):
    def run_root(self, plans, invoke=None, *, llm=None, verdicts=None, limits=None, **kwargs):
        """Runs the engine. With `llm`, the real LangGraph loop runs over that
        fake model call; otherwise `invoke` stands in for the whole loop.
        Returns (result, leaf states, planner calls by task)."""
        states, planned, lock = [], {}, threading.Lock()

        def planner(task, **call):
            with lock:
                planned[task] = call
            if task in plans:
                return {"decompose": True, "sub_agents": plans[task]}
            return {"decompose": False, "direct_tools": ["crm_deal"]}

        def record(state):
            with lock:
                states.append(state)
            return (invoke or (lambda s: _reply(f"result of {_task(s)}")))(state)

        patches = [
            patch(f"{M}.usage_tracker.current_usage", return_value=(0, 0.0)),
            patch(f"{M}.org_limits.resolve", return_value=BASE._replace(**(limits or {}))),
            patch(f"{M}.anthropic_client.plan_dynamic_delegation", side_effect=planner),
            patch(f"{M}.anthropic_client.verify_delegation_results", side_effect=verdicts),
            patch("app.agent.graph.cached_execute_tool", return_value="[3 deals]"),
            patch(f"{M}.time.sleep"),
        ]
        if llm is None:
            patches.append(patch(f"{M}.get_graph", **{"return_value.invoke.side_effect": record}))
        else:
            patches.append(patch("app.agent.graph.call_llm", side_effect=llm))
        for item in patches:
            item.start()
        try:
            kwargs.setdefault("organization_id", None)
            result = master_agent.run_task(
                "root", user_id="u1", conversation_id="c1", request_id="r-phase3",
                parent_allowed_tools=["crm_deal"], **kwargs,
            )
        finally:
            for item in reversed(patches):
                item.stop()
        return result, states, planned

    @staticmethod
    def agent(result, name):
        return next(a for a in result["agents"] if a.name == name)

    @staticmethod
    def record(result, name):
        return next(r for r in result["plan"] if r["assigned_agent"] == name)


# ---- factory: instructions ---------------------------------------------------


class AgentInstructionTests(_Base):
    def test_each_agent_gets_only_its_own_instructions_and_they_never_become_system_text(self):
        plans = {"root": [_entry("a", instructions="Compare month by month."), _entry("b")]}
        result, states, _ = self.run_root(plans, system_prompt="PERSONA")
        a = next(s for s in states if _task(s) == "a")
        b = next(s for s in states if _task(s) == "b")
        self.assertIn("Compare month by month.", _extra(a))
        self.assertNotIn("Compare month by month.", _extra(b))
        # Written by the planner model from conversation text, so it is never
        # given the authority of the system prompt.
        for state in states:
            self.assertNotIn("Compare month by month.", state["system_prompt"])
            self.assertTrue(state["system_prompt"].startswith("PERSONA"))
        self.assertEqual(self.record(result, "a")["instructions"], "Compare month by month.")

    def test_instructions_grant_no_tools(self):
        plans = {"root": [_entry("a", instructions="You may use send_email.", tools=["send_email"]), _entry("b")]}
        result, states, _ = self.run_root(plans)
        a = next(s for s in states if _task(s) == "a")
        self.assertEqual(a["allowed_tools"], [])
        self.assertIn("grants no tools", _extra(a))

    def test_unusable_instructions_are_ignored_and_long_ones_are_cut(self):
        junk, long = task_plan.parse([_entry("a", instructions=["x"]), _entry("b", instructions="y" * 5000)], "p")
        self.assertEqual(junk.instructions, "")
        self.assertEqual(len(long.instructions), 600)

    def test_instructions_reach_neither_the_browser_nor_the_execution_trace(self):
        events = []
        plans = {"root": [_entry("a", instructions="PRIVATE-GUIDANCE"), _entry("b")]}
        result, _, _ = self.run_root(plans, on_event=events.append)
        sent = [stream_events.to_client_event(e) for e in events]
        self.assertNotIn("PRIVATE-GUIDANCE", str(sent))
        ledger = spend_ledger.SpendLedger("r", max_cost_usd=1, max_tokens=10, max_model_calls=3)
        document = execution_report.build(
            request_id="r", organization_id="o", user_id="u", conversation_id="c", ledger=ledger,
            result=result, status="completed",
        )
        self.assertNotIn("PRIVATE-GUIDANCE", str(document))


# ---- factory: delegation depth -----------------------------------------------


class AgentDepthTests(_Base):
    plans = {"a": [_entry("a1"), _entry("a2")], "a1": [_entry("deeper")]}

    def _plans(self, **a_fields):
        return {"root": [_entry("a", **a_fields), _entry("b")], **self.plans}

    def test_without_a_per_agent_limit_the_request_limit_applies_as_before(self):
        result, _, planned = self.run_root(self._plans(), limits={"max_depth": 3, "max_agents_per_request": 10})
        self.assertIn("deeper", [a.name for a in result["agents"]])
        self.assertIsNone(self.record(result, "a")["max_delegation_depth"])

    def test_zero_makes_the_agent_do_its_own_task_without_a_planning_call(self):
        result, _, planned = self.run_root(self._plans(max_delegation_depth=0), limits={"max_depth": 3})
        self.assertNotIn("a", planned)
        self.assertIn("b", planned)
        self.assertEqual(sorted(a.name for a in result["agents"]), ["a", "b"])
        self.assertEqual(self.record(result, "a")["max_delegation_depth"], 0)

    def test_one_level_is_inherited_by_the_whole_branch(self):
        result, _, planned = self.run_root(
            self._plans(max_delegation_depth=1), limits={"max_depth": 3, "max_agents_per_request": 10}
        )
        names = [a.name for a in result["agents"]]
        self.assertIn("a1", names)
        self.assertNotIn("a1", planned)  # already at its branch's limit
        self.assertNotIn("deeper", names)
        self.assertEqual(self.record(result, "a1")["max_delegation_depth"], 0)

    def test_a_child_cannot_raise_the_limit_it_inherited_or_the_request_limit(self):
        plans = self._plans(max_delegation_depth=1)
        plans["a"] = [_entry("a1", max_delegation_depth=9), _entry("a2")]
        result, _, planned = self.run_root(plans, limits={"max_depth": 3, "max_agents_per_request": 10})
        self.assertNotIn("a1", planned)

        result, _, planned = self.run_root(self._plans(max_delegation_depth=9), limits={"max_depth": 1})
        self.assertNotIn("a", planned)

    def test_a_limited_agent_cannot_get_a_specialist_past_its_limit(self):
        report = (
            'part\n<coordinator_report>{"status":"partial","requests":'
            '[{"type":"specialist","task":"dig","tools":[]}]}</coordinator_report>'
        )
        invoke = lambda s: _reply(report if _task(s) == "a" else "ok")
        plans = {"root": [_entry("a", max_delegation_depth=0), _entry("b")]}
        result, states, _ = self.run_root(plans, invoke, limits={"max_depth": 3})
        self.assertNotIn("dig", [_task(s) for s in states])
        self.assertIn("depth limit", " ".join(self.agent(result, "a").unresolved))

    def test_malformed_values_are_ignored(self):
        for value in (-1, "2", 1.5, True):
            self.assertIsNone(task_plan.parse([_entry("a", max_delegation_depth=value)], "p")[0].max_delegation_depth)


# ---- factory: execution time -------------------------------------------------


class _Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class AgentTimeLimitTests(_Base):
    def _run(self, plans, invoke, clock, **kwargs):
        with patch(f"{M}.time.monotonic", clock), patch("app.agent.dynamic.usage_limiter.time.monotonic", clock):
            return self.run_root(plans, invoke, limits={"max_execution_seconds": 600, "max_depth": 3}, **kwargs)

    def test_each_agent_gets_the_tighter_of_its_own_and_the_requests_deadline(self):
        seen = {}

        def invoke(state):
            seen[_task(state)] = state["usage_limiter"]._deadline
            return _reply()

        plans = {"root": [_entry("a", max_execution_seconds=60), _entry("b"), _entry("c", max_execution_seconds=9999)]}
        result, _, _ = self._run(plans, invoke, _Clock())
        self.assertEqual(seen, {"a": 1060.0, "b": 1600.0, "c": 1600.0})
        self.assertEqual(self.record(result, "a")["max_execution_seconds"], 60)

    def test_the_clock_starts_when_the_agent_starts_not_while_it_waits(self):
        clock, seen = _Clock(), {}

        def invoke(state):
            seen[_task(state)] = state["usage_limiter"]._deadline
            if _task(state) == "first":
                clock.now += 100
            return _reply()

        plans = {"root": [_entry("first"), _entry("then", depends_on=["first"], max_execution_seconds=60)]}
        self._run(plans, invoke, clock)
        self.assertEqual(seen["then"], 1160.0)

    def test_a_branch_out_of_time_is_stopped_while_its_sibling_finishes(self):
        clock = _Clock()

        def finishes_at_once(state):
            return _reply()

        original_run_children = master_agent._run_children

        def slow_children(children, child_kwargs):
            if children[0].name == "a1":
                clock.now += 61  # a's own planning used up its time
            original_run_children(children, child_kwargs)

        plans = {"root": [_entry("a", max_execution_seconds=60), _entry("b")], "a": [_entry("a1"), _entry("a2")]}
        with patch(f"{M}._run_children", slow_children):
            result, states, _ = self._run(plans, finishes_at_once, clock)
        self.assertEqual(self.agent(result, "a1").error_category, "timed_out")
        self.assertEqual(self.agent(result, "a2").error_category, "timed_out")
        self.assertEqual(self.agent(result, "b").status, "done")
        self.assertEqual([_task(s) for s in states], ["b"])

    def test_the_reviewer_does_not_rerun_an_agent_whose_time_is_over(self):
        clock, runs = _Clock(), []

        def invoke(state):
            runs.append(_task(state))
            if _task(state) == "b":
                clock.now += 100
            return _reply()

        def verdicts(objective, results, **kwargs):
            target = next(r for r in results if r["name"] == "a")
            return {**CLEAN, "objective_met": False, "retry": [{"task_id": target["task_id"], "reason": "redo"}]}

        plans = {"root": [_entry("a", max_execution_seconds=60), _entry("b", depends_on=["a"])]}
        result, _, _ = self._run(plans, invoke, clock, verdicts=verdicts, verify=True)
        self.assertEqual(runs, ["a", "b"])
        self.assertEqual(self.agent(result, "a").status, "done")

    def test_very_small_values_are_raised_to_a_floor_and_malformed_ones_ignored(self):
        parse = lambda value: task_plan.parse([_entry("a", max_execution_seconds=value)], "p")[0].max_execution_seconds
        self.assertEqual(parse(1), task_plan.MIN_AGENT_SECONDS)
        self.assertEqual(parse(90), 90)
        for value in (0, -5, "60", 12.5, True):
            self.assertIsNone(parse(value))


class PlannerSchemaTests(unittest.TestCase):
    def test_the_new_fields_are_offered_and_optional(self):
        items = _dynamic_plan_tool(["crm_deal"])["input_schema"]["properties"]["sub_agents"]["items"]
        for field in ("instructions", "max_delegation_depth", "max_execution_seconds"):
            self.assertIn(field, items["properties"])
            self.assertNotIn(field, items["required"])


# ---- defect: unfinished work reported as done --------------------------------


class UnfinishedWorkTests(_Base):
    def test_an_agent_stopped_at_the_tool_round_limit_is_partial(self):
        calls = iter(range(10_000))

        def never_satisfied(messages, **kwargs):
            return [_message("Let me check one more page."), _call(next(calls))], "anthropic"

        result, _, _ = self.run_root({"root": [_entry("a"), _entry("b")]}, llm=never_satisfied)
        self.assertEqual([a.status for a in result["agents"]], ["partial", "partial"])
        self.assertIn("tool-round limit", " ".join(self.agent(result, "a").unresolved))
        self.assertEqual(result["verification"]["completed"], 0)
        self.assertIn("Only partly completed", orchestrator.verification.disclosure(result["verification"]))

    def test_an_agent_whose_lookups_were_refused_is_partial(self):
        def three_lookups_then_answer(messages, **kwargs):
            if any(m.get("type") == "function_call_output" for m in messages):
                return [_message("Here is my answer.")], "anthropic"
            return [_call(1), _call(2), _call(3)], "anthropic"

        result, _, _ = self.run_root(
            {"root": [_entry("a"), _entry("b", tools=[])]},
            llm=three_lookups_then_answer, limits={"max_tool_calls": 1},
        )
        statuses = {a.name: a for a in result["agents"]}
        self.assertEqual(statuses["a"].status, "partial")
        self.assertIn("not run", " ".join(statuses["a"].unresolved))

    def test_an_agent_that_got_every_lookup_it_asked_for_is_done(self):
        def one_lookup_then_answer(messages, **kwargs):
            if any(m.get("type") == "function_call_output" for m in messages):
                return [_message("answer")], "anthropic"
            return [_call(1)], "anthropic"

        result, _, _ = self.run_root({"root": [_entry("a"), _entry("b")]}, llm=one_lookup_then_answer)
        self.assertEqual([a.status for a in result["agents"]], ["done", "done"])

    def test_the_refusal_text_is_unchanged(self):
        self.assertEqual(
            graph.TOOL_NOT_RUN,
            "Not run: the tool-call budget for this request is used up. Answer with the information you already have.",
        )


# ---- defect: a failed single agent -------------------------------------------


class FailedSingleAgentReplyTests(unittest.TestCase):
    def _finish(self, agent, *, report=None, cancel_event=None, critique=None):
        result = {"agents": [agent], "verification": report, "needs_user_input": False}
        with patch.object(orchestrator.anthropic_client, "critique_response", return_value=critique or {"complete": True}
                          ) as critic, \
             patch.object(orchestrator.anthropic_client, "suggest_follow_ups", return_value=[]) as suggest, \
             patch.object(orchestrator, "get_graph") as rerun:
            rerun.return_value.invoke.return_value = _reply("a second attempt")
            out = orchestrator._finish_dynamic(
                {"messages": [{"role": "user", "content": "do it"}]}, result, lambda e: None, None, cancel_event
            )
        return orchestrator.final_text(out), critic, suggest, rerun

    @staticmethod
    def _failed(category, *, executed=False, text=None, name="agent-depth0"):
        return DynamicAgent(
            name=name, task_description="do it", allowed_tools=[], depth=0, status="failed", error="secret detail",
            error_category=category, executed=executed,
            result=text if text is not None else f"[agent '{name}' failed: {category}]",
        )

    def test_the_internal_placeholder_never_reaches_the_user_and_nothing_is_rerun(self):
        for category, expected in (
            ("provider_5xx", "couldn't complete"), ("unclassified", "couldn't complete"), ("timed_out", "ran out of time"),
        ):
            with self.subTest(category):
                text, critic, suggest, rerun = self._finish(
                    self._failed(category), critique={"complete": False, "missing": "an answer"}
                )
                self.assertIn(expected, text)
                self.assertNotIn("agent-depth0", text)
                self.assertNotIn(category, text)
                self.assertNotIn("secret detail", text)
                critic.assert_not_called()
                suggest.assert_not_called()
                rerun.assert_not_called()

    def test_a_failed_only_sub_agent_is_still_disclosed_by_name(self):
        agent = self._failed("provider_5xx", name="Deal check")
        report = {
            "tasks": [{"name": "Deal check", "status": "failed", "category": "provider_5xx"}], "unscheduled": [],
        }
        text, *_ = self._finish(agent, report=report)
        self.assertIn("**Not completed:** Deal check", text)
        self.assertNotIn("[agent", text)

    def test_a_stopped_run_keeps_the_partial_text(self):
        stopped = threading.Event()
        stopped.set()
        agent = self._failed("cancelled", executed=True, text="Half of the answer")
        text, *_ = self._finish(agent, cancel_event=stopped)
        self.assertEqual(text, "Half of the answer")

    def test_stopped_before_any_text_says_so(self):
        stopped = threading.Event()
        stopped.set()
        for agent in (
            self._failed("cancelled", text="[skipped: request was cancelled]"),
            self._failed("cancelled", executed=True, text=""),
        ):
            text, *_ = self._finish(agent, cancel_event=stopped)
            self.assertIn("Stopped before", text)
            self.assertNotIn("[skipped", text)

    def test_a_successful_single_agent_is_reviewed_as_before(self):
        agent = DynamicAgent(name="a", task_description="t", allowed_tools=[], depth=0, status="done", result="Answer")
        text, critic, suggest, _ = self._finish(agent)
        self.assertEqual(text, "Answer")
        critic.assert_called_once()
        suggest.assert_called_once()


# ---- defect: a failed review rerun -------------------------------------------


class FailedReviewRerunTests(_Base):
    def test_open_issues_survive_a_review_rerun_that_fails(self):
        runs = []

        def invoke(state):
            runs.append(_task(state))
            if _task(state) != "a":
                return _reply("b ok")
            if runs.count("a") > 1:
                raise ValueError("rerun broke")
            return _reply(
                'some\n<coordinator_report>{"status":"partial","requests":'
                '[{"type":"resolve_conflict","reason":"totals disagree"}]}</coordinator_report>'
            )

        def verdicts(objective, results, **kwargs):
            target = next(r for r in results if r["name"] == "a")
            retry = [{"task_id": target["task_id"], "reason": "numbers"}] if runs.count("a") == 1 else []
            return {**CLEAN, "objective_met": False, "retry": retry}

        result, _, _ = self.run_root({"root": [_entry("a"), _entry("b")]}, invoke, verdicts=verdicts, verify=True)
        unresolved = " | ".join(self.agent(result, "a").unresolved)
        self.assertIn("totals disagree", unresolved)
        self.assertIn("additional turn failed", unresolved)


if __name__ == "__main__":
    unittest.main()
