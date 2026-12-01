"""Phase 2.9.1: scripts/staging_validation.py cannot reach production, run a
tool it wasn't given, or spend past its ceiling.

The model and the database are faked. Nothing here runs against real Claude or
a real staging environment.

    .venv/Scripts/python.exe -m pytest tests/test_staging_validation_safety.py
"""

import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import staging_validation as staging  # noqa: E402

from app.agent import anthropic_client, graph as agent_graph  # noqa: E402
from app.agent.dynamic import org_limits  # noqa: E402
from app.billing import client as billing_client  # noqa: E402
from app.observability import tracing  # noqa: E402

ORG = "a" * 24


class _Fake(staging._SimulatedClient):
    """Records the tools offered on every planner-loop call. The reviewer calls
    the first draft incomplete, which starts reflection's corrective round."""

    def __init__(self, tool_request: str | None = None):
        super().__init__()
        self.offered: list[list[str]] = []
        self._tool_request = tool_request

    def create(self, **kwargs):
        if kwargs["tool_choice"]["name"] == "critique_response":
            return self._response(
                SimpleNamespace(type="tool_use", input={"complete": False, "missing": "the figures"})
            )
        return super().create(**kwargs)

    def stream(self, **kwargs):
        self.offered.append([t["name"] for t in kwargs["tools"]])
        stream = super().stream(**kwargs)
        if self._tool_request and len(self.offered) == 2:
            # A model that asks for a tool anyway, offered or not.
            name = self._tool_request
            block = SimpleNamespace(type="tool_use", id="call-1", name=name, input={})
            response = self._response(block)
            stream = type(stream)()
            stream.get_final_message = lambda: response
        return stream


class _Faked(unittest.TestCase):
    def setUp(self):
        for p in (
            patch.object(anthropic_client, "_resolve_api_key", return_value="test-key"),
            patch("app.observability.execution_store.record_llm_execution"),
            patch("app.observability.execution_store.record_tool_execution"),
            patch("app.observability.tracing.langfuse_config.record_llm_generation", return_value=(None, None)),
            patch("app.observability.tracing.langfuse_config.record_tool_span"),
            patch("app.agent.dynamic.usage_tracker.current_usage", return_value=(0, 0.0)),
        ):
            p.start()
            self.addCleanup(p.stop)

    def measure(self, kind, fake, tools=()):
        args = SimpleNamespace(organization_id=None, save_replies=False, verify_records=False)
        case = {"id": "c", "prompt": "What was revenue yesterday?", "expect_decompose": False}
        with patch.object(anthropic_client, "_client", return_value=fake):
            return staging.measure(kind, case, args, list(tools), org_limits.resolve(None), 1.0)


class NoToolsTests(_Faked):
    def test_a_run_without_tools_never_offers_one_not_even_to_the_corrective_round(self):
        for kind in ("single", "delegated"):
            with self.subTest(kind=kind):
                fake = _Fake()
                self.measure(kind, fake)
                self.assertGreaterEqual(len(fake.offered), 2, "the corrective round didn't run")
                self.assertEqual([o for o in fake.offered if o], [])

    def test_a_tool_the_model_asks_for_anyway_is_never_executed(self):
        for name in ("send_email", "crm_deal", "send_whatsapp_message"):
            with self.subTest(tool=name), patch.object(agent_graph, "cached_execute_tool") as real:
                outcome = self.measure("single", _Fake(tool_request=name))
                real.assert_not_called()
                self.assertEqual(outcome["toolCallsBlocked"], [name])
                self.assertEqual(outcome["toolsExecuted"], [])

    def test_only_the_named_tool_can_run_when_one_is_given(self):
        with patch.object(agent_graph, "cached_execute_tool", return_value="rows") as real:
            with staging.contained(["crm_deal"]) as used:
                execute = agent_graph.cached_execute_tool
                execute("crm_deal", {}, {}, allowed_tools=None)
                execute("send_email", {}, {}, allowed_tools=None)
            self.assertIs(agent_graph.cached_execute_tool, real)  # restored afterwards
        self.assertEqual(real.call_args.kwargs["allowed_tools"], ["crm_deal"])
        self.assertEqual(real.call_count, 1)
        self.assertEqual(used, {"executed": ["crm_deal"], "blocked": ["send_email"]})

    def test_no_external_trace_and_no_change_to_provider_routing(self):
        with patch.object(tracing.langfuse_config, "record_llm_generation") as trace, patch.object(
            tracing.provider_account_status, "mark_exhausted"
        ) as mark:
            with staging.contained([]):
                tracing.langfuse_config.record_llm_generation("x")
                tracing.provider_account_status.mark_exhausted("anthropic")
        trace.assert_not_called()
        mark.assert_not_called()


class NoWalletTests(_Faked):
    def test_a_run_never_calls_the_billing_service(self):
        with patch.object(billing_client.requests, "post") as post:
            for kind in ("delegated", "single"):
                outcome = self.measure(kind, _Fake())
        post.assert_not_called()
        self.assertTrue(outcome["requestId"].startswith("staging-"))


