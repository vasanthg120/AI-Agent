"""Phase 2.9: hard spending limits, parent/child reconciliation, safe recovery,
billing lifecycle and the new progress events.

EVERY model call here is faked at the Anthropic SDK client, so the real call
sites, graph, ledger and orchestrator run. Nothing here shows how the real model
behaves: that is scripts/staging_validation.py.

    .venv/Scripts/python.exe -m pytest tests/test_dynamic_agents_phase29.py
"""

import asyncio
import json
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import anthropic
import httpx
import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent import anthropic_client, orchestrator  # noqa: E402
from app.agent.dynamic import (  # noqa: E402
    execution_report,
    master_agent,
    org_limits,
    spend_ledger,
    stream_events,
)
from app.agent.dynamic.usage_limiter import BudgetExhaustedError, DeadlineExceededError  # noqa: E402
from app.billing import client as billing_client  # noqa: E402
from app.observability.cost import estimate_cost  # noqa: E402
from app.routes import chat as chat_route  # noqa: E402

M = "app.agent.dynamic.master_agent"
MODEL = "claude-sonnet-test"
CLEAN = {"objective_met": True, "contradictions": [], "missing_evidence": [], "assumptions": [], "retry": []}


def _ledger(request_id="r29", **overrides):
    values = {"max_cost_usd": 10.0, "max_tokens": 1_000_000, "max_model_calls": 100}
    values.update(overrides)
    return spend_ledger.SpendLedger(request_id, **values)


def _usage(input_tokens=100, output_tokens=50, **extra):
    return {"input_tokens": input_tokens, "output_tokens": output_tokens, **extra}


def _status_error(status):
    request = httpx.Request("POST", "https://api.invalid/v1/messages")
    return anthropic.APIStatusError("refused", response=httpx.Response(status, request=request), body=None)


def _timeout_error():
    return anthropic.APITimeoutError(request=httpx.Request("POST", "https://api.invalid/v1/messages"))


class ReservationBeforeTheCallTests(unittest.TestCase):
    def test_the_hold_is_the_worst_case_and_actual_usage_replaces_it(self):
        ledger = _ledger()
        hold = ledger.authorize(spend_ledger.AGENT, "dyn-1", MODEL, 1000, 500)
        self.assertEqual(hold.tokens, 1500)
        self.assertAlmostEqual(hold.cost, spend_ledger.worst_case_cost(MODEL, 1000, 500))
        # The cache-write rate is dearer than plain input, so it sets the bound.
        self.assertGreater(hold.cost, estimate_cost(1000, 500, "anthropic", MODEL))
        ledger.commit(hold, _usage(200, 100), outcome="reported")
        self.assertAlmostEqual(ledger.spent_cost, estimate_cost(200, 100, "anthropic", MODEL))
        self.assertEqual(ledger.spent_tokens, 300)
        self.assertEqual(ledger.snapshot()["heldCostUsd"], 0.0)

    def test_the_input_bound_is_never_below_the_requests_size_in_bytes(self):
        system, tools, messages = "système " * 50, [{"name": "t"}], [{"role": "user", "content": "héllo " * 100}]
        bound = spend_ledger.input_token_bound(system, tools, messages)
        self.assertGreater(bound, len(("système " * 50 + "héllo " * 100).encode()))

    def test_each_limit_refuses_the_call_before_it_is_made(self):
        for limit, overrides in (
            ("cost", {"max_cost_usd": 0.0001}),
            ("tokens", {"max_tokens": 100}),
            ("model_calls", {"max_model_calls": 0}),
        ):
            with self.subTest(limit=limit):
                ledger = _ledger(**overrides)
                with self.assertRaises(BudgetExhaustedError) as caught:
                    ledger.authorize(spend_ledger.PLANNER, None, MODEL, 1000, 500)
                self.assertIn(limit, str(caught.exception))
                self.assertEqual(ledger.records, [])
                self.assertEqual(ledger.denials[0]["limit"], limit)
                self.assertTrue(ledger.exhausted())

    def test_what_was_already_spent_on_the_request_counts(self):
        ledger = _ledger(max_tokens=2000, prior_usage=lambda: (1900, 0.01))
        with self.assertRaises(BudgetExhaustedError):
            ledger.authorize(spend_ledger.PLANNER, None, MODEL, 100, 100)
        self.assertEqual(ledger.snapshot()["priorTokens"], 1900)

    def test_part_of_the_budget_is_kept_for_the_final_answer(self):
        cost = spend_ledger.worst_case_cost(MODEL, 1000, 500)
        ledger = _ledger(max_cost_usd=cost * 1.1, final_reserve_fraction=0.5)
        with self.assertRaises(BudgetExhaustedError):
            ledger.authorize(spend_ledger.AGENT, "dyn-1", MODEL, 1000, 500)
        ledger.authorize(spend_ledger.FINAL, None, MODEL, 1000, 500)

    def test_one_model_call_is_kept_for_the_final_answer(self):
        ledger = _ledger(max_model_calls=3, final_reserve_fraction=0.15)
        for _ in range(2):
            ledger.commit(ledger.authorize(spend_ledger.AGENT, "dyn-1", MODEL, 10, 10), _usage(1, 1), outcome="reported")
        with self.assertRaises(BudgetExhaustedError):
            ledger.authorize(spend_ledger.AGENT, "dyn-1", MODEL, 10, 10)
        ledger.authorize(spend_ledger.FINAL, None, MODEL, 10, 10)

    def test_a_child_has_its_own_limit_and_the_root_is_exempt(self):
        cost = spend_ledger.worst_case_cost(MODEL, 1000, 500)
        ledger = _ledger(max_cost_per_agent_usd=cost * 1.5)
        ledger.exempt_from_agent_cap("dyn-root")
        for _ in range(3):
            ledger.commit(ledger.authorize(spend_ledger.AGENT, "dyn-root", MODEL, 1000, 500), None, outcome="unknown")
        ledger.commit(ledger.authorize(spend_ledger.AGENT, "dyn-a", MODEL, 1000, 500), None, outcome="unknown")
        with self.assertRaises(BudgetExhaustedError) as caught:
            ledger.authorize(spend_ledger.AGENT, "dyn-a", MODEL, 1000, 500)
        self.assertIn("agent_cost", str(caught.exception))
        # One child reaching its own limit doesn't stop the others.
        self.assertFalse(ledger.exhausted())
        ledger.authorize(spend_ledger.AGENT, "dyn-b", MODEL, 1000, 500)

    def test_the_deadline_stops_new_work_but_not_the_final_answer(self):
        ledger = _ledger(deadline=time.monotonic() - 1)
        with self.assertRaises(DeadlineExceededError):
            ledger.authorize(spend_ledger.REVIEWER, None, MODEL, 10, 10)
        ledger.authorize(spend_ledger.FINAL, None, MODEL, 10, 10)

    def test_how_a_failed_call_is_counted(self):
        for error, expected in (
            (_status_error(429), "rejected"),
            (_status_error(529), "rejected"),
            (_status_error(200), "unknown"),  # an error inside a successful stream
            (_timeout_error(), "unknown"),
            (RuntimeError("x"), "unknown"),
        ):
            with self.subTest(error=repr(error)):
                ledger = _ledger()
                with spend_ledger.execution("r29", lambda: ledger):
                    with self.assertRaises(type(error)):
                        with spend_ledger.metered(
                            "r29", phase=spend_ledger.PLANNER, model=MODEL, max_output_tokens=100, messages=[],
                        ):
                            raise error
                record = ledger.records[0]
                self.assertEqual(record["outcome"], expected)
                self.assertEqual(record["costUsd"] == 0, expected == "rejected")
                self.assertEqual(record["costIsUpperBound"], expected == "unknown")
                self.assertEqual(ledger.snapshot()["heldCostUsd"], 0.0)


