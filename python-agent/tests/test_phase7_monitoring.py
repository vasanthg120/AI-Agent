"""Phase 7: execution monitoring, failure records and Langfuse grouping.

The database tests run against a REAL MongoDB named by
GOVERNANCE_TEST_MONGO_URI (a THROWAWAY one; only the database
`haive_phase7_test` is used, and dropped). Without it they are skipped. No
model is called and nothing leaves this machine.
"""

import asyncio
import os
import sys
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.core import langfuse_config  # noqa: E402
from app.observability import monitoring, tracing  # noqa: E402
from app.observability.monitoring import config, errors, recorder, traces, writer  # noqa: E402

MONGO_URI = os.environ.get("GOVERNANCE_TEST_MONGO_URI", "")
DATABASE = "haive_phase7_test"
ORG = "a" * 24
OTHER_ORG = "b" * 24
USER = "c" * 24


class OffTests(unittest.TestCase):
    """The production default."""

    def test_nothing_is_queued_or_read_with_monitoring_off(self):
        with patch.object(config, "ENABLED", False), patch.object(writer, "submit") as submit, patch(
            "app.memory.mongo_client.get_db", side_effect=AssertionError("no database access")
        ):
            monitoring.start("r1", ORG, user_id=USER)
            monitoring.llm_call(ORG, "r1", name="x", provider="p", model="m", success=True, error=None,
                                latency_ms=1, input_tokens=1, output_tokens=1)
            monitoring.tool_call(ORG, "r1", name="crm_deal", success=False)
            monitoring.agent_event("r1", ORG, {"type": "delegation_started"})
            monitoring.delegated_report({"requestId": "r1", "organizationId": ORG})
            monitoring.workflow_saved({"_id": "wf", "organizationId": ORG})
            monitoring.finish("r1", ORG)
            self.assertIsNone(monitoring.organization_of(None, USER))
            with monitoring.execution("background_workflow", ORG) as execution_id:
                self.assertIsNone(execution_id)
        submit.assert_not_called()

    def test_no_langfuse_trace_context_with_monitoring_off(self):
        with patch.object(config, "ENABLED", False):
            self.assertEqual(traces.plan(object(), None, ORG, "r1", None), (None, None))


class ErrorTests(unittest.TestCase):
    def test_secrets_and_addresses_are_removed_from_messages(self):
        raw = (
            "401 from https://user:hunter2@host/x?api_key=abcdef123456 Bearer abcdefghijklmnop "
            "sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaa gsk_aaaaaaaaaaaaaaaaaaaaaaaa "
            "AIzaSyA-aaaaaaaaaaaaaaaaaaaaaaaaaaa sk-lf-aaaaaaaa-bbbb-cccc password=letmein jane.doe@example.com\n" + "x" * 900
        )
        safe = errors.safe_message(raw)
        for secret in ("hunter2", "abcdef123456", "abcdefghijklmnop", "sk-ant-api03", "gsk_aaaa", "AIzaSyA",
                       "sk-lf-aaaa", "letmein", "jane.doe@", "\n"):
            self.assertNotIn(secret, safe)
        self.assertLessEqual(len(safe), errors.MAX_MESSAGE)

    def test_classification_is_by_class_name_and_status_not_provider(self):
        class SomeProviderRateLimitError(Exception):
            status_code = 429

        class APITimeoutError(Exception):
            pass

        class Gateway(Exception):
            status_code = 504

        self.assertEqual(errors.classify(SomeProviderRateLimitError())["category"], errors.RATE_LIMIT)
        self.assertEqual(errors.classify(APITimeoutError())["category"], errors.MODEL_TIMEOUT)
        self.assertEqual(errors.classify(Gateway())["category"], errors.MODEL_TIMEOUT)
        import pymongo.errors
        import redis.exceptions

        self.assertEqual(errors.classify(pymongo.errors.AutoReconnect("x"))["category"], errors.DATABASE)
        self.assertEqual(errors.classify(redis.exceptions.ConnectionError("x"))["category"], errors.REDIS)
        self.assertEqual(errors.classify(ValueError("x"), errors.BACKGROUND)["category"], errors.BACKGROUND)
        self.assertEqual(errors.for_task_reason("budget_exhausted", errors.DELEGATION), errors.BUDGET)
        self.assertEqual(errors.for_task_reason("something_new", errors.SPECIALIST), errors.SPECIALIST)


class WriterTests(unittest.TestCase):
    def test_a_full_queue_drops_events_without_blocking(self):
        writer.flush()
        gate = threading.Event()
        writer.submit(gate.wait)
        before = writer.dropped
        started = time.monotonic()
        for _ in range(writer.MAX_QUEUE + 50):
            writer.submit(lambda: None)
        self.assertLess(time.monotonic() - started, 5)
        self.assertGreaterEqual(writer.dropped - before, 49)
        gate.set()
        self.assertTrue(writer.flush(20))

    def test_a_failing_write_does_not_stop_the_next_one(self):
        done = []

        def broken():
            raise RuntimeError("mongo is down")

        writer.submit(broken)
        writer.submit(lambda: done.append(True))
        self.assertTrue(writer.flush())
        self.assertEqual(done, [True])


