"""Phase 7.6: global error redaction and platform-level failure records.

The central claim: a secret in a model or tool error can't reach the stored
usage row, the OpenTelemetry span, Langfuse or a log line, whether agent
monitoring is on or off. Every credential here is made up. No model is called
and nothing leaves this machine.

The redaction cases are shared with the backend
(backend/src/common/security/redaction-cases.contract.json). The one database
test needs GOVERNANCE_TEST_MONGO_URI (a THROWAWAY server).
"""

import io
import json
import logging
import os
import sys
import unittest
from contextlib import nullcontext
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from opentelemetry.sdk.trace.export import SimpleSpanProcessor  # noqa: E402
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter  # noqa: E402

from app.core import langfuse_config  # noqa: E402
from app.observability import monitoring, redaction, tracing  # noqa: E402
from app.observability.monitoring import config, errors, recorder, writer  # noqa: E402

CONTRACT = json.loads(
    (Path(__file__).resolve().parents[2] / "backend/src/common/security/redaction-cases.contract.json")
    .read_text(encoding="utf-8")
)
MONGO_URI = os.environ.get("GOVERNANCE_TEST_MONGO_URI", "")
ORG = "a" * 24

KEY = "sk-ant-api03-FAKEfakeFAKEfake1234567890"
PASSWORD = "p4ssw0rd!x"
ACCESS = "1000.fake0123456789abcdef"
SECRETS = (KEY, PASSWORD, ACCESS, "jane.citizen@example.test")
PROVIDER_ERROR = (
    f'401 invalid x-api-key {KEY}; {{"access_token": "{ACCESS}"}} while calling '
    f"mongodb://bot:{PASSWORD}@db.example.test/app for jane.citizen@example.test"
)


class ContractTests(unittest.TestCase):
    def test_every_secret_is_removed_before_storage(self):
        for case in CONTRACT["stored"]:
            with self.subTest(case["name"]):
                cleaned = redaction.scrub(case["input"])
                self.assertNotIn(case["secret"], cleaned)
                self.assertIn(case["keeps"], cleaned)

    def test_ordinary_diagnostics_are_unchanged(self):
        for text in CONTRACT["unchanged"]:
            with self.subTest(text):
                self.assertEqual(redaction.scrub(text), text)
                self.assertEqual(redaction.scrub_secrets(text), text)

    def test_a_reply_only_loses_what_is_certainly_a_credential(self):
        for case in CONTRACT["client"]["redacts"]:
            with self.subTest(case["input"]):
                self.assertNotIn(case["secret"], redaction.for_client(case["input"]))
        for text in CONTRACT["client"]["unchanged"]:
            with self.subTest(text):
                self.assertEqual(redaction.for_client(text), text)

    def test_monitoring_messages_use_the_same_rules(self):
        for case in CONTRACT["stored"]:
            with self.subTest(case["name"]):
                self.assertNotIn(case["secret"], errors.safe_message(case["input"]))

    def test_structures_are_redacted_without_being_changed(self):
        given = {
            "messages": [{"role": "user", "content": f"my key is {KEY}"}],
            "password": "hunter2hunter",
            "image": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="},
            "tokens": {"input_tokens": 12},
        }
        before = json.dumps(given)
        cleaned = redaction.scrub_data(given)
        self.assertEqual(json.dumps(given), before)
        self.assertNotIn(KEY, json.dumps(cleaned))
        self.assertEqual(cleaned["password"], redaction.REDACTED)
        self.assertEqual(cleaned["image"]["data"], "[binary omitted]")
        self.assertEqual(cleaned["tokens"], {"input_tokens": 12})


class FakeLangfuse:
    def __init__(self):
        self.calls = []

    def start_as_current_observation(self, **kwargs):
        self.calls.append(kwargs)

        class Generation:
            trace_id = "f" * 32

        return nullcontext(Generation())

    def get_trace_url(self, *, trace_id):
        return f"https://lf.example/trace/{trace_id}"