class ConcurrentAllocationTests(unittest.TestCase):
    def test_parallel_agents_can_never_take_the_request_past_a_limit(self):
        cost = spend_ledger.worst_case_cost(MODEL, 1000, 500)
        ledger = _ledger(max_cost_usd=cost * 3.5, max_tokens=1500 * 20)
        outcomes, lock, peak = [], threading.Lock(), [0.0]

        def worker(index):
            try:
                hold = ledger.authorize(spend_ledger.AGENT, f"dyn-{index}", MODEL, 1000, 500)
            except BudgetExhaustedError:
                with lock:
                    outcomes.append("refused")
                return
            with ledger._condition:
                peak[0] = max(peak[0], ledger.spent_cost + ledger._held_cost)
            time.sleep(0.01)
            ledger.commit(hold, None, outcome="unknown")  # the worst case really happens
            with lock:
                outcomes.append("ran")

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        self.assertEqual(len(outcomes), 20)  # nobody is left waiting
        self.assertEqual(outcomes.count("ran"), 3)
        self.assertLessEqual(ledger.spent_cost, ledger.max_cost_usd)
        self.assertLessEqual(peak[0], ledger.max_cost_usd)

    def test_a_call_waits_for_in_flight_holds_instead_of_being_refused(self):
        cost = spend_ledger.worst_case_cost(MODEL, 1000, 500)
        ledger = _ledger(max_cost_usd=cost * 1.2)
        first = ledger.authorize(spend_ledger.AGENT, "dyn-a", MODEL, 1000, 500)
        got = []
        waiter = threading.Thread(
            target=lambda: got.append(ledger.authorize(spend_ledger.AGENT, "dyn-b", MODEL, 1000, 500))
        )
        waiter.start()
        time.sleep(0.05)
        self.assertEqual(got, [])
        ledger.commit(first, _usage(1, 1), outcome="reported")  # it used far less than it held
        waiter.join(timeout=5)
        self.assertEqual(len(got), 1)
        self.assertEqual(ledger.denials, [])

    def test_cancelling_releases_a_waiting_call(self):
        cancel = threading.Event()
        cost = spend_ledger.worst_case_cost(MODEL, 1000, 500)
        ledger = _ledger(max_cost_usd=cost * 1.2, cancel_event=cancel)
        ledger.authorize(spend_ledger.AGENT, "dyn-a", MODEL, 1000, 500)
        failed = []

        def wait():
            try:
                ledger.authorize(spend_ledger.AGENT, "dyn-b", MODEL, 1000, 500)
            except BudgetExhaustedError as exc:
                failed.append(exc)

        waiter = threading.Thread(target=wait)
        waiter.start()
        cancel.set()
        waiter.join(timeout=5)
        self.assertEqual(len(failed), 1)