@unittest.skipUnless(MONGO_URI, "set GOVERNANCE_TEST_MONGO_URI to a throwaway MongoDB")
class MonitoringDbTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from pymongo import MongoClient

        cls.client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=3000, tz_aware=True)

    @classmethod
    def tearDownClass(cls):
        cls.client.drop_database(DATABASE)
        cls.client.close()

    def setUp(self):
        writer.flush()
        self.client.drop_database(DATABASE)
        self.db = self.client[DATABASE]
        recorder._indexes_ready = False
        monitoring._known.clear()
        traces.reset()
        for item in (
            patch.object(config, "ENABLED", True),
            patch.object(recorder, "get_db", return_value=self.db),
            patch("app.observability.execution_store.get_db", return_value=self.db),
        ):
            item.start()
            self.addCleanup(item.stop)
        self.addCleanup(writer.flush)

    def run_doc(self, execution_id="r1", organization_id=ORG):
        self.assertTrue(writer.flush(10))
        return self.db[config.RUNS].find_one({"organizationId": organization_id, "executionId": execution_id})

    def failures(self, **query):
        self.assertTrue(writer.flush(10))
        return list(self.db[config.FAILURES].find(query).sort("createdAt", 1))

    def model_call(self, request_id="r1", organization_id=ORG, error=None, agent=None, parent=None, depth=None):
        with patch.object(tracing.langfuse_config, "record_llm_generation", return_value=("t" * 32, None)):
            try:
                with tracing.traced_llm_call(
                    "chat", organization_id=organization_id, user_id=USER, provider="anthropic",
                    model="claude-sonnet-4-6", request_id=request_id, agent_instance_id=agent,
                    parent_agent_id=parent, delegation_depth=depth,
                ) as usage:
                    usage["input"] = "SECRET CUSTOMER PROMPT"
                    usage["output"] = "SECRET CUSTOMER REPLY"
                    if error:
                        raise error
                    usage.update(input_tokens=100, output_tokens=20)
            except Exception as exc:
                self.assertIs(exc, error)  # the real error reaches the caller unchanged