class ModelErrorPathTests(unittest.TestCase):
    """The critical issue: with monitoring OFF, a model error used to be
    stored and sent to Langfuse as raised."""

    def setUp(self):
        self.spans = InMemorySpanExporter()
        tracing._provider.add_span_processor(SimpleSpanProcessor(self.spans))
        self.langfuse = FakeLangfuse()
        self.settings = langfuse_config.LangfuseSettings("pk", "sk", "https://lf.example", 100, True)
        self.stored = []

        class Collection:
            def insert_one(_, document):
                self.stored.append(document)

        class Database:
            agent_executions = Collection()

        for item in (
            patch.object(config, "ENABLED", False),
            patch.object(langfuse_config, "_get_client_and_settings", return_value=(self.langfuse, self.settings)),
            patch("app.observability.execution_store.get_db", return_value=Database()),
            patch("app.core.provider_account_status.mark_exhausted"),
        ):
            item.start()
            self.addCleanup(item.stop)

    def fail_a_call(self) -> BaseException:
        raised = RuntimeError(PROVIDER_ERROR)
        with self.assertRaises(RuntimeError) as caught:
            with tracing.traced_llm_call("chat", organization_id=ORG, request_id="r1", model="m") as usage:
                usage["input"] = [{"role": "user", "content": f"use {KEY}"}]
                raise raised
        self.assertIs(caught.exception, raised)
        # The caller's own error handling still sees exactly what was raised.
        self.assertEqual(str(caught.exception), PROVIDER_ERROR)
        return caught.exception

    def assert_clean(self, value: str):
        for secret in SECRETS:
            self.assertNotIn(secret, value)

    def test_the_stored_usage_row_is_redacted(self):
        self.fail_a_call()
        (row,) = self.stored
        self.assert_clean(repr(row))
        self.assertIn("401 invalid", row["error"])
        self.assertLessEqual(len(row["error"]), 500)

    def test_the_langfuse_payload_is_redacted(self):
        self.fail_a_call()
        (sent,) = self.langfuse.calls
        self.assert_clean(repr(sent))
        self.assertEqual(sent["level"], "ERROR")
        self.assertIn("401 invalid", sent["status_message"])

    def test_the_opentelemetry_span_carries_no_error_text(self):
        self.fail_a_call()
        (span,) = [s for s in self.spans.get_finished_spans() if s.name == "llm.chat"]
        exported = span.to_json()
        self.assert_clean(exported)
        self.assertNotIn("401 invalid", exported)
        self.assertIn("RuntimeError", exported)
        self.assertEqual(list(span.events), [])

    def test_a_failing_tool_span_carries_no_error_text(self):
        with patch("app.observability.execution_store.get_db"), self.assertRaises(ValueError):
            with tracing.traced_tool_call("crm_deal", organization_id=ORG):
                raise ValueError(PROVIDER_ERROR)
        (span,) = [s for s in self.spans.get_finished_spans() if s.name == "tool.crm_deal"]
        self.assert_clean(span.to_json())

    def test_the_sdk_is_given_a_mask_as_a_second_layer(self):
        self.assert_clean(repr(langfuse_config._mask(data={"metadata": PROVIDER_ERROR})))


class ClientSdkTests(unittest.TestCase):
    def test_the_real_client_is_built_with_the_mask(self):
        settings_ = langfuse_config.LangfuseSettings("pk", "sk", "https://lf.example", 100, True)
        langfuse_config.invalidate_cache()
        self.addCleanup(langfuse_config.invalidate_cache)
        with patch.object(langfuse_config, "_load_settings", return_value=settings_), patch("langfuse.Langfuse") as sdk:
            langfuse_config._get_client_and_settings()
        self.assertIs(sdk.call_args.kwargs["mask"], langfuse_config._mask)


class ToolResultTests(unittest.TestCase):
    def test_a_tool_error_handed_to_the_model_loses_credentials_only(self):
        from app.tools import registry

        def broken(_input, _context):
            raise RuntimeError(f"login refused for jane.citizen@example.test password={PASSWORD}")

        with patch.dict(registry._HANDLERS, {"probe": broken}), patch.dict(
            registry._SPECS_BY_NAME, {"probe": {"name": "probe", "input_schema": {"type": "object"}}}
        ), patch.object(registry, "rate_limit_allow", return_value=True), patch(
            "app.observability.execution_store.get_db"
        ):
            text = registry.execute_tool("probe", {}, {"user_id": "u1"})
        self.assertIn("login refused", text)
        self.assertNotIn(PASSWORD, text)
        self.assertIn("jane.citizen@example.test", text)