class _Stream:
    def __init__(self, response, events=(), snapshot=None, on_iterate=None):
        self._response, self._events, self._on_iterate = response, events, on_iterate
        self.current_message_snapshot = snapshot

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def __iter__(self):
        for event in self._events:
            if self._on_iterate:
                self._on_iterate()
            yield event

    def get_final_message(self):
        return self._response

    def close(self):
        pass


def _entry(name, **extra):
    return {"id": name, "name": name, "task_description": name, "tools": [], **extra}


class _FakeAnthropic:
    """The SDK client only. Root splits into `children`; each runs directly."""

    def __init__(self, children=("alpha", "beta", "gamma"), fail=None, input_tokens=200, output_tokens=100):
        self.children, self.fail = children, fail or {}
        self.input_tokens, self.output_tokens = input_tokens, output_tokens
        self.sent: list[str] = []
        self._lock = threading.Lock()
        self.messages = self
        self.options: list[dict] = []  # each with_options() the code asked for

    def with_options(self, **options):
        self.options.append(options)
        return self

    def _response(self, kind, block):
        with self._lock:
            self.sent.append(kind)
            queue = self.fail.get(kind)
            error = queue.pop(0) if queue else None
        if error is not None:
            raise error
        block.model_dump = lambda: {}
        usage = SimpleNamespace(input_tokens=self.input_tokens, output_tokens=self.output_tokens)
        return SimpleNamespace(content=[block], usage=usage, stop_reason="end_turn")

    def create(self, **kwargs):
        name = kwargs["tool_choice"]["name"]
        if name == "plan_dynamic_delegation":
            root = kwargs["messages"][0]["content"].startswith("Task:\nroot\n")
            data = {"decompose": root, "sub_agents": [_entry(c) for c in self.children] if root else []}
        elif name == "verify_delegation_results":
            data = CLEAN
        elif name == "critique_response":
            data = {"complete": True}
        else:
            data = {"suggestions": []}
        return self._response(name, SimpleNamespace(type="tool_use", input=data))

    def stream(self, **kwargs):
        return _Stream(self._response("planner_loop", SimpleNamespace(type="text", text="text")))