class LifecycleTests(MonitoringDbTest):
    def test_a_completed_execution(self):
        monitoring.start("r1", ORG, user_id=USER, conversation_id="conv", agent_id="sales_consultant")
        running = self.run_doc()
        self.assertEqual((running["status"], running["endedAt"], running["progress"]), ("running", None, None))
        self.model_call()
        monitoring.finish("r1", ORG)
        done = self.run_doc()
        self.assertEqual(done["status"], "completed")
        self.assertEqual(done["counts"]["llmCalls"], 1)
        self.assertEqual((done["provider"], done["model"]), ("anthropic", "claude-sonnet-4-6"))
        self.assertEqual(done["langfuseTraceId"], "t" * 32)
        self.assertIsNotNone(done["durationMs"])
        self.assertIsNotNone(done["expireAt"])
        # No prompt or reply is kept anywhere in monitoring.
        self.assertNotIn("SECRET CUSTOMER", str(done))
        # The usage row billing settles from is written exactly as before.
        row = self.db.agent_executions.find_one({"requestId": "r1"})
        self.assertEqual((row["inputTokens"], row["kind"]), (100, "llm"))

    def test_a_retried_model_failure_is_recovered_when_the_execution_completes(self):
        monitoring.start("r1", ORG, user_id=USER)

        class RateLimitError(Exception):
            status_code = 429

        self.model_call(error=RateLimitError("slow down jane@example.com sk-ant-api03-" + "a" * 30))
        pending = self.failures()
        self.assertEqual([f["recoveryStatus"] for f in pending], ["pending"])
        self.model_call()
        monitoring.finish("r1", ORG)
        [failure] = self.failures()
        self.assertEqual((failure["category"], failure["recoveryStatus"], failure["taskCompleted"]),
                         ("rate_limit", "recovered", True))
        self.assertNotIn("sk-ant-api03", failure["message"])
        self.assertNotIn("jane@", failure["message"])
        self.assertEqual(self.run_doc()["counts"]["llmFailures"], 1)

    def test_a_failed_execution_stays_failed(self):
        monitoring.start("r1", ORG, user_id=USER)
        self.model_call(error=ValueError("bad request"))
        monitoring.finish("r1", ORG, error=ValueError("boom"), source="chat")
        monitoring.finish("r1", ORG)  # a later "it finished" changes nothing
        monitoring.set_status("r1", ORG, "running")
        run = self.run_doc()
        self.assertEqual(run["status"], "failed")
        self.assertEqual(run["error"]["errorType"], "ValueError")
        self.assertEqual({f["recoveryStatus"] for f in self.failures()}, {"unresolved"})
        self.assertEqual({f["taskCompleted"] for f in self.failures()}, {False})

    def test_timeout_and_cancellation(self):
        monitoring.start("r1", ORG)
        monitoring.finish("r1", ORG, error=TimeoutError("too slow"), default_category=errors.MODEL_TIMEOUT)
        self.assertEqual(self.run_doc()["status"], "timed_out")
        monitoring.start("r2", ORG)
        monitoring.cancelled("r2", ORG)
        monitoring.finish("r2", ORG)
        self.assertEqual(self.run_doc("r2")["status"], "cancelled")

    def test_the_same_event_twice_is_counted_once(self):
        monitoring.start("r1", ORG)
        monitoring.start("r1", ORG)
        failure = {"category": errors.TOOL, "errorCode": "tool_failed", "tool": "crm_deal", "message": "x"}
        now = datetime.now(timezone.utc)
        recorder.record_failure(ORG, "r1", failure, now, event_id="e1")
        recorder.record_failure(ORG, "r1", failure, now, event_id="e1")
        self.assertEqual([f["occurrences"] for f in self.failures()], [1])
        recorder.record_failure(ORG, "r1", failure, now, event_id="e2")
        self.assertEqual([f["occurrences"] for f in self.failures()], [2])
        self.assertEqual(self.db[config.RUNS].count_documents({}), 1)

    def test_one_failure_record_counts_a_bounded_number_of_events(self):
        failure = {"category": errors.TOOL, "errorCode": "tool_failed", "tool": "crm_deal", "message": "x"}
        for index in range(config.MAX_FAILURE_EVENTS + 10):
            recorder.record_failure(ORG, "r1", failure, datetime.now(timezone.utc), event_id=f"e{index}")
        [record] = self.failures()
        self.assertEqual((record["occurrences"], len(record["eventIds"])), (50, 50))

    def test_activity_is_bounded(self):
        monitoring.start("r1", ORG)
        for _ in range(config.MAX_ACTIVITY + 20):
            monitoring.tool_call(ORG, "r1", name="crm_deal", success=True)
        run = self.run_doc()
        self.assertEqual((len(run["activity"]), run["counts"]["toolCalls"]), (100, 120))

    def test_another_organization_cannot_write_into_an_execution(self):
        monitoring.start("r1", ORG)
        self.model_call(organization_id=OTHER_ORG)
        monitoring.tool_call(OTHER_ORG, "r1", name="crm_deal", success=False)
        monitoring.finish("r1", OTHER_ORG)
        run = self.run_doc()
        self.assertEqual((run["status"], run["counts"]["llmCalls"], run["counts"]["toolCalls"]), ("running", 0, 0))
        self.assertIsNone(self.db[config.RUNS].find_one({"organizationId": OTHER_ORG}))
        self.assertEqual({f["organizationId"] for f in self.failures()}, {OTHER_ORG})

    def test_a_database_outage_never_reaches_the_caller(self):
        with patch.object(recorder, "get_db", side_effect=RuntimeError("down")):
            monitoring.start("r1", ORG)
            self.model_call()
            monitoring.finish("r1", ORG)
            self.assertTrue(writer.flush(10))
        self.assertEqual(self.db.agent_executions.count_documents({}), 1)

    def test_indexes(self):
        monitoring.start("r1", ORG)
        writer.flush()
        runs = self.db[config.RUNS].index_information()
        self.assertTrue(runs["organizationId_1_executionId_1"]["unique"])
        self.assertEqual(runs["expireAt_1"]["expireAfterSeconds"], 0)
        self.assertIn("organizationId_1_createdAt_-1", self.db[config.FAILURES].index_information())

    def test_a_background_job_collects_calls_that_carry_no_request_id(self):
        with monitoring.execution("background_workflow", ORG, user_id=USER) as execution_id:
            self.model_call(request_id="", organization_id=None)
        run = self.run_doc(execution_id)
        self.assertEqual((run["executionType"], run["status"], run["counts"]["llmCalls"]),
                         ("background_workflow", "completed", 1))
        with self.assertRaises(KeyError):
            with monitoring.execution("scheduled_report", ORG, request_id="job-2", category=errors.SCHEDULED):
                raise KeyError("report")
        self.assertEqual(self.run_doc("job-2")["status"], "failed")
        self.assertEqual([f["category"] for f in self.failures(executionId="job-2")], ["scheduled_task"])


def registry_module():
    from app.tools import registry

    return registry