class SpendingCeilingTests(_Faked):
    def _run(self, cap, fake):
        args = SimpleNamespace(organization_id=None, save_replies=False, verify_records=False)
        results: list[dict] = []
        cases = json.loads(staging.CASES.read_text(encoding="utf-8"))
        with patch.object(anthropic_client, "_client", return_value=fake), patch("builtins.print"):
            stopped = staging.run_cases(args, cases, [], cap, results)
        runs = [c[k] for c in results for k in ("delegated", "single") if k in c]
        return stopped, runs

    def test_the_total_stays_within_the_ceiling_and_the_run_says_it_stopped(self):
        class Dear(staging._SimulatedClient):
            @staticmethod
            def _response(block):
                response = staging._SimulatedClient._response(block)
                response.usage = SimpleNamespace(input_tokens=2000, output_tokens=2000)
                return response

        stopped, runs = self._run(0.15, Dear())
        self.assertLessEqual(sum(r["estimatedCostUsd"] for r in runs), 0.15)
        self.assertEqual(stopped, "the spending cap was reached")

    def test_a_ceiling_too_small_for_one_call_sends_nothing(self):
        fake = _Fake()
        _, runs = self._run(0.021, fake)
        sonnet_calls = [c for r in runs for c in r["calls"] if c["model"] == "claude-sonnet-4-6"]
        self.assertEqual(sonnet_calls, [])  # its worst case doesn't fit
        self.assertLessEqual(sum(r["estimatedCostUsd"] for r in runs), 0.021)

    def test_a_cap_that_is_too_high_or_not_a_number_is_refused(self):
        for cap in (staging.MAX_TOTAL_USD + 0.01, 100.0, float("inf"), float("nan"), 0.0, -1.0):
            with self.subTest(cap=cap), self.assertRaises(staging.ConfigurationError):
                staging.check_permission_to_spend(_args(max_total_usd=cap), {"HAIVE_STAGING_VALIDATION": "1"})


class UsageRecordTests(_Faked):
    RECORD = {"model": "m", "inputTokens": 10, "outputTokens": 5, "cacheCreationInputTokens": 3,
              "cacheReadInputTokens": 2}

    def _database(self, rows):
        database = MagicMock()
        database.agent_executions.find.return_value = rows
        return database

    def test_rows_that_match_the_ledger_reconcile(self):
        database = self._database([dict(self.RECORD)])
        self.assertIsNone(staging.reconcile("staging-1", [self.RECORD], database))
        self.assertEqual(database.agent_executions.find.call_args.args[0], {"requestId": "staging-1", "kind": "llm"})

    def test_a_missing_row_or_different_figures_do_not(self):
        for rows in ([], [{**self.RECORD, "cacheReadInputTokens": 0}], [{**self.RECORD, "model": "other"}],
                     [self.RECORD, self.RECORD]):
            with self.subTest(rows=rows):
                self.assertIn("do not match", staging.reconcile("r", [self.RECORD], self._database(rows)))

    def test_the_report_lists_every_call_with_its_model_and_cost(self):
        outcome = self.measure("single", _Fake())
        self.assertEqual(len(outcome["calls"]), outcome["modelCalls"])
        self.assertAlmostEqual(sum(c["costUsd"] for c in outcome["calls"]), outcome["estimatedCostUsd"], places=5)
        summary = staging.summarize([{"id": "c", "expectDecompose": False, "single": outcome}])
        self.assertEqual(sum(m["calls"] for m in summary["byModel"].values()), outcome["modelCalls"])

    def test_a_mismatch_stops_the_whole_run(self):
        args = SimpleNamespace(organization_id=None, save_replies=False, verify_records=True)
        cases = [{"id": n, "prompt": "p", "expect_decompose": False} for n in ("one", "two")]
        with patch.object(anthropic_client, "_client", return_value=_Fake()), patch.object(
            staging, "get_db", return_value=self._database([])
        ), patch("builtins.print"):
            results: list[dict] = []
            stopped = staging.run_cases(args, cases, [], 1.0, results)
        self.assertIn("could not be reconciled", stopped)
        self.assertEqual((len(results), "single" in results[0]), (1, False))


def _args(**over):
    values = dict(simulate=False, preflight=False, confirm_spend=True, max_total_usd=1.0, organization_id=ORG)
    values.update(over)
    return SimpleNamespace(**values)


URI = "mongodb://user:s3cret@staging-db.internal:27017/agent?authSource=admin"
STAGING_ENV = {
    "HAIVE_ENVIRONMENT": "staging",
    "HAIVE_STAGING_MONGO_HOSTS": "staging-db.internal:27017",
    "HAIVE_STAGING_ORGANIZATION_IDS": f"{'b' * 24}, {ORG}",
    "HAIVE_STAGING_VALIDATION": "1",
}


def _staging_database(marker={"_id": "environment", "name": "staging"}, organization={"_id": ORG}):
    database = MagicMock()
    database.haive_environment.find_one.return_value = marker
    database.organizations.find_one.return_value = organization
    return database