class _Live(unittest.TestCase):
    """The real orchestrator, engine, graph and call sites over a fake SDK."""

    limits: dict = {}

    def setUp(self):
        self.rows: list[dict] = []
        self.saved: list[dict] = []
        lock = threading.Lock()

        def record(**row):
            with lock:
                self.rows.append(row)

        resolved = org_limits.resolve(None)._replace(**self.limits)
        patches = [
            patch.object(anthropic_client, "_resolve_api_key", return_value="test-key"),
            patch("app.observability.execution_store.record_llm_execution", side_effect=record),
            patch("app.observability.tracing.langfuse_config.record_llm_generation", return_value=(None, None)),
            patch(f"{M}.usage_tracker.current_usage", return_value=(0, 0.0)),
            patch.object(org_limits, "resolve", return_value=resolved),
            patch.object(org_limits, "is_org_enabled", return_value=True),
            patch.object(orchestrator.dynamic_runner, "ENABLED", True),
            patch.object(execution_report, "save", side_effect=self.saved.append),
            patch.object(anthropic_client.time, "sleep"),
            patch(
                "app.agent.orchestrator.trivial_router.trivial_plan",
                return_value={"mode": "delegate", "reasoning": ""},
            ),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def run_live(self, fake, request_id="req-29", **extra):
        events: list[dict] = []
        with patch.object(anthropic_client, "_client", return_value=fake):
            result = orchestrator.run({
                "messages": [{"role": "user", "content": "root"}], "user_id": "u1", "conversation_id": "",
                "organization_id": "org-a", "request_id": request_id, "on_event": events.append, **extra,
            })
        return orchestrator.final_text(result), events


class ReconciliationTests(_Live):
    def test_parent_and_child_totals_reconcile_with_the_billed_rows(self):
        text, events = self.run_live(_FakeAnthropic())
        record = self.saved[0]
        billed_cost = sum(r["cost_usd"] for r in self.rows)
        self.assertAlmostEqual(record["budget"]["spentCostUsd"], billed_cost)
        self.assertEqual(record["budget"]["spentTokens"], 300 * len(self.rows))
        self.assertEqual(len(record["calls"]), len(self.rows))
        by_phase = record["budget"]["byPhase"]
        self.assertAlmostEqual(sum(p["costUsd"] for p in by_phase.values()), billed_cost)
        self.assertEqual(by_phase["planner"]["modelCalls"], 4)  # the root and each child
        self.assertEqual(by_phase["agent"]["modelCalls"], 3)
        self.assertEqual(by_phase["reviewer"]["modelCalls"], 1)
        self.assertEqual(by_phase["final"]["modelCalls"], 3)  # synthesis, critique, suggestions
        self.assertEqual(record["status"], "completed")
        self.assertEqual(record["childAgentCount"], 3)

    def test_the_record_is_organization_scoped_and_holds_no_content(self):
        self.run_live(_FakeAnthropic(children=("alpha",)))
        record = self.saved[0]
        self.assertEqual((record["organizationId"], record["requestId"]), ("org-a", "req-29"))
        child = next(t for t in record["tasks"] if t["agentRole"] == "alpha")
        self.assertEqual(child["status"], "done")
        self.assertEqual(child["retryCount"], 0)
        self.assertEqual(child["modelCalls"], 2)  # its planning call and its own round
        self.assertIsNotNone(child["startedAt"])
        self.assertIsNotNone(child["completedAt"])
        text = json.dumps(record, default=str)
        for forbidden in ("test-key", '"description"', '"result"', '"expected_output"'):
            self.assertNotIn(forbidden, text)

    def test_the_budget_events_show_progress_without_any_money(self):
        _, events = self.run_live(_FakeAnthropic(children=("alpha",)))
        budgets = [e for e in events if e["type"] == "agent_budget"]
        self.assertGreater(len(budgets), 3)
        last = budgets[-1]
        self.assertEqual(last["tokens_used"], 300 * len(self.rows))
        self.assertEqual(last["model_calls"], len(self.rows))
        self.assertFalse(last["exceeded"])
        self.assertFalse([k for e in budgets for k in e if "cost" in k.lower() or "usd" in k.lower()])
        report = next(e for e in events if e["type"] == "agent_report")
        self.assertEqual([(a["agent"], a["status"]) for a in report["agents"]], [("alpha", "done")])

    def test_the_ledger_is_closed_afterwards(self):
        self.run_live(_FakeAnthropic(children=("alpha",)))
        self.assertIsNone(spend_ledger.get("req-29"))

    def test_two_requests_running_at_once_keep_separate_budgets(self):
        outputs = {}

        def go(request_id):
            outputs[request_id] = self.run_live(_FakeAnthropic(), request_id=request_id)

        fake = _FakeAnthropic()
        with patch.object(anthropic_client, "_client", return_value=fake):
            threads = [
                threading.Thread(target=lambda r=r: orchestrator.run({
                    "messages": [{"role": "user", "content": "root"}], "user_id": "u1", "conversation_id": "",
                    "organization_id": "org-a", "request_id": r,
                }))
                for r in ("req-a", "req-b")
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=60)
        self.assertEqual(sorted(d["requestId"] for d in self.saved), ["req-a", "req-b"])
        for document in self.saved:
            mine = [r for r in self.rows if r["request_id"] == document["requestId"]]
            self.assertEqual(len(document["calls"]), len(mine))
            self.assertAlmostEqual(document["budget"]["spentCostUsd"], sum(r["cost_usd"] for r in mine))


class ExhaustedBudgetTests(_Live):
    limits = {"max_model_calls": 6}

    def test_spending_stops_and_every_unfinished_task_is_reported(self):
        fake = _FakeAnthropic(children=("alpha", "beta", "gamma"))
        text, events = self.run_live(fake)
        record = self.saved[0]
        self.assertLessEqual(len(fake.sent), 6)
        self.assertLessEqual(record["budget"]["modelCalls"], 6)
        self.assertEqual(record["status"], "budget_exceeded")
        failed = [t for t in record["tasks"] if t["parentTaskId"] and t["status"] == "failed"]
        self.assertTrue(failed)
        self.assertEqual({t["failureReason"] for t in failed}, {"budget_exhausted"})
        self.assertIn("(spending or call limit reached)", text)
        for task in failed:
            self.assertIn(task["agentRole"], text)  # named, never silently dropped
        reasons = {e.get("reason") for e in events if e["type"] == "agent_progress" and e["status"] == "failed"}
        self.assertEqual(reasons, {"budget_exceeded"})
        self.assertTrue([e for e in events if e["type"] == "agent_budget"][-1]["exceeded"])


class TooSmallToStartTests(_Live):
    limits = {"max_cost_usd": 0.01}

    def test_nothing_is_sent_to_the_model_when_even_planning_does_not_fit(self):
        # A configured limit this low is enforced as written.
        fake = _FakeAnthropic()
        text, events = self.run_live(fake)
        self.assertEqual(fake.sent, [])
        self.assertIn("reached its spending or call limit", text)
        self.assertTrue([e for e in events if e["type"] == "agent_budget"][-1]["exceeded"])


class WalletAuthorizationTests(_Live):
    def test_a_wallet_too_small_to_delegate_answers_without_delegating(self):
        reply = {"messages": [{"type": "message", "role": "assistant", "content": [
            {"type": "output_text", "text": "single agent"}]}], "tools_used": []}
        fake = _FakeAnthropic()
        with patch.object(orchestrator.dynamic_runner, "run") as engine, patch(
            "app.agent.orchestrator.get_graph"
        ) as graph:
            graph.return_value.invoke.return_value = reply
            text, events = self.run_live(fake, spend_authorizer=lambda limit: 0.05)
        engine.assert_not_called()
        self.assertEqual(text, "single agent")
        self.assertIn({"type": "agent_stage", "stage": "restricted_fallback"}, events)
        self.assertNotIn("send_email", graph.return_value.invoke.call_args.args[0]["allowed_tools"])
        self.assertNotIn("plan_dynamic_delegation", fake.sent)  # nothing was spent on planning

    def test_the_wallet_hold_caps_the_cost_limit(self):
        asked = []
        self.run_live(_FakeAnthropic(children=("alpha",)), spend_authorizer=lambda limit: asked.append(limit) or 0.9)
        self.assertEqual(asked, [org_limits.resolve("org-a").max_cost_usd])
        self.assertEqual(self.saved[0]["budget"]["limits"]["maxCostUsd"], 0.9)

    def test_the_wallet_can_never_raise_the_configured_limit(self):
        self.run_live(_FakeAnthropic(children=("alpha",)), spend_authorizer=lambda limit: 10_000.0)
        self.assertEqual(
            self.saved[0]["budget"]["limits"]["maxCostUsd"], org_limits.resolve("org-a").max_cost_usd
        )

    def test_without_a_confirmed_hold_nothing_is_delegated_and_tools_stay_restricted(self):
        def refuse(limit):
            raise requests.ConnectionError("billing unreachable")

        info, states = {}, []

        def invoke(state):
            states.append(state)
            return {"messages": [{"type": "message", "role": "assistant", "content": [
                {"type": "output_text", "text": "restricted"}]}], "tools_used": []}

        with patch.object(orchestrator.dynamic_runner, "run") as engine, patch(
            "app.agent.orchestrator.get_graph"
        ) as graph:
            graph.return_value.invoke.side_effect = invoke
            text, events = self.run_live(_FakeAnthropic(), spend_authorizer=refuse, delegation_info=info)
        engine.assert_not_called()
        self.assertEqual(text, "restricted")
        self.assertNotIn("send_email", states[0]["allowed_tools"])
        self.assertNotIn("send_whatsapp_message", states[0]["allowed_tools"])
        self.assertNotIn("integration_execute", states[0]["allowed_tools"])
        self.assertTrue(states[0]["agent_instance_id"].startswith("dyn-review-"))
        self.assertNotIn("spend_authorizer", states[0])
        self.assertNotIn("delegation_info", states[0])

    def test_an_organization_that_has_not_opted_in_is_never_asked_for_a_larger_hold(self):
        asked, plain = [], {"messages": [{"type": "message", "role": "assistant", "content": [
            {"type": "output_text", "text": "normal"}]}], "tools_used": []}
        with patch.object(org_limits, "is_org_enabled", return_value=False), patch(
            "app.agent.orchestrator.get_graph"
        ) as graph:
            graph.return_value.invoke.return_value = plain
            text, _ = self.run_live(_FakeAnthropic(), spend_authorizer=asked.append, allowed_tools=None)
        self.assertEqual((asked, text), ([], "normal"))
        state = graph.return_value.invoke.call_args.args[0]
        self.assertNotIn("agent_instance_id", state)  # the normal path, unrestricted

    def test_an_engine_that_returns_no_agents_does_not_widen_tools(self):
        with patch.object(orchestrator.dynamic_runner, "run", return_value={"agents": []}), patch(
            "app.agent.orchestrator.get_graph"
        ) as graph:
            graph.return_value.invoke.return_value = {"messages": [], "tools_used": []}
            self.run_live(_FakeAnthropic())
        state = graph.return_value.invoke.call_args_list[0].args[0]
        self.assertNotIn("send_email", state["allowed_tools"])


class FeatureOffTests(_Live):
    def test_with_the_feature_off_no_ledger_authorizer_or_extra_call_exists(self):
        asked, opened = [], []
        reply = {"messages": [{"type": "message", "role": "assistant", "content": [
            {"type": "output_text", "text": "normal"}]}], "tools_used": []}

        def invoke(state):
            opened.append(spend_ledger.get(state["request_id"]))
            return reply

        fake = _FakeAnthropic()
        with patch.object(orchestrator.dynamic_runner, "ENABLED", False), patch(
            "app.agent.orchestrator.get_graph"
        ) as graph:
            graph.return_value.invoke.side_effect = invoke
            text, events = self.run_live(fake, spend_authorizer=asked.append, delegation_info={})
        self.assertEqual(text, "normal")
        self.assertEqual((asked, opened, self.saved), ([], [None], []))
        # Only the pre-existing reflection and suggestion calls.
        self.assertEqual(fake.sent, ["critique_response", "suggest_follow_ups"])
        self.assertFalse([e for e in events if e["type"].startswith("agent_")])


class ModelCallTests(unittest.TestCase):
    """app.agent.anthropic_client.call against a fake SDK."""

    def setUp(self):
        self.rows = []
        for p in (
            patch.object(anthropic_client, "_resolve_api_key", return_value="test-key"),
            patch("app.observability.execution_store.record_llm_execution", side_effect=lambda **r: self.rows.append(r)),
            patch("app.observability.tracing.langfuse_config.record_llm_generation", return_value=(None, None)),
            patch.object(anthropic_client.time, "sleep"),
        ):
            p.start()
            self.addCleanup(p.stop)

    def _call(self, fake, ledger=None, **kwargs):
        with patch.object(anthropic_client, "_client", return_value=fake):
            args = dict(request_id="r29", tools=[], agent_instance_id="dyn-abc", **kwargs)
            if ledger is None:
                return anthropic_client.call([{"role": "user", "content": "hi"}], **args)
            with spend_ledger.execution("r29", lambda: ledger):
                return anthropic_client.call([{"role": "user", "content": "hi"}], **args)

    def test_a_rate_limited_call_is_retried_and_counted_each_time_but_billed_once(self):
        fake = _FakeAnthropic(fail={"planner_loop": [_status_error(429), _status_error(429)]})
        ledger = _ledger()
        self._call(fake, ledger)
        self.assertEqual(len(fake.sent), 3)
        self.assertEqual(ledger.model_calls, 3)
        self.assertEqual(ledger.records[0]["retries"], 2)
        self.assertEqual(len(self.rows), 1)  # one billed row however many attempts
        self.assertEqual(ledger.spent_tokens, 300)

    def test_a_retry_is_refused_when_no_model_call_is_left(self):
        fake = _FakeAnthropic(fail={"planner_loop": [_status_error(429), _status_error(429)]})
        with self.assertRaises(BudgetExhaustedError):
            self._call(fake, _ledger(max_model_calls=1))
        self.assertEqual(len(fake.sent), 1)

    def test_a_model_timeout_keeps_the_whole_hold_counted_but_bills_nothing(self):
        # Every attempt times out: a timeout is retried here, not inside the SDK.
        fake = _FakeAnthropic(fail={"planner_loop": [_timeout_error() for _ in range(3)]})
        ledger = _ledger()
        with self.assertRaises(anthropic.APITimeoutError):
            self._call(fake, ledger)
        self.assertGreater(ledger.spent_cost, 0)
        self.assertTrue(ledger.records[0]["costIsUpperBound"])
        self.assertEqual((self.rows[0]["success"], self.rows[0]["input_tokens"]), (False, 0))

    def test_a_refused_call_never_reaches_the_provider_or_the_bill(self):
        fake = _FakeAnthropic()
        with self.assertRaises(BudgetExhaustedError):
            self._call(fake, _ledger(max_cost_usd=0.000001))
        self.assertEqual((fake.sent, self.rows), ([], []))

    def _cancelled(self, ledger):
        cancel = threading.Event()
        snapshot = SimpleNamespace(usage=SimpleNamespace(input_tokens=321, output_tokens=2))
        fake = SimpleNamespace(messages=SimpleNamespace(stream=lambda **k: _Stream(
            None, events=[SimpleNamespace(type="ping")], snapshot=snapshot, on_iterate=cancel.set
        )))
        fake.with_options = lambda **_: fake
        self._call(fake, ledger, cancel_event=cancel)
        return self.rows[-1]

    def test_a_cancelled_delegated_stream_records_what_the_provider_reported(self):
        ledger = _ledger()
        row = self._cancelled(ledger)
        self.assertEqual(row["input_tokens"], 321)
        self.assertTrue(ledger.records[0]["costIsUpperBound"])

    def test_a_cancelled_normal_chat_stream_is_recorded_as_before(self):
        row = self._cancelled(None)
        self.assertEqual((row["input_tokens"], row["output_tokens"]), (0, 0))


class StreamContractAdditionTests(unittest.TestCase):
    def test_a_budget_event_carries_counts_only(self):
        out = stream_events.to_client_event({
            "type": "budget", "percent_used": 40, "tokens_used": 5, "token_limit": 10, "model_calls": 1,
            "model_call_limit": 2, "input_tokens": 3, "output_tokens": 2, "elapsed_ms": 9, "exceeded": False,
            "cost_usd": 1.23, "spentCostUsd": 1.23, "secret": "x",
        })
        self.assertEqual(
            sorted(out),
            ["elapsed_ms", "exceeded", "input_tokens", "model_call_limit", "model_calls", "output_tokens",
             "percent_used", "token_limit", "tokens_used", "type"],
        )

    def test_a_failure_reason_is_one_of_a_fixed_set(self):
        base = {"type": "agent_progress", "agent": "a", "agent_id": "dyn-abc", "status": "failed"}
        self.assertEqual(stream_events.to_client_event({**base, "reason": "budget_exhausted"})["reason"], "budget_exceeded")
        for hidden in ("provider_error", "PRIVATE ERROR TEXT", None, ["x"]):
            self.assertNotIn("reason", stream_events.to_client_event({**base, "reason": hidden}))

    def test_the_final_report_is_rebuilt_from_safe_fields(self):
        out = stream_events.to_client_event({"type": "execution_report", "agents": [
            {"agent_id": "dyn-abc", "agent": "sk-ant-abcdefghijklmnopqrstuvwxyz012345", "status": "failed",
             "reason": "budget_exhausted", "result": "PRIVATE", "attempt": 1},
            {"agent_id": "not an id", "agent": "b", "status": "done"},
            "junk",
        ]})
        self.assertEqual(len(out["agents"]), 1)
        wire = json.dumps(out)
        self.assertNotIn("PRIVATE", wire)
        self.assertNotIn("sk-ant", wire)


class _Response:
    def __init__(self, status=200, body=None):
        self.status_code, self._body = status, body or {}

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError("bad", response=self)

    def json(self):
        return self._body


class BillingBridgeTests(unittest.TestCase):
    def setUp(self):
        for p in (
            patch.object(billing_client, "mint_service_token", return_value="t"),
            patch.object(billing_client.time, "sleep"),
        ):
            p.start()
            self.addCleanup(p.stop)

    def test_settle_is_repeated_only_when_the_request_did_not_get_through(self):
        with patch.object(billing_client.requests, "post", side_effect=[
            requests.ConnectionError(), requests.Timeout(), _Response(body={"creditsCharged": 1}),
        ]) as post:
            self.assertEqual(billing_client.settle("org", "u", "r"), {"creditsCharged": 1})
        self.assertEqual({c.kwargs["json"]["requestId"] for c in post.call_args_list}, {"r"})
        self.assertEqual(post.call_count, 3)

    def test_settle_gives_up_after_its_attempts_without_raising(self):
        with patch.object(billing_client.requests, "post", side_effect=requests.ConnectionError()) as post:
            self.assertIsNone(billing_client.settle("org", "u", "r"))
        self.assertEqual(post.call_count, 3)

    def test_settle_is_not_repeated_after_an_error_response(self):
        with patch.object(billing_client.requests, "post", return_value=_Response(500)) as post:
            self.assertIsNone(billing_client.settle("org", "u", "r"))
        self.assertEqual(post.call_count, 1)

    def test_the_execution_budget_fails_closed_and_is_never_raised(self):
        for response in (_Response(404), _Response(body={}), _Response(body={"affordableProviderCostUsd": -1}),
                         _Response(body={"affordableProviderCostUsd": True})):
            with patch.object(billing_client.requests, "post", return_value=response):
                with self.assertRaises(Exception):
                    billing_client.reserve_execution_budget("org", "u", "r", 2.0)
        rates = billing_client.configured_model_rates()
        with patch.object(billing_client.requests, "post", return_value=_Response(
            body={"affordableProviderCostUsd": 99, "rates": rates}
        )) as post:
            self.assertEqual(billing_client.reserve_execution_budget("org", "u", "r", 2.0), 2.0)
        sent = post.call_args.kwargs["json"]
        self.assertEqual((sent["requestId"], sent["maxProviderCostUsd"]), ("r", 2.0))
        # No price is ever sent: only which models will be called.
        self.assertEqual(set(sent), {"requestId", "maxProviderCostUsd", "models"})
        self.assertEqual(sent["models"], [r["model"] for r in rates])

    def test_no_organization_means_no_wallet_cap(self):
        self.assertIsNone(billing_client.reserve_execution_budget(None, "u", "r", 2.0))


class ChatRouteBillingTests(unittest.TestCase):
    """The real chat routes with the agent and billing faked: each turn ends in
    exactly one settle or one release."""

    def setUp(self):
        self.calls = []
        persona = SimpleNamespace(system_prompt=None, allowed_tools=None, model_tier=None)
        settled = threading.Event()
        self.settled = settled

        def settle(*args):
            self.calls.append("settle")
            settled.set()

        for p in (
            patch.object(chat_route.billing_client, "reserve", return_value={}),
            patch.object(chat_route.billing_client, "settle", side_effect=settle),
            patch.object(chat_route.billing_client, "release", side_effect=lambda *a: self.calls.append("release")),
            patch.object(chat_route, "resolve_persona", return_value=persona),
            patch.object(chat_route, "_build_messages", return_value=[{"role": "user", "content": "q"}]),
            patch.object(chat_route, "_system_prompt_with_memory", return_value=None),
            patch.object(chat_route, "_with_attachments", return_value=None),
            patch.object(chat_route, "_extract_memory_in_background"),
        ):
            p.start()
            self.addCleanup(p.stop)

    def _payload(self):
        return SimpleNamespace(user_id="u1", conversation_id="c1", message="q", agent_id=None, attachment_ids=[], page_context=None)

    def _stream(self, agent):
        with patch.object(chat_route, "run_agent", side_effect=agent):
            response = chat_route.chat_stream(self._payload(), {"sub": "u1", "organizationId": "org"})

            async def drain():
                return [chunk async for chunk in response.body_iterator]

            return "".join(asyncio.run(drain()))

    def _fails(self, metered_calls):
        def agent(state):
            if metered_calls is not None:
                state["delegation_info"]["metered_calls"] = metered_calls
            raise RuntimeError("boom")

        return agent

    def test_a_failed_turn_releases_as_before(self):
        self.assertIn('"error"', self._stream(self._fails(None)))
        self.assertEqual(self.calls, ["release"])

    def test_a_failed_delegated_turn_with_model_calls_is_settled_not_released(self):
        self._stream(self._fails(4))
        self.assertEqual(self.calls, ["settle"])

    def test_a_failure_after_settlement_started_never_releases_as_well(self):
        good = {"messages": [], "tools_used": []}
        with patch.object(chat_route, "final_text", side_effect=RuntimeError("late")):
            self.assertIn('"error"', self._stream(lambda state: good))
        self.assertTrue(self.settled.wait(5))
        self.assertEqual(self.calls, ["settle"])

    def test_the_non_streaming_route_closes_a_failed_turn_once(self):
        with patch.object(chat_route, "run_agent", side_effect=self._fails(2)):
            with self.assertRaises(RuntimeError):
                chat_route.chat(self._payload(), {"sub": "u1", "organizationId": "org"})
        self.assertEqual(self.calls, ["settle"])

    def test_a_failure_before_the_agent_runs_releases_the_hold(self):
        with patch.object(chat_route, "resolve_persona", side_effect=RuntimeError("db")):
            with self.assertRaises(RuntimeError):
                chat_route.chat_stream(self._payload(), {"sub": "u1", "organizationId": "org"})
        self.assertEqual(self.calls, ["release"])


class ExecutionStatusTests(unittest.TestCase):
    def _status(self, statuses, *, denied=False, cancelled=False):
        ledger = _ledger()
        if denied:
            ledger.denials.append({"limit": "cost"})
        result = None if statuses is None else {"agents": [SimpleNamespace(status=s) for s in statuses]}
        return execution_report.overall_status(result, ledger, cancelled=cancelled)

    def test_a_run_is_only_completed_when_every_task_is(self):
        self.assertEqual(self._status(["done", "done"]), "completed")
        self.assertEqual(self._status(["done", "failed"]), "partial")
        self.assertEqual(self._status(["partial"]), "partial")
        self.assertEqual(self._status(["failed"]), "failed")
        self.assertEqual(self._status(None), "failed")
        self.assertEqual(self._status(["done"], denied=True), "budget_exceeded")
        self.assertEqual(self._status(["done"], cancelled=True), "cancelled")

    def test_a_failed_write_never_raises(self):
        with patch.object(execution_report, "get_db", side_effect=RuntimeError("down")):
            execution_report.save({"requestId": "r", "organizationId": "o"})

    def test_the_write_is_scoped_to_the_organization(self):
        db = MagicMock()
        with patch.object(execution_report, "get_db", return_value=db):
            execution_report.save({"requestId": "r", "organizationId": "o"})
        query = db.delegated_executions.update_one.call_args.args[0]
        self.assertEqual(query, {"requestId": "r", "organizationId": "o"})


class StagingHarnessSafetyTests(unittest.TestCase):
    """scripts/staging_validation.py refuses to spend unless told to."""

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
        import staging_validation

        cls.staging = staging_validation

    def _args(self, **over):
        values = dict(simulate=False, preflight=False, confirm_spend=True, max_total_usd=1.0, organization_id="org")
        values.update(over)
        return SimpleNamespace(**values)

    def _refused(self, args, environ):
        with self.assertRaises(self.staging.ConfigurationError):
            self.staging.check_permission_to_spend(args, environ)

    def test_a_paid_run_needs_both_opt_ins_a_cap_and_an_organization(self):
        allowed = {"HAIVE_STAGING_VALIDATION": "1"}
        self.staging.check_permission_to_spend(self._args(), allowed)
        self._refused(self._args(), {})
        for missing in ({"confirm_spend": False}, {"max_total_usd": None}, {"max_total_usd": 0.0},
                        {"organization_id": None}):
            self._refused(self._args(**missing), allowed)

    def test_production_is_refused_in_every_mode(self):
        for mode in ({}, {"simulate": True}, {"preflight": True}):
            self._refused(self._args(**mode), {"HAIVE_STAGING_VALIDATION": "1", "NODE_ENV": "Production"})

    def test_only_read_only_tools_are_accepted(self):
        self.assertEqual(self.staging.read_only_tools(""), [])
        self.assertEqual(self.staging.read_only_tools("crm_deal"), ["crm_deal"])
        for name in ("send_email", "zapier", "crm_contact", "remember", "unknown"):
            with self.assertRaises(self.staging.ConfigurationError):
                self.staging.read_only_tools(name)


class PerAgentLimitSettingTests(unittest.TestCase):
    def _resolve(self, overrides, platform=0.0):
        with patch.object(org_limits, "_resolve_overrides", return_value=overrides), patch.object(
            org_limits.limits, "MAX_COST_PER_AGENT_USD", platform
        ), patch.object(org_limits.limits, "MAX_COST_USD", 2.0):
            return org_limits.resolve("org").max_cost_per_agent_usd

    def test_an_organization_can_only_tighten_it(self):
        self.assertIsNone(self._resolve({}))
        self.assertEqual(self._resolve({"maxCostPerAgentUsd": 0.5}), 0.5)
        self.assertEqual(self._resolve({}, platform=0.4), 0.4)
        self.assertEqual(self._resolve({"maxCostPerAgentUsd": 1.5}, platform=0.4), 0.4)
        self.assertEqual(self._resolve({"maxCostUsd": 0.3}, platform=0.4), 0.3)
        self.assertIsNone(self._resolve({"maxCostPerAgentUsd": float("nan")}))


if __name__ == "__main__":
    unittest.main()