class LogTests(unittest.TestCase):
    def test_no_log_line_or_traceback_carries_a_credential(self):
        redaction.install_log_redaction()
        redaction.install_log_redaction()  # twice is harmless
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.setFormatter(logging.Formatter("%(levelname)s %(message)s"))
        logger = logging.getLogger("phase76")
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)
        try:
            raise RuntimeError(PROVIDER_ERROR)
        except RuntimeError as exc:
            logger.exception("call failed: %s", exc)
        text = stream.getvalue()
        for secret in (KEY, PASSWORD, ACCESS):
            self.assertNotIn(secret, text)
        self.assertIn("Traceback", text)
        self.assertIn("call failed", text)


@unittest.skipUnless(MONGO_URI, "set GOVERNANCE_TEST_MONGO_URI to a throwaway MongoDB")
class JobFailureTests(unittest.TestCase):
    DATABASE = "haive_phase76_test"

    def setUp(self):
        from pymongo import MongoClient

        client = MongoClient(MONGO_URI)
        client.drop_database(self.DATABASE)
        self.db = client[self.DATABASE]
        self.addCleanup(client.drop_database, self.DATABASE)
        for item in (patch.object(config, "ENABLED", True), patch.object(recorder, "get_db", return_value=self.db),
                     patch.object(recorder, "_indexes_ready", False)):
            item.start()
            self.addCleanup(item.stop)

    def rows(self):
        self.assertTrue(writer.flush())
        return list(self.db[config.FAILURES].find({}))

    def test_a_scheduled_failure_is_one_redacted_record_per_organization_and_hour(self):
        for _ in range(3):
            monitoring.job_failure("crm_sync", RuntimeError(PROVIDER_ERROR), organization_id=ORG)
        monitoring.job_failure("rag_sync", ValueError("platform job broke"))
        rows = {r["source"]: r for r in self.rows()}
        self.assertEqual(set(rows), {"crm_sync", "rag_sync"})
        self.assertEqual(rows["crm_sync"]["organizationId"], ORG)
        self.assertEqual(rows["crm_sync"]["occurrences"], 3)
        self.assertEqual(rows["crm_sync"]["executionId"], "")
        self.assertEqual(rows["crm_sync"]["category"], "scheduled_task")
        self.assertEqual(rows["crm_sync"]["recoveryStatus"], "unknown")
        self.assertEqual(rows["rag_sync"]["organizationId"], "")
        for secret in SECRETS:
            self.assertNotIn(secret, repr(rows))

    def test_one_record_stops_counting_at_its_limit(self):
        at = datetime(2026, 12, 1, 6, 30, tzinfo=timezone.utc)
        failure = {"category": "scheduled_task", "errorCode": "x", "source": "job", "message": "m"}
        for _ in range(config.MAX_FAILURE_EVENTS + 5):
            recorder.system_failure(dict(failure), at)
        (row,) = self.db[config.FAILURES].find({})
        self.assertEqual(row["occurrences"], config.MAX_FAILURE_EVENTS)

    def test_nothing_is_written_with_monitoring_off(self):
        with patch.object(config, "ENABLED", False), patch.object(writer, "submit") as submit:
            monitoring.job_failure("crm_sync", RuntimeError("x"), organization_id=ORG)
        submit.assert_not_called()

    def test_the_scheduler_listener_records_a_raising_job(self):
        from app import main

        class Event:
            job_id = "rag_sync"
            exception = RuntimeError("index unreachable")

        main._job_failed(Event())
        self.assertEqual([r["source"] for r in self.rows()], ["rag_sync"])


class RecordIdTests(unittest.TestCase):
    """The backend asserts the same two ids (failure-ingest.integration.spec.ts)."""

    def test_the_ids_match_the_backends(self):
        self.assertEqual(
            recorder.failure_id("665f1c2e9b1d4a0012ab34cd", "req-1",
                                {"category": "streaming", "errorCode": "connection_lost", "tool": "crm_deal"}),
            "err-448e9df1bcb74849cf9e1638238030c7",
        )
        self.assertEqual(
            recorder.failure_id("", "none:redis:2026-12-01T06", {"category": "redis", "errorCode": "ECONNREFUSED"}),
            "err-7a4ce250acb54134accb21675acdda3e",
        )


if __name__ == "__main__":
    unittest.main()
