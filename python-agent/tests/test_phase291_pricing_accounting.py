"""Phase 2.9.1: model-specific provider pricing, and that every attributable
model call of a delegated request is counted once against its limits.

The model is faked. The retry tests use the real Anthropic SDK over a mock HTTP
transport, so they count the requests it would really send; none leaves the
machine. Nothing here shows what real Claude does or what it really bills.

    .venv/Scripts/python.exe -m pytest tests/test_phase291_pricing_accounting.py
"""

import os
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import anthropic
import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent import anthropic_client, orchestrator  # noqa: E402
from app.agent.dynamic import org_limits, spend_ledger  # noqa: E402
from app.agent.dynamic.usage_limiter import BudgetExhaustedError  # noqa: E402
from app.billing import client as billing_client  # noqa: E402
from app.config import settings  # noqa: E402
from app.observability import cost, execution_store, tracing  # noqa: E402
from app.observability.cost import estimate_cost, has_verified_price, settlement_fallback_cost  # noqa: E402
from tests.test_dynamic_agents_phase29 import (  # noqa: E402
    _FakeAnthropic,
    _Live,
    _ledger,
    _status_error,
    _timeout_error,
)

SONNET = "claude-sonnet-4-6"
HAIKU = "claude-haiku-4-5-20251001"
MILLION = 1_000_000