class ToolBoundaryTests(MonitoringDbTest):
    """The real tool boundary; only the outside call is replaced."""

    def execute(self, name, tool_input, context, handler=None, **kwargs):
        from app.tools import registry

        with patch.dict(registry._HANDLERS, {name: handler or (lambda *_: "ok")}), patch.object(
            registry, "rate_limit_allow", return_value=True
        ):
            return registry.execute_tool(name, tool_input, context, **kwargs)

    def test_tool_results_blocks_and_errors(self):
        monitoring.start("r1", ORG)
        context = {"organization_id": ORG, "user_id": USER, "request_id": "r1"}
        self.assertEqual(self.execute("web_search", {"query": "x"}, context), "ok")

        def broken(*_):
            raise ValueError("record for jane@example.com is locked")

        reply = self.execute("web_search", {"query": "x"}, context, handler=broken)
        self.assertIn("failed", reply)
        blocked = self.execute(
            "web_search", {"query": "x"}, {**context, "agent_instance_id": "dyn-1"}, allowed_tools=["crm_deal"]
        )
        self.assertIn("not permitted", blocked)
        run = self.run_doc()
        self.assertEqual(run["counts"], {"llmCalls": 0, "llmFailures": 0, "toolCalls": 3, "toolFailures": 1,
                                         "toolBlocked": 1})
        categories = {f["category"]: f for f in self.failures()}
        self.assertEqual(set(categories), {"integration", "permission_denied"})
        # A tool's own error can quote data, so only its type is kept.
        self.assertEqual(categories["integration"]["errorType"], "ValueError")
        self.assertNotIn("jane", str(categories["integration"]))
        class Ticket:
            refusal = "Tool 'web_search' needs approval from a manager."

        with patch.object(registry_module(), "_governance_ticket", return_value=Ticket()):
            self.execute("web_search", {"query": "x"}, context)
        self.assertEqual([f["category"] for f in self.failures(category="approval")], ["approval"])
        self.assertEqual(
            self.db.agent_executions.count_documents({"kind": "tool", "blockReason": "organization policy"}), 1
        )  # the audit row says what it always did
        # The audit rows are as before: no request id is added to them.
        self.assertTrue(all("requestId" not in r for r in self.db.agent_executions.find({"kind": "tool"})))


A1, A2, ROOT = "dyn-aaaa", "dyn-bbbb", "dyn-0000"


def report(status="partial", denied=0):
    def task(task_id, parent, state, reason=None, specialist=None, retries=0):
        return {
            "taskId": task_id, "parentTaskId": parent, "agentRole": f"role {task_id}", "depth": 0 if not parent else 1,
            "dependencies": [], "status": state, "failureReason": reason, "retryCount": retries,
            "startedAt": datetime.now(timezone.utc), "completedAt": datetime.now(timezone.utc), "modelCalls": 1,
            "inputTokens": 10, "outputTokens": 5, "costUsd": 0.001,
            **({"selection": {"specialist": specialist}} if specialist else {}),
        }

    return {
        "requestId": "r1", "organizationId": ORG, "userId": USER, "status": status,
        "budget": {"limits": {"maxCostUsd": 2.0, "maxTokens": 1000}, "spentCostUsd": 0.5, "remainingCostUsd": 1.5,
                   "spentTokens": 30, "modelCalls": 3, "deniedCalls": denied,
                   "exceededLimits": ["cost"] if denied else []},
        "tasks": [
            task(ROOT, None, "done"),
            task(A1, ROOT, "done", retries=1, specialist="crm_analyst"),
            task(A2, ROOT, "failed", reason="timed_out"),
        ],
        "verification": {"performed": True, "objectiveMet": False, "completed": 1, "partial": 0, "failed": 1,
                         "neverRun": 0},
    }