class EnvironmentTests(unittest.TestCase):
    def _refused(self, args=None, environ=STAGING_ENV, uri=URI):
        with self.assertRaises(staging.ConfigurationError) as caught:
            staging.check_environment(args or _args(), environ, uri)
        self.assertNotIn("s3cret", str(caught.exception))

    def test_a_declared_staging_environment_is_accepted(self):
        staging.check_environment(_args(), STAGING_ENV, URI)

    def test_each_declaration_is_required(self):
        for missing in ("HAIVE_ENVIRONMENT", "HAIVE_STAGING_MONGO_HOSTS", "HAIVE_STAGING_ORGANIZATION_IDS"):
            with self.subTest(missing=missing):
                self._refused(environ={k: v for k, v in STAGING_ENV.items() if k != missing})
        # Preflight reads the real credential, so it needs the environment too.
        self._refused(_args(preflight=True), environ={})

    def test_nothing_set_at_all_is_not_mistaken_for_staging(self):
        self._refused(environ={})

    def test_a_database_host_that_was_not_listed_is_refused(self):
        for uri in (
            "mongodb://user:s3cret@prod-db.internal:27017",
            "mongodb://staging-db.internal:27017,prod-db.internal:27017",
            "mongodb+srv://user:s3cret@prod.cluster.mongodb.net/agent",
            "",
        ):
            with self.subTest(hosts=staging.mongo_hosts(uri)):
                self._refused(uri=uri)

    def test_an_organization_that_was_not_listed_is_refused(self):
        self._refused(_args(organization_id="c" * 24))
        self._refused(_args(organization_id="acme"), environ={**STAGING_ENV, "HAIVE_STAGING_ORGANIZATION_IDS": "acme"})

    def test_a_redirected_api_address_is_refused(self):
        self._refused(environ={**STAGING_ENV, "ANTHROPIC_BASE_URL": "https://proxy.invalid"})

    def test_production_is_refused_whatever_else_says_staging(self):
        for name in ("NODE_ENV", "APP_ENV", "ENVIRONMENT", "HAIVE_ENVIRONMENT"):
            with self.subTest(name=name), self.assertRaises(staging.ConfigurationError):
                staging.check_permission_to_spend(_args(), {**STAGING_ENV, name: "production"})

    def test_the_database_must_say_it_is_staging_and_hold_the_organization(self):
        staging.check_database(_args(), _staging_database())
        for database in (
            _staging_database(marker=None),
            _staging_database(marker={"_id": "environment", "name": "production"}),
            _staging_database(organization=None),
        ):
            with self.assertRaises(staging.ConfigurationError):
                staging.check_database(_args(), database)

    def test_the_database_check_only_reads(self):
        database = _staging_database()
        staging.check_database(_args(), database)
        self.assertEqual(
            sorted(name for name, _, _ in database.method_calls),
            ["haive_environment.find_one", "organizations.find_one"],
        )

    def test_a_database_that_cannot_be_checked_is_refused_without_quoting_the_error(self):
        database = MagicMock()
        database.haive_environment.find_one.side_effect = RuntimeError(f"cannot reach {URI}")
        with self.assertRaises(staging.ConfigurationError) as caught:
            staging.check_database(_args(), database)
        self.assertNotIn("s3cret", str(caught.exception))

    def test_only_models_with_a_verified_price_may_be_paid_for(self):
        staging.check_models(["claude-sonnet-4-6", "claude-haiku-4-5-20251001"])
        with self.assertRaises(staging.ConfigurationError):
            staging.check_models(["claude-sonnet-4-6", "claude-unknown-9"])
        with patch.dict("os.environ", {"ANTHROPIC_HAIKU_INPUT_COST_PER_MTOK": "0.01"}):
            with self.assertRaises(staging.ConfigurationError):
                staging.check_models(["claude-haiku-4-5-20251001"])


class RefusedBeforeAnythingRealTests(unittest.TestCase):
    """main() itself: a refused run reads no credential and starts no case."""

    def _main(self, argv, environ, database):
        with patch.object(staging, "get_db", return_value=database) as get_db, patch.object(
            staging.settings, "mongo_uri", URI
        ), patch.object(staging.settings, "anthropic_model", "claude-sonnet-4-6"), patch.object(
            staging.settings, "anthropic_routing_model", "claude-haiku-4-5-20251001"
        ), patch.object(anthropic_client, "_resolve_api_key") as key, patch.object(
            staging, "run_cases"
        ) as cases, patch("sys.stderr"):
            code = staging.main(argv, environ=environ)
        return code, key, cases, get_db

    def test_neither_mode_goes_on_without_proof_of_staging(self):
        paid = ["--organization-id", ORG, "--max-total-usd", "1", "--confirm-spend", "--out", "unused"]
        for argv in (paid, ["--preflight"]):
            for environ, database in (({"HAIVE_STAGING_VALIDATION": "1"}, _staging_database()),
                                      (STAGING_ENV, _staging_database(marker=None))):
                with self.subTest(argv=argv[0], declared=len(environ)):
                    code, key, cases, get_db = self._main(argv, environ, database)
                    self.assertEqual(code, 2)
                    key.assert_not_called()
                    cases.assert_not_called()
                    if len(environ) == 1:
                        get_db.assert_not_called()


if __name__ == "__main__":
    unittest.main()