def _price(model, **usage):
    values = {"input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
    values.update(usage)
    return estimate_cost(
        values["input_tokens"], values["output_tokens"], "anthropic", model,
        values["cache_creation_input_tokens"], values["cache_read_input_tokens"],
    )


class ModelPricingTests(unittest.TestCase):
    """https://platform.claude.com/docs/en/about-claude/pricing, 2026-11-30."""

    def _assert_rates(self, model, input_rate, output_rate, write_rate, read_rate):
        for key, expected in (
            ("input_tokens", input_rate), ("output_tokens", output_rate),
            ("cache_creation_input_tokens", write_rate), ("cache_read_input_tokens", read_rate),
        ):
            with self.subTest(model=model, tokens=key):
                self.assertAlmostEqual(_price(model, **{key: MILLION}), expected)

    def test_sonnet_4_6(self):
        self._assert_rates(SONNET, 3.0, 15.0, 3.75, 0.30)

    def test_haiku_4_5_with_and_without_its_snapshot_date(self):
        self._assert_rates(HAIKU, 1.0, 5.0, 1.25, 0.10)
        self._assert_rates("claude-haiku-4-5", 1.0, 5.0, 1.25, 0.10)

    def test_the_four_kinds_of_token_add_up(self):
        total = _price(
            HAIKU, input_tokens=2000, output_tokens=1000, cache_creation_input_tokens=4000,
            cache_read_input_tokens=10000,
        )
        self.assertAlmostEqual(total, 0.002 + 0.005 + 0.005 + 0.001)

    def test_haiku_is_never_priced_as_sonnet(self):
        self.assertAlmostEqual(_price(SONNET, input_tokens=MILLION) / _price(HAIKU, input_tokens=MILLION), 3.0)

    def test_the_budget_holds_each_call_at_its_own_models_rates(self):
        self.assertAlmostEqual(
            spend_ledger.worst_case_cost(SONNET, 1000, 500), 3 * spend_ledger.worst_case_cost(HAIKU, 1000, 500)
        )

    def test_the_backend_is_told_each_configured_models_own_rates(self):
        with patch.object(settings, "anthropic_model", SONNET), patch.object(
            settings, "anthropic_routing_model", HAIKU
        ):
            rates = billing_client.configured_model_rates()
        self.assertEqual(
            [(r["model"], r["inputCostPerMTokUsd"], r["outputCostPerMTokUsd"]) for r in rates],
            [(SONNET, 3.0, 15.0), (HAIKU, 1.0, 5.0)],
        )


class MissingPricingTests(unittest.TestCase):
    def test_an_unlisted_model_keeps_the_family_fallback_and_says_so(self):
        cost._warn_unverified.cache_clear()
        with self.assertLogs("app.observability.cost", "WARNING") as logs:
            self.assertAlmostEqual(_price("claude-mystery-1", input_tokens=MILLION), 3.0)  # Sonnet, as before
            self.assertAlmostEqual(_price("claude-mystery-1", input_tokens=MILLION), 3.0)
        self.assertEqual(len(logs.output), 1)  # once per model
        self.assertFalse(has_verified_price("claude-mystery-1"))

    def test_a_family_guess_is_not_a_verified_price(self):
        for model in ("claude-haiku-9", "claude-sonnet-4-60", "claude-opus-test", ""):
            with self.subTest(model=model):
                self.assertFalse(has_verified_price(model))
        self.assertTrue(has_verified_price(SONNET))
        self.assertTrue(has_verified_price(HAIKU))

    def test_an_environment_override_covers_its_family_only(self):
        with patch.dict(os.environ, {"ANTHROPIC_HAIKU_INPUT_COST_PER_MTOK": "2"}):
            self.assertAlmostEqual(_price(HAIKU, input_tokens=MILLION), 2.0)
            self.assertAlmostEqual(_price(SONNET, input_tokens=MILLION), 3.0)
            self.assertFalse(has_verified_price(HAIKU))

    def test_an_unknown_provider_still_has_no_price(self):
        self.assertIsNone(estimate_cost(10, 10, "other", "x"))


class CustomerChargeBasisTests(unittest.TestCase):
    """Correcting the provider price must not change what a customer is charged
    when no ProviderPricing row matches."""

    def test_haiku_keeps_the_earlier_rate_for_charging_cache_tokens_included(self):
        self.assertAlmostEqual(
            settlement_fallback_cost(MILLION, MILLION, "anthropic", HAIKU, MILLION, MILLION),
            0.80 + 4.0 + 1.0 + 0.08,
        )

    def test_where_the_two_never_differed_there_is_no_second_figure(self):
        for provider, model in (("anthropic", SONNET), ("anthropic", "claude-opus-x"), ("groq", "llama")):
            with self.subTest(model=model):
                self.assertIsNone(settlement_fallback_cost(100, 100, provider, model))

    def test_an_override_applies_to_both_as_it_always_did(self):
        overrides = {"ANTHROPIC_HAIKU_INPUT_COST_PER_MTOK": "2", "ANTHROPIC_HAIKU_OUTPUT_COST_PER_MTOK": "9"}
        with patch.dict(os.environ, overrides):
            self.assertAlmostEqual(
                settlement_fallback_cost(500, 500, "anthropic", HAIKU), estimate_cost(500, 500, "anthropic", HAIKU)
            )

    def _stored(self, model):
        database = MagicMock()
        with patch.object(execution_store, "get_db", return_value=database), patch.object(
            tracing.langfuse_config, "record_llm_generation", return_value=(None, None)
        ):
            with tracing.traced_llm_call("t", model=model) as usage:
                usage.update(input_tokens=MILLION, output_tokens=0)
        return database.agent_executions.insert_one.call_args.args[0]

    def test_the_stored_row_keeps_provider_cost_and_charge_basis_apart(self):
        row = self._stored(HAIKU)
        self.assertEqual((row["costUsd"], row["settlementCostUsd"]), (1.0, 0.8))

    def test_other_models_rows_are_written_as_before(self):
        row = self._stored(SONNET)
        self.assertEqual(row["costUsd"], 3.0)
        self.assertNotIn("settlementCostUsd", row)


class _Classifying(_FakeAnthropic):
    """Also answers the real routing call, with prompt-cache usage."""

    def create(self, **kwargs):
        if kwargs["tool_choice"]["name"] != "plan_execution":
            return super().create(**kwargs)
        response = self._response(
            "plan_execution",
            SimpleNamespace(type="tool_use", input={"mode": "delegate", "reasoning": "", "assignments": []}),
        )
        response.usage = SimpleNamespace(
            input_tokens=400, output_tokens=60, cache_creation_input_tokens=900, cache_read_input_tokens=70
        )
        return response


def _row_tokens(row):
    return sum(
        row[k] for k in
        ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
    )


class ClassificationAccountingTests(_Live):
    def setUp(self):
        super().setUp()
        p = patch("app.agent.orchestrator.trivial_router.trivial_plan", return_value=None)
        p.start()
        self.addCleanup(p.stop)

    def test_every_call_of_the_request_is_in_the_ledger_once_classification_included(self):
        info: dict = {}
        _, events = self.run_live(_Classifying(), delegation_info=info)
        record = self.saved[0]
        budget = record["budget"]
        self.assertEqual([c["phase"] for c in record["calls"]].count("classifier"), 1)
        self.assertEqual(record["calls"][0]["phase"], "classifier")
        self.assertEqual((len(record["calls"]), budget["modelCalls"]), (len(self.rows), len(self.rows)))
        self.assertAlmostEqual(budget["spentCostUsd"], sum(r["cost_usd"] for r in self.rows))
        self.assertEqual(budget["spentTokens"], sum(_row_tokens(r) for r in self.rows))
        self.assertAlmostEqual(
            budget["spentCostUsd"], sum(p["costUsd"] for p in budget["byPhase"].values())
        )
        self.assertEqual((budget["priorTokens"], budget["priorCostUsd"]), (0, 0.0))  # not counted twice
        self.assertEqual(info["metered_calls"], len(self.rows) - 1)
        last = [e for e in events if e["type"] == "agent_budget"][-1]
        # In plus out is the total, cache reads and writes on the input side.
        self.assertEqual(last["input_tokens"] + last["output_tokens"], last["tokens_used"])
        self.assertEqual(last["model_calls"], len(self.rows))

    def test_a_turn_that_never_delegates_is_billed_and_recorded_as_before(self):
        info: dict = {}
        reply = {"messages": [{"type": "message", "role": "assistant", "content": [
            {"type": "output_text", "text": "normal"}]}], "tools_used": []}
        with patch.object(org_limits, "is_org_enabled", return_value=False), patch.object(
            orchestrator.dynamic_runner.org_limits, "is_org_enabled", return_value=False
        ), patch("app.agent.orchestrator.get_graph") as graph:
            graph.return_value.invoke.return_value = reply
            text, _ = self.run_live(_Classifying(), delegation_info=info)
        self.assertEqual(text, "normal")
        # No metered call: a later failure releases the hold, as it did before.
        self.assertEqual((info["metered_calls"], self.saved), (0, []))


class ClassificationLimitTests(unittest.TestCase):
    USAGE = {"input_tokens": 1000, "output_tokens": 100, "cache_creation_input_tokens": 50}

    def _adopt(self, **limits):
        seeded = MagicMock(return_value=(10_000, 5.0))
        ledger = _ledger(prior_usage=seeded, **limits)
        ledger.adopt_prior_call(HAIKU, self.USAGE, started_at=1.0, completed_at=2.0)
        return ledger, seeded

    def test_it_uses_up_cost_tokens_and_a_model_call(self):
        ledger, seeded = self._adopt()
        self.assertEqual((ledger.spent_tokens, ledger.model_calls), (1150, 1))
        self.assertAlmostEqual(
            ledger.spent_cost, _price(HAIKU, input_tokens=1000, output_tokens=100, cache_creation_input_tokens=50)
        )
        ledger.authorize(spend_ledger.PLANNER, None, HAIKU, 10, 10)
        seeded.assert_not_called()  # the stored row isn't added again
        self.assertEqual(ledger.delegated_records(), [])

    def test_when_it_took_the_last_of_a_limit_nothing_more_is_sent(self):
        for limits in ({"max_model_calls": 1}, {"max_tokens": 1000}, {"max_cost_usd": 0.0001}):
            with self.subTest(**limits):
                ledger, _ = self._adopt(**limits)
                with self.assertRaises(BudgetExhaustedError):
                    ledger.authorize(spend_ledger.PLANNER, None, HAIKU, 10, 10)
                self.assertTrue(ledger.exhausted())

    def test_a_call_that_failed_to_answer_still_reports_its_usage(self):
        response = SimpleNamespace(
            content=[], usage=SimpleNamespace(input_tokens=7, output_tokens=3), stop_reason="end_turn"
        )
        fake = SimpleNamespace(messages=SimpleNamespace(create=lambda **_: response))
        got: dict = {}
        with patch.object(anthropic_client, "_resolve_api_key", return_value="k"), patch.object(
            anthropic_client, "_client", return_value=fake
        ), patch.object(execution_store, "record_llm_execution"), patch.object(
            tracing.langfuse_config, "record_llm_generation", return_value=(None, None)
        ):
            with self.assertRaises(ValueError):
                anthropic_client.classify_request([{"role": "user", "content": "q"}], on_usage=got.update)
        self.assertEqual((got["usage"]["input_tokens"], got["usage"]["output_tokens"]), (7, 3))


class _Counting:
    """The real SDK client over a transport that answers `status` every time."""

    def __init__(self, status):
        self.requests = 0

        def handle(request):
            self.requests += 1
            kind = "invalid_request_error" if status == 400 else "api_error"
            return httpx.Response(status, json={"type": "error", "error": {"type": kind, "message": "x"}})

        self.client = anthropic.Anthropic(
            api_key="test-key", base_url="http://api.invalid",
            http_client=httpx.Client(transport=httpx.MockTransport(handle)),
        )


class HiddenSdkRetryTests(unittest.TestCase):
    def setUp(self):
        for p in (
            patch.object(anthropic_client, "_resolve_api_key", return_value="test-key"),
            patch.object(execution_store, "record_llm_execution"),
            patch.object(tracing.langfuse_config, "record_llm_generation", return_value=(None, None)),
            patch.object(time, "sleep"),  # the SDK's backoff and this app's
        ):
            p.start()
            self.addCleanup(p.stop)

    def _send(self, status, call, ledger=None):
        server = _Counting(status)
        with patch.object(anthropic_client, "_client", return_value=server.client):
            with self.assertRaises(anthropic.APIStatusError):
                if ledger is None:
                    call()
                else:
                    with spend_ledger.execution("r291", lambda: ledger):
                        call()
        return server.requests

    @staticmethod
    def _planner_round():
        anthropic_client.call([{"role": "user", "content": "q"}], tools=[], request_id="r291",
                              agent_instance_id="dyn-a")

    @staticmethod
    def _planner():
        anthropic_client.plan_dynamic_delegation("task", request_id="r291", available_tools=[])

    def test_under_limits_every_request_sent_is_one_the_ledger_counted(self):
        for name, call in (("streaming", self._planner_round), ("one-shot", self._planner)):
            for status in (429, 500, 529):
                with self.subTest(call=name, status=status):
                    ledger = _ledger()
                    sent = self._send(status, call, ledger)
                    self.assertEqual((sent, ledger.model_calls), (3, 3))  # not 9
                    self.assertEqual(ledger.spent_cost, 0.0)  # refused by status: nothing billed

    def test_the_model_call_limit_bounds_the_requests_actually_sent(self):
        for name, call in (("streaming", self._planner_round), ("one-shot", self._planner)):
            with self.subTest(call=name):
                ledger = _ledger(max_model_calls=2)
                server = _Counting(429)
                with patch.object(anthropic_client, "_client", return_value=server.client):
                    with spend_ledger.execution("r291", lambda: ledger):
                        with self.assertRaises(BudgetExhaustedError):
                            call()
                self.assertEqual(server.requests, 2)
                self.assertEqual((ledger.records[0]["outcome"], ledger.spent_cost), ("rejected", 0.0))

    def test_a_request_that_is_wrong_is_not_repeated(self):
        self.assertEqual(self._send(400, self._planner, _ledger()), 1)

    def test_without_limits_the_sdk_client_behaves_as_before(self):
        # One-shot calls: the SDK's own 1 + 2. Streaming: the app's 3 around those.
        self.assertEqual(self._send(429, self._planner), 3)
        self.assertEqual(self._send(429, self._planner_round), 9)


class RetryAccountingTests(unittest.TestCase):
    def setUp(self):
        self.rows: list[dict] = []
        for p in (
            patch.object(anthropic_client, "_resolve_api_key", return_value="test-key"),
            patch.object(execution_store, "record_llm_execution", side_effect=lambda **r: self.rows.append(r)),
            patch.object(tracing.langfuse_config, "record_llm_generation", return_value=(None, None)),
            patch.object(anthropic_client.time, "sleep"),
        ):
            p.start()
            self.addCleanup(p.stop)

    def _plan(self, fake, ledger):
        with patch.object(anthropic_client, "_client", return_value=fake):
            with spend_ledger.execution("r291", lambda: ledger):
                return anthropic_client.plan_dynamic_delegation("task", request_id="r291", available_tools=[])

    def test_an_attempt_that_may_have_been_billed_stays_counted_after_a_success(self):
        fake, ledger = _FakeAnthropic(fail={"plan_dynamic_delegation": [_timeout_error()]}), _ledger()
        self._plan(fake, ledger)
        record = ledger.records[0]
        self.assertEqual((record["outcome"], record["retries"], record["unconfirmedAttempts"]), ("reported", 1, 1))
        self.assertTrue(record["costIsUpperBound"])
        billed = self.rows[0]["cost_usd"]
        self.assertGreater(record["unconfirmedCostUsd"], 0)
        self.assertAlmostEqual(ledger.spent_cost, billed + record["unconfirmedCostUsd"])
        self.assertEqual(len(self.rows), 1)  # the customer's usage has the one reported call
        self.assertEqual((record["inputTokens"], record["outputTokens"]), (200, 100))  # not duplicated
        self.assertEqual(ledger.snapshot()["heldCostUsd"], 0.0)
        self.assertIn({"max_retries": 0}, fake.options)

    def test_a_refused_attempt_adds_a_call_but_no_cost(self):
        fake, ledger = _FakeAnthropic(fail={"plan_dynamic_delegation": [_status_error(529)]}), _ledger()
        self._plan(fake, ledger)
        self.assertEqual((ledger.model_calls, ledger.records[0]["unconfirmedAttempts"]), (2, 0))
        self.assertAlmostEqual(ledger.spent_cost, self.rows[0]["cost_usd"])

    def test_no_retry_after_a_timeout_unless_a_second_hold_fits(self):
        fake = _FakeAnthropic(fail={"plan_dynamic_delegation": [_timeout_error()]})
        hold_cost = self._planner_hold_cost()
        ledger = _ledger(max_cost_usd=hold_cost * 1.5)
        with self.assertRaises(BudgetExhaustedError):
            self._plan(fake, ledger)
        self.assertEqual(fake.sent, ["plan_dynamic_delegation"])
        self.assertAlmostEqual(ledger.spent_cost, hold_cost)  # counted once
        self.assertTrue(ledger.exhausted())

    def _planner_hold_cost(self):
        ledger = _ledger()
        held: list[float] = []
        original = ledger.authorize

        def spy(*args):
            hold = original(*args)
            held.append(hold.cost)
            return hold

        ledger.authorize = spy
        self._plan(_FakeAnthropic(), ledger)
        self.rows.clear()
        return held[0]

    def test_other_calls_in_flight_can_stop_a_retry_without_exhausting_the_request(self):
        cost_of_one = spend_ledger.worst_case_cost(SONNET, 1000, 500)
        ledger = _ledger(max_cost_usd=cost_of_one * 2.5)
        first = ledger.authorize(spend_ledger.AGENT, "dyn-a", SONNET, 1000, 500)
        ledger.authorize(spend_ledger.AGENT, "dyn-b", SONNET, 1000, 500)
        with self.assertRaises(BudgetExhaustedError):
            ledger.authorize_retry(first, may_have_been_billed=True)
        self.assertEqual((ledger.denials, ledger.exhausted()), ([], False))


class ConcurrentBudgetTests(unittest.TestCase):
    def test_parallel_agents_retrying_never_pass_a_limit_together(self):
        one = spend_ledger.worst_case_cost(SONNET, 1000, 500)
        ledger = _ledger(max_cost_usd=one * 7.5, max_tokens=1500 * 100, max_cost_per_agent_usd=one * 2)
        peaks: list[float] = []
        outcomes: list[str] = []
        lock = threading.Lock()

        def sample():
            with ledger._condition:
                peaks.append(ledger.spent_cost + ledger._held_cost)

        def worker(index):
            try:
                hold = ledger.authorize(spend_ledger.AGENT, f"dyn-{index}", SONNET, 1000, 500)
            except BudgetExhaustedError:
                result = "refused"
            else:
                sample()
                try:
                    ledger.authorize_retry(hold, may_have_been_billed=True)
                except BudgetExhaustedError:
                    result = "no retry"
                else:
                    result = "retried"
                sample()
                ledger.commit(hold, None, outcome="unknown")  # every worst case happens
                sample()
            with lock:
                outcomes.append(result)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(24)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)
        self.assertEqual(len(outcomes), 24)  # nobody is left waiting
        self.assertLessEqual(max(peaks), ledger.max_cost_usd + 1e-9)
        self.assertLessEqual(ledger.spent_cost, ledger.max_cost_usd + 1e-9)
        self.assertEqual((ledger._held_cost < 1e-9, ledger._held_tokens), (True, 0))
        for record in ledger.records:
            self.assertLessEqual(record["costUsd"], ledger.max_cost_per_agent_usd + 1e-9)

    def test_budget_reports_arrive_in_the_order_the_spending_happened(self):
        ledger = _ledger(max_model_calls=1000)
        seen: list[int] = []

        def report():
            tokens = ledger.public_progress()["tokens_used"]
            time.sleep(0.001 * (tokens % 3))  # a slow sender mustn't be overtaken
            seen.append(tokens)

        ledger.on_change = report

        def worker():
            hold = ledger.authorize(spend_ledger.AGENT, "dyn-a", HAIKU, 10, 10)
            ledger.commit(hold, {"input_tokens": 7, "output_tokens": 3}, outcome="reported")

        threads = [threading.Thread(target=worker) for _ in range(30)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)
        self.assertEqual(seen, sorted(seen))
        self.assertEqual(seen[-1], 300)


if __name__ == "__main__":
    unittest.main()