class DelegationTests(MonitoringDbTest):
    def event(self, **event):
        monitoring.agent_event("r1", ORG, event)

    def test_the_agent_tree_progress_and_final_report(self):
        monitoring.start("r1", ORG, user_id=USER)
        self.event(type="stage", stage="planning")
        self.assertEqual(self.run_doc()["status"], "planning")
        self.event(type="delegation_started", agents=["a", "b"])
        self.assertEqual(self.run_doc()["status"], "delegating")
        self.assertEqual(self.run_doc()["executionType"], "delegated_chat")
        self.event(type="agent_created", agent_id=A1, agent="CRM analyst", depth=1, parent_id=ROOT,
                   specialist="crm_analyst", summary="Check the pipeline")
        self.event(type="agent_created", agent_id=A2, agent="Researcher", depth=2, parent_id=A1)
        self.event(type="agent_progress", agent_id=A1, status="running")
        running = self.run_doc()
        self.assertEqual(running["currentTask"], "CRM analyst: Check the pipeline")
        self.assertEqual(running["agents"][A2]["parentId"], A1)
        self.assertEqual(running["delegationDepth"], 2)
        self.event(type="agent_progress", agent_id=A1, status="retrying", attempt=1)
        self.event(type="agent_progress", agent_id=A1, status="retrying", attempt=1)  # repeated: counted once
        self.assertEqual(self.run_doc()["retryCount"], 1)
        self.model_call(agent=A2, error=TimeoutError("slow"), depth=2)
        self.event(type="collaboration", agent_id=A1, kind="specialist", status="granted")
        self.event(type="stage", stage="verifying")
        self.assertEqual(self.run_doc()["status"], "verifying")
        monitoring.delegated_report(report(denied=1))
        monitoring.finish("r1", ORG)
        run = self.run_doc()
        self.assertEqual(run["status"], "partially_completed")  # not "completed" because the turn returned
        self.assertEqual((run["agents"][A1]["status"], run["agents"][A2]["status"]), ("completed", "failed"))
        self.assertNotIn(ROOT, run["agents"])
        self.assertIsNone(run["agents"][A1]["parentId"])
        self.assertEqual(run["budget"], {**run["budget"], "limit": 2.0, "consumed": 0.5, "remaining": 1.5})
        self.assertEqual(run["verification"]["kind"], "automated_review")
        self.assertEqual(run["replanCount"], 1)
        failures = {(f["category"], f["agentInstanceId"]): f for f in self.failures()}
        self.assertEqual(failures[("model_timeout", A2)]["recoveryStatus"], "unresolved")
        task_failure = [f for f in failures.values() if f["source"] == "delegated_task"]
        self.assertEqual([(f["agentInstanceId"], f["taskCompleted"]) for f in task_failure], [(A2, False)])
        self.assertIn(("budget_exhausted", None), failures)

    def test_a_failure_by_an_agent_that_finished_is_recovered_in_a_partial_run(self):
        monitoring.start("r1", ORG)
        self.event(type="agent_created", agent_id=A1, agent="a")
        self.model_call(agent=A1, error=TimeoutError("slow"))
        monitoring.delegated_report(report())
        monitoring.finish("r1", ORG)
        first = [f for f in self.failures() if f["source"] == "llm"]
        self.assertEqual([(f["recoveryStatus"], f["taskCompleted"]) for f in first], [("recovered", True)])

    def test_the_orchestrator_feeds_the_tree(self):
        from app.agent import orchestrator

        monitoring.start("r1", ORG)

        def fake_run(*_args, on_event, **_kwargs):
            on_event({"type": "agent_created", "agent_id": A1, "agent": "a", "depth": 1})
            on_event({"type": "agent_progress", "agent_id": A1, "agent": "a", "status": "running"})
            raise RuntimeError("engine broke")

        with patch.object(orchestrator.dynamic_runner, "run", side_effect=fake_run):
            orchestrator._delegate(
                {"messages": [{"role": "user", "content": "x"}], "request_id": "r1", "organization_id": ORG},
                None, None, None, {}, None, {},
            )
        self.assertEqual(self.run_doc()["agents"][A1]["status"], "running")


class RealEngineTests(MonitoringDbTest):
    """The real orchestrator, dynamic engine and event shapes, with fake models
    (the Phase 4 end-to-end harness), so a changed event can't go unnoticed."""

    def test_a_real_delegation_with_one_failed_task(self):
        from app.agent.dynamic import execution_report
        from tests.phase4_harness import ORG as ENGINE_ORG, entry, plan
        from tests.test_dynamic_agents_phase4_e2e import Scenario, lookup

        real_build = execution_report.build
        built = []

        def build(**kwargs):
            document = real_build(**kwargs)
            built.append(document)
            monitoring.delegated_report(document)  # what save() does first; the harness replaces save()
            return document

        monitoring.start("r-e2e", ENGINE_ORG, user_id="u1")
        with patch.object(execution_report, "build", side_effect=build):
            scenario = Scenario(
                plan(entry("find", "crm", tools=("crm_contact",)),
                     entry("background", "research", tools=("search_business_context",)),
                     required=("crm_records", "business_knowledge_search")),
                {"find": lookup("crm_contact", "Acme has 2 contacts.", {"action": "list"}),
                 "background": ValueError("this task breaks")},
                {"crm_contact": "2 contacts for Acme"},
            ).run()
        self.assertTrue(scenario.reply.startswith("FINAL ANSWER"))  # then HaiVE's own "Not completed" note
        monitoring.finish("r-e2e", ENGINE_ORG)
        run = self.run_doc("r-e2e", ENGINE_ORG)
        agents = {a["name"]: a for a in run["agents"].values()}
        self.assertEqual(
            {name: a["status"] for name, a in agents.items()}, {"find": "completed", "background": "failed"}
        )
        self.assertEqual({a["parentId"] for a in agents.values()}, {None})
        self.assertEqual(run["executionType"], "delegated_chat")
        self.assertEqual(sorted(run["specialists"]), sorted({a["specialist"] for a in agents.values() if a["specialist"]}))
        self.assertTrue(run["specialists"])
        failed = self.failures(executionId="r-e2e", source="delegated_task")
        self.assertEqual([f["agentInstanceId"] for f in failed], [agents["background"]["agentId"]])
        # With fake models nothing is metered, so the engine writes no final report:
        # the live events alone must still not call this a success.
        self.assertEqual((built, run["status"]), ([], "partially_completed"))


class WorkflowTests(MonitoringDbTest):
    def workflow(self, status, steps, reason=None, segments=(), revisions=()):
        return {
            "_id": "wf-1", "organizationId": ORG, "userId": USER, "conversationId": "", "agentId": None,
            "status": status, "statusReason": reason, "steps": steps, "segments": list(segments),
            "revisions": list(revisions), "revision": len(revisions), "createdAt": time.time() - 60,
            "budget": {"limitUsd": 2.0, "spentUsd": 0.5, "tokensUsed": 10, "modelCalls": 2}, "feedback": None,
        }

    @staticmethod
    def step(step_id, status, attempts=1, failure=None, approval=None):
        return {"id": step_id, "title": f"Step {step_id}", "status": status, "attempts": attempts,
                "failure": failure, "approval": approval, "action": None, "dependsOn": [], "specialistName": ""}

    def test_approval_waiting_replans_retries_and_the_run_segment(self):
        monitoring.start("seg-1", ORG, execution_type="workflow_run", parent_id="wf-1", workflow_id="wf-1")
        segment = {"requestId": "seg-1", "endedAt": time.time(), "status": "finished"}
        monitoring.workflow_saved(self.workflow(
            "awaiting_approval",
            [self.step("s1", "completed", attempts=2),
             self.step("s2", "awaiting_approval", approval={"decision": None})],
            segments=[segment], revisions=[{"at": 1}],
        ))
        run = self.run_doc("wf-1")
        self.assertEqual((run["status"], run["approvalStatus"], run["replanCount"], run["retryCount"]),
                         ("waiting_for_approval", "pending", 1, 1))
        self.assertEqual(run["progress"], {"done": 1, "total": 2, "unit": "steps"})
        self.assertIsNotNone(run["waitingSince"])
        self.assertIsNone(run["endedAt"])
        self.assertEqual(self.run_doc("seg-1")["status"], "completed")  # that run did its part
        time.sleep(0.05)
        monitoring.workflow_saved(self.workflow(
            "completed",
            [self.step("s1", "completed", attempts=2),
             self.step("s2", "completed", approval={"decision": "approve"})],
            segments=[segment],
        ))
        run = self.run_doc("wf-1")
        self.assertEqual((run["status"], run["approvalStatus"]), ("completed", "approve"))
        self.assertGreaterEqual(run["approvalWaitMs"], 40)
        self.assertIsNone(run["waitingSince"])
        self.assertIsNotNone(run["endedAt"])
        self.assertEqual(self.db[config.RUNS].count_documents({"executionId": "wf-1"}), 1)

    def test_failed_steps_and_failed_planning(self):
        monitoring.workflow_saved(self.workflow(
            "failed", [self.step("s1", "failed", failure={"category": "verification_failed"})],
        ))
        monitoring.workflow_saved(self.workflow(
            "failed", [self.step("s1", "failed", failure={"category": "verification_failed"})],
        ))  # saved twice: one record
        [failure] = self.failures()
        self.assertEqual((failure["category"], failure["recoveryStatus"], failure["occurrences"]),
                         ("verification", "unresolved", 1))
        monitoring.workflow_saved({**self.workflow("failed", [], reason="invalid_plan"), "_id": "wf-2"})
        self.assertEqual([f["category"] for f in self.failures(executionId="wf-2")], ["planning"])

    def test_paused_runs(self):
        monitoring.workflow_saved(self.workflow("paused", [], reason="time_limit"))
        self.assertEqual(self.run_doc("wf-1")["status"], "timed_out")
        monitoring.workflow_saved(self.workflow("paused", [], reason="interrupted"))
        self.assertEqual(self.run_doc("wf-1")["status"], "interrupted")

    def test_the_workflow_store_reports_each_saved_change(self):
        from app.agent.autonomy import store

        with patch.object(store, "_collection", return_value=self.db.agent_workflows):
            doc = store.new_document(organization_id=ORG, user_id=USER, conversation_id="", agent_id=None,
                                     goal="SECRET GOAL", retention_days=30)
            store.insert(doc)
            self.assertEqual(self.run_doc(doc["_id"])["status"], "planning")
            doc["status"] = store.CANCELLED
            store.save_change(doc)
        run = self.run_doc(doc["_id"])
        self.assertEqual(run["status"], "cancelled")
        self.assertNotIn("SECRET GOAL", str(run))


class ChatRouteTests(MonitoringDbTest):
    """The real chat route functions; billing, history and the agent run are faked."""

    def setUp(self):
        super().setUp()
        from app.agent.personas import Persona

        self.behaviour = lambda state: {"messages": [], "tools_used": [], "suggestions": []}
        self.closed = []

        def run_agent(state):
            self.request_id = state["request_id"]
            return self.behaviour(state)

        for item in (
            patch("app.routes.chat.billing_client.reserve"),
            patch("app.routes.chat.billing_client.settle", side_effect=lambda *a: self.closed.append("settle")),
            patch("app.routes.chat.billing_client.release", side_effect=lambda *a: self.closed.append("release")),
            patch("app.routes.chat.run_agent", side_effect=run_agent),
            patch("app.routes.chat.resolve_persona", return_value=Persona(None, None, None)),
            patch("app.routes.chat._build_messages", return_value=[]),
            patch("app.routes.chat._system_prompt_with_memory", return_value=None),
            patch("app.routes.chat._with_attachments", return_value=None),
            patch("app.routes.chat._extract_memory_in_background"),
            patch("app.routes.chat.final_text", return_value="reply"),
        ):
            item.start()
            self.addCleanup(item.stop)

    def ask(self, route):
        from app.models.schemas import ChatRequest

        payload = ChatRequest(user_id=USER, conversation_id="conv-1", message="hello")
        response = route(payload, {"sub": USER, "organizationId": ORG})
        if not hasattr(response, "body_iterator"):
            return response.reply

        async def read():
            return "".join([part async for part in response.body_iterator])

        return asyncio.run(read())

    def test_completed_and_failed_turns_both_routes(self):
        from app.routes import chat

        self.assertEqual(self.ask(chat.chat), "reply")
        self.assertEqual(self.run_doc(self.request_id)["status"], "completed")
        self.assertIn('"type": "done"', self.ask(chat.chat_stream))
        self.assertEqual(self.run_doc(self.request_id)["status"], "completed")

        def fail(_state):
            raise RuntimeError("model exploded")

        self.behaviour = fail
        with self.assertRaises(RuntimeError):
            self.ask(chat.chat)
        self.assertEqual(self.run_doc(self.request_id)["status"], "failed")
        self.assertIn('"type": "error"', self.ask(chat.chat_stream))
        self.assertEqual(self.run_doc(self.request_id)["status"], "failed")

    def test_a_cancelled_turn(self):
        from app.agent import cancellation
        from app.agent import orchestrator
        from app.routes import chat

        def cancelled(state):
            def invoke(inner):
                cancellation.request_cancel("conv-1", USER, ORG)
                return {"messages": [], "tools_used": []}

            with patch.object(orchestrator.trivial_router, "trivial_plan",
                              return_value={"mode": "simple", "assignments": []}), patch.object(
                orchestrator, "get_graph"
            ) as graph, patch.object(orchestrator, "_reflect", side_effect=lambda s, m, t: {"messages": m, "tools_used": t}), patch.object(
                orchestrator, "_attach_suggestions", side_effect=lambda s, r: {**r, "suggestions": []}
            ):
                graph.return_value.invoke.side_effect = invoke
                return orchestrator.run(state)

        self.behaviour = cancelled
        self.ask(chat.chat)
        self.assertEqual(self.run_doc(self.request_id)["status"], "cancelled")


class FakeObservation:
    def __init__(self, client, name, parent, trace_id, metadata):
        self.client, self.name, self.parent, self.trace_id = client, name, parent, trace_id
        self.metadata, self.ended, self.updates = metadata, False, []
        self.id = f"span-{len(client.spans) + 1}"
        client.spans.append(self)

    def start_observation(self, *, name, as_type, metadata=None):
        return FakeObservation(self.client, name, self.id, self.trace_id, metadata)

    def update(self, **kwargs):
        self.updates.append(kwargs)

    def end(self):
        self.ended = True


class FakeLangfuse:
    def __init__(self):
        self.spans, self.calls, self.url_lookups = [], [], 0
        self.url_error = None

    @staticmethod
    def create_trace_id(*, seed):
        from langfuse import Langfuse

        return Langfuse.create_trace_id(seed=seed)

    def start_observation(self, *, name, as_type, trace_context, metadata=None):
        return FakeObservation(self, name, trace_context.get("parent_span_id"), trace_context["trace_id"], metadata)

    def start_as_current_observation(self, **kwargs):
        from contextlib import nullcontext

        self.calls.append(kwargs)

        class Generation:
            trace_id = (kwargs.get("trace_context") or {}).get("trace_id", "f" * 32)

        return nullcontext(Generation())

    def get_trace_url(self, *, trace_id):
        self.url_lookups += 1
        if self.url_error:
            raise self.url_error
        return f"https://lf.example/trace/{trace_id}"


class LangfuseTraceTests(MonitoringDbTest):
    def setUp(self):
        super().setUp()
        self.langfuse = FakeLangfuse()
        self.settings = langfuse_config.LangfuseSettings("pk", "sk", "https://lf.example", 100, True)
        item = patch.object(
            langfuse_config, "_get_client_and_settings", side_effect=lambda: (self.langfuse, self.settings)
        )
        item.start()
        self.addCleanup(item.stop)

    def generate(self, request_id="r1", organization_id=ORG, agent=None, error=None):
        return langfuse_config.record_llm_generation(
            "chat", organization_id=organization_id, user_id=USER, conversation_id="c", request_id=request_id,
            provider="anthropic", model="m", input_tokens=1, output_tokens=1, cost_usd=0.1, success=error is None,
            error=error, agent_instance_id=agent,
        )

    def test_one_trace_per_execution_with_nested_agents(self):
        monitoring.start("r1", ORG, user_id=USER)
        monitoring.agent_event("r1", ORG, {"type": "agent_created", "agent_id": A1, "agent": "Analyst", "depth": 1})
        first, url = self.generate()
        second, _ = self.generate(agent=A1)
        third, _ = self.generate(agent=A1)
        langfuse_config.record_tool_span(
            "crm_deal", organization_id=ORG, user_id=USER, conversation_id="c", success=True, request_id="r1",
            agent_instance_id=A1,
        )
        self.assertEqual({first, second, third}, {first})
        self.assertIn(first, url)
        roots = [s for s in self.langfuse.spans if s.name == "agent.execution"]
        agents = [s for s in self.langfuse.spans if s.name == "agent:Analyst"]
        self.assertEqual((len(roots), len(agents), agents[0].parent), (1, 1, roots[0].id))
        parents = [c["trace_context"]["parent_span_id"] for c in self.langfuse.calls]
        self.assertEqual(parents, [roots[0].id, agents[0].id, agents[0].id, agents[0].id])
        self.assertEqual(roots[0].metadata["organizationId"], ORG)
        self.assertEqual(roots[0].metadata["executionId"], "r1")
        self.assertFalse(roots[0].ended)
        monitoring.finish("r1", ORG)
        writer.flush()
        self.assertTrue(all(s.ended for s in self.langfuse.spans))
        self.assertEqual(roots[0].updates[-1]["metadata"]["executionStatus"], "completed")

    def test_parallel_calls_open_one_parent_span(self):
        monitoring.start("r1", ORG)
        threads = [threading.Thread(target=self.generate) for _ in range(12)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(len([s for s in self.langfuse.spans if s.name == "agent.execution"]), 1)

    def test_organizations_never_share_a_trace_and_workflow_runs_do(self):
        mine, _ = self.generate("same-id", ORG)
        theirs, _ = self.generate("same-id", OTHER_ORG)
        self.assertNotEqual(mine, theirs)
        for segment in ("seg-1", "seg-2"):
            monitoring.start(segment, ORG, workflow_id="wf-9", parent_id="wf-9", execution_type="workflow_run")
        self.assertEqual(self.generate("seg-1")[0], self.generate("seg-2")[0])

    def test_sampling_keeps_or_drops_a_whole_trace(self):
        self.settings.sampling_rate = 50
        kept = []
        for index in range(60):
            first, second = self.generate(f"id-{index}")[0], self.generate(f"id-{index}")[0]
            self.assertEqual(first is None, second is None)
            kept.append(first is not None)
        self.assertTrue(0 < sum(kept) < 60)

    def test_an_unreachable_langfuse_keeps_the_trace_id_and_is_not_asked_again_at_once(self):
        self.langfuse.url_error = ConnectionError("down")
        first = self.generate()
        second = self.generate()
        self.assertIsNotNone(first[0])
        self.assertIsNone(first[1])
        self.assertIsNotNone(second[0])
        self.assertEqual(self.langfuse.url_lookups, 1)

    def test_a_broken_client_costs_only_the_trace(self):
        self.langfuse.start_observation = None  # any use of it raises
        monitoring.start("r1", ORG)
        trace_id, _ = self.generate()
        self.assertIsNotNone(trace_id)  # recorded the old way

    def test_a_failed_call_is_redacted_on_its_trace(self):
        self.generate(error="401 for sk-ant-api03-" + "a" * 30)
        self.assertNotIn("sk-ant-api03", self.langfuse.calls[-1]["status_message"])


class RealLangfuseSdkTests(MonitoringDbTest):
    """The installed SDK, pointed at a port nothing listens on."""

    def test_unavailable_langfuse_with_the_real_sdk(self):
        from langfuse import Langfuse

        client = Langfuse(public_key="pk-lf-test-phase7", secret_key="sk-lf-test-phase7",
                          base_url="http://127.0.0.1:9", timeout=1)
        self.addCleanup(client.shutdown)
        settings_ = langfuse_config.LangfuseSettings("pk", "sk", "http://127.0.0.1:9", 100, True)
        monitoring.start("r1", ORG)
        with patch.object(langfuse_config, "_get_client_and_settings", return_value=(client, settings_)):
            with tracing.traced_llm_call("chat", organization_id=ORG, provider="anthropic", model="m",
                                         request_id="r1", agent_instance_id=A1) as usage:
                usage.update(input_tokens=1, output_tokens=1)
                answer = "the answer"
        self.assertEqual(answer, "the answer")
        monitoring.finish("r1", ORG)
        self.assertEqual(self.run_doc()["status"], "completed")
        row = self.db.agent_executions.find_one({"requestId": "r1"})
        self.assertEqual(row["langfuseTraceId"], Langfuse.create_trace_id(seed=f"{ORG}:r1"))


if __name__ == "__main__":
    unittest.main()
