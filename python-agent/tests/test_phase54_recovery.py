"""Phase 5.4: failure recovery without duplicate business actions. Models,
tools and billing are faked."""

import threading
import time
import unittest
from unittest.mock import patch

import requests

from tests.phase5_harness import (
    ORG, OTHER_ORG, OTHER_USER, USER, WorkflowTest, action_step, raw_plan, read_step, reply, task_of,
)

from app.agent.autonomy import actions, config, recovery, service, views

EMAIL = {"to": "boss@example.com", "subject": "S", "body": "B"}
SECRET = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"


class Crash(BaseException):
    """The process dying: nothing may catch it."""


def mail_plan(*extra):
    return raw_plan(action_step("mail", payload=dict(EMAIL)), *extra)


class RecoveryTest(WorkflowTest):
    def expire_lease(self, workflow):
        self.db.agent_workflows.update_one({"_id": workflow["_id"]}, {"$set": {"run.leaseExpiresAt": 0}})

    def crash_during(self, workflow, operation):
        """Runs `operation` as a run that dies part way: its thread vanishes and
        nothing after the crash happens, billing included."""
        with patch("app.agent.autonomy.service._billed_run") as billed:
            def dead_run(doc, segment, run_id):
                from contextlib import contextmanager

                from app.agent.dynamic import spend_ledger

                @contextmanager
                def context():
                    with spend_ledger.execution(
                        segment.request_id,
                        lambda: spend_ledger.for_limits(segment.request_id, segment.resolved, max_cost_usd=100),
                    ) as ledger:
                        yield ledger, threading.Event(), time.monotonic() + 60, []

                return context()

            billed.side_effect = dead_run
            with self.assertRaises(Crash):
                operation()

    # --- write outcomes ---------------------------------------------------------

    def test_a_timeout_during_a_write_is_unknown_and_never_retried(self):
        def timeout(name, payload, context):
            raise requests.Timeout("read timed out")

        self.tool = timeout
        done = self.approve(self.run_workflow(mail_plan()), "mail")
        mail = self.step(done, "mail")
        self.assertEqual((mail["status"], mail["verified"]), ("unknown", False))
        self.assertEqual(len(self.tool_calls), 1)
        self.assertIn("Outcome unknown", done["finalResult"])
        with self.assertRaises(service.ServiceError):
            service.retry(self.actor, done["_id"])  # a plain retry never touches it
        self.assertEqual(len(self.tool_calls), 1)

    def test_an_unknown_write_needs_a_confirmation_and_a_second_approval(self):
        self.tool = lambda *a: "Failed to send email: connection reset"
        done = self.approve(self.run_workflow(mail_plan()), "mail")
        step_id = self.step(done, "mail")["id"]
        self.tool = lambda name, payload, context: f"Email sent to {payload['to']}."
        waiting = service.retry(self.actor, done["_id"], step_id, confirm_not_performed=True)
        self.assertEqual(waiting["status"], "awaiting_approval")
        self.assertTrue(self.step(waiting, "mail")["action"]["repeatRequired"])
        self.assertEqual(len(self.tool_calls), 1)
        with self.assertRaises(service.ServiceError) as caught:
            self.approve(waiting, "mail")
        self.assertEqual(caught.exception.code, "repeat_confirmation_required")
        final = self.approve(waiting, "mail", allow_repeat=True)
        self.assertEqual(final["status"], "completed")
        self.assertEqual(len(self.tool_calls), 2)

    def test_a_failed_write_is_never_reported_as_done(self):
        cases = {
            "Stub: would email boss@example.com with subject 'S'.": "failed",
            "Tool 'send_email' is not permitted in this context.": "failed",
            "Invalid input for 'send_email': x": "failed",
            "Something unexpected happened": "unknown",
            "": "unknown",
        }
        for output, status in cases.items():
            with self.subTest(output=output):
                self.setUp()
                self.tool = lambda *a: output
                done = self.approve(self.run_workflow(mail_plan()), "mail")
                self.assertEqual(self.step(done, "mail")["status"], status)
                self.assertNotEqual(done["status"], "completed")
                self.assertFalse(self.step(done, "mail")["verified"])

    def test_the_tools_replies_are_interpreted_conservatively(self):
        crm = {
            'Task created in Zoho CRM (id 5): "x".': actions.SUCCEEDED,
            "PREVIEW — not created yet.": actions.NOT_PERFORMED,
            "Zoho rejected this request (HTTP 401) — it may need to be reconnected.": actions.NOT_PERFORMED,
            "Zoho couldn't create the task (HTTP 400): bad": actions.NOT_PERFORMED,
            "Zoho couldn't create the task (HTTP 502): bad gateway": actions.UNKNOWN,
            "Zoho couldn't create the task: unknown error": actions.UNKNOWN,
            "Tool 'crm_create_task' failed: the external service request failed or timed out.": actions.UNKNOWN,
        }
        for output, expected in crm.items():
            with self.subTest(output=output):
                self.assertEqual(actions.interpret("crm_create_task", output).state, expected)
        limited = actions.interpret("send_email", "Tool 'send_email' rate limit exceeded — try again in a minute.")
        self.assertEqual((limited.state, limited.retryable), (actions.NOT_PERFORMED, True))

    def test_a_refusal_before_writing_is_retried_within_the_limit(self):
        self.limits = {"max_retries": 1}
        replies = iter(["Tool 'send_email' rate limit exceeded — try again in a minute.",
                        "Email sent to boss@example.com."])
        self.tool = lambda *a: next(replies)
        done = self.approve(self.run_workflow(mail_plan()), "mail")
        self.assertEqual(done["status"], "completed")
        self.assertEqual(len(self.tool_calls), 2)
        self.assertIn("retried", [r["kind"] for r in done["recovery"]])

    def test_retries_of_a_refused_write_stop_at_the_limit(self):
        self.limits = {"max_retries": 1}
        self.tool = lambda *a: "Tool 'send_email' rate limit exceeded — try again in a minute."
        done = self.approve(self.run_workflow(mail_plan()), "mail")
        self.assertEqual(self.step(done, "mail")["status"], "failed")
        self.assertEqual(len(self.tool_calls), 2)

    # --- duplicate prevention ----------------------------------------------------

    def test_the_same_write_in_another_workflow_needs_an_explicit_repeat(self):
        self.approve(self.run_workflow(mail_plan()), "mail")
        second = self.run_workflow(mail_plan())
        mail = self.step(second, "mail")
        self.assertTrue(mail["action"]["repeatRequired"])
        self.assertTrue(any("already performed" in w for w in mail["action"]["warnings"]))
        with self.assertRaises(service.ServiceError):
            self.approve(second, "mail")
        self.assertEqual(len(self.tool_calls), 1)
        self.assertEqual(self.approve(second, "mail", allow_repeat=True)["status"], "completed")
        self.assertEqual(len(self.tool_calls), 2)

    def test_two_approvals_made_before_either_ran_send_once(self):
        first, second = self.run_workflow(mail_plan()), self.run_workflow(mail_plan())
        self.approve(first, "mail")
        again = self.approve(second, "mail")  # approved without knowing about the first
        self.assertEqual(len(self.tool_calls), 1)
        self.assertEqual(again["status"], "awaiting_approval")
        self.assertIn("duplicate_prevented", [r["kind"] for r in again["recovery"]])

    def test_a_duplicate_is_recognised_however_it_is_spelled(self):
        self.assertEqual(
            actions.fingerprint("send_email", {**EMAIL, "to": " Boss@Example.com "}),
            actions.fingerprint("send_email", EMAIL),
        )
        self.assertNotEqual(actions.payload_hash("send_email", {**EMAIL, "body": "b"}),
                            actions.payload_hash("send_email", EMAIL))

    def test_only_one_of_two_simultaneous_claims_wins(self):
        barrier, results = threading.Barrier(2), []

        def claim(workflow_id):
            barrier.wait()
            results.append(actions.claim(ORG, USER, workflow_id, "s1", "send_email", EMAIL, allow_repeat=False)[0])

        with patch("app.agent.autonomy.actions.prior_execution", return_value=None):
            threads = [threading.Thread(target=claim, args=(w,)) for w in ("wf-1", "wf-2")]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertEqual(sum(r is not None for r in results), 1)

    def test_a_call_still_executing_is_never_overridden(self):
        actions.claim(ORG, USER, "wf-1", "s1", "send_email", EMAIL, allow_repeat=False)
        record, standing = actions.claim(ORG, USER, "wf-2", "s1", "send_email", EMAIL, allow_repeat=True)
        self.assertIsNone(record)
        self.assertEqual(standing["state"], actions.EXECUTING)

    def test_another_organizations_actions_do_not_count_as_duplicates(self):
        self.approve(self.run_workflow(mail_plan()), "mail")
        self.assertIsNone(actions.prior_execution(OTHER_ORG, "send_email", EMAIL))
        self.assertIsNotNone(actions.claim(OTHER_ORG, USER, "wf-x", "s1", "send_email", EMAIL, allow_repeat=False)[0])

    # --- interrupted runs ----------------------------------------------------------

    def test_a_crash_during_a_read_resumes_from_the_last_checkpoint(self):
        def leaf(state):
            if task_of(state) == "task b":
                raise Crash()
            return reply("ok")

        self.leaf = leaf
        workflow = self.create_planned(raw_plan(read_step("a"), read_step("b", depends_on=["a"])))
        self.crash_during(workflow, lambda: service.start(self.actor, workflow["_id"]))
        self.assertEqual(self.db.agent_workflows.find_one({"_id": workflow["_id"]})["status"], "running")
        self.expire_lease(workflow)
        with patch("app.agent.dynamic.usage_tracker.current_usage", return_value=(500, 0.02)):
            recovered = self.reload(workflow)
        self.assertEqual((recovered["status"], recovered["statusReason"]), ("paused", "interrupted"))
        self.assertEqual([s["status"] for s in recovered["steps"]], ["completed", "pending"])
        # The dead run's spend counts, and its hold is closed.
        self.assertGreaterEqual(recovered["budget"]["spentUsd"], 0.02)
        self.assertIn(recovered["segments"][-1]["requestId"], self.billing.of("settle"))
        self.leaf = lambda state: reply("ok")
        self.assertEqual(service.start(self.actor, workflow["_id"])["status"], "completed")
        self.assertEqual(self.leaf_tasks().count("task a"), 1)

    def create_planned(self, plan):
        self.plan = plan
        return self.create()

    def test_a_live_run_is_not_taken_over(self):
        workflow = self.create_planned(raw_plan(read_step("a")))
        with patch("app.agent.autonomy.service._spawn"):
            service.start(self.actor, workflow["_id"])
        self.assertEqual(self.reload(workflow)["status"], "running")

    def test_a_crash_after_a_write_was_sent_never_sends_it_again(self):
        waiting = self.run_workflow(mail_plan())

        def send_then_die(name, payload, context):
            raise Crash()  # the provider may have accepted it

        self.tool = send_then_die
        self.crash_during(waiting, lambda: self.approve(waiting, "mail"))
        self.expire_lease(waiting)
        recovered = self.reload(waiting)
        self.assertEqual(self.step(recovered, "mail")["status"], "unknown")
        self.assertIn("outcome_unknown", [r["kind"] for r in recovered["recovery"]])
        self.tool = lambda *a: "Email sent to boss@example.com."
        with self.assertRaises(service.ServiceError):
            service.start(self.actor, waiting["_id"]) if recovered["status"] == "paused" else None
            service.retry(self.actor, waiting["_id"])
        self.assertEqual(len(self.tool_calls), 1)

    def test_a_crash_after_the_success_was_recorded_reconciles_it(self):
        waiting = self.run_workflow(mail_plan())
        with patch("app.agent.autonomy.executor.recovery.mark_unknown", side_effect=AssertionError):
            real_finish = actions.finish

            def finish_then_die(record_id, state, message):
                real_finish(record_id, state, message)
                raise Crash()

            with patch("app.agent.autonomy.actions.finish", side_effect=finish_then_die):
                self.crash_during(waiting, lambda: self.approve(waiting, "mail"))
        self.expire_lease(waiting)
        recovered = self.reload(waiting)
        mail = self.step(recovered, "mail")
        self.assertEqual((mail["status"], mail["verified"]), ("completed", True))
        self.assertIn("reconciled", [r["kind"] for r in recovered["recovery"]])
        self.assertEqual(len(self.tool_calls), 1)

    def test_a_crash_before_the_call_asks_for_approval_again(self):
        waiting = self.run_workflow(mail_plan())
        with patch("app.agent.autonomy.actions.claim", side_effect=Crash()):
            self.crash_during(waiting, lambda: self.approve(waiting, "mail"))
        row = self.db.agent_workflows.find_one({"_id": waiting["_id"]})
        row["steps"][0]["status"] = "running"
        self.db.agent_workflows.update_one(
            {"_id": waiting["_id"]}, {"$set": {"steps": row["steps"], "run.leaseExpiresAt": 0}}
        )
        recovered = self.reload(waiting)
        self.assertEqual(self.step(recovered, "mail")["status"], "pending")
        again = service.start(self.actor, waiting["_id"])
        self.assertEqual(again["status"], "awaiting_approval")
        self.assertEqual(self.tool_calls, [])

    def test_an_unexpected_error_in_a_run_keeps_finished_work_and_closes_billing(self):
        with patch("app.agent.autonomy.executor._final_result", side_effect=RuntimeError("bug")):
            paused = self.run_workflow(raw_plan(read_step("a")))
        self.assertEqual((paused["status"], paused["statusReason"]), ("paused", "internal_error"))
        self.assertEqual(self.step(paused, "a")["status"], "completed")
        self.assertEqual(sorted(self.billing.of("settle") + self.billing.of("release")),
                         sorted(self.billing.of("reserve")))

    # --- model failures and partial results --------------------------------------

    def test_a_transient_failure_is_retried_by_the_engine(self):
        self.limits = {"max_retries": 1}
        attempts = []

        def flaky(state):
            attempts.append(1)
            if len(attempts) == 1:
                raise requests.ConnectionError("dropped")
            return reply("ok")

        self.leaf = flaky
        done = self.run_workflow(raw_plan(read_step("a")))
        self.assertEqual(done["status"], "completed")
        self.assertEqual(len(attempts), 2)

    def test_a_permanent_failure_is_not_retried(self):
        def broken(state):
            raise ValueError("bad request")

        self.leaf = broken
        self.run_workflow(raw_plan(read_step("a")))
        self.assertEqual(len(self.leaf_states), 1)

    def test_a_partial_failure_reports_exactly_what_is_missing(self):
        def leaf(state):
            if task_of(state) == "task bad":
                raise PermissionError(f"denied for token {SECRET}")
            return reply("good result")

        self.leaf = leaf
        done = self.run_workflow(raw_plan(
            read_step("good"), read_step("bad", tools=["crm_quote"]),
            read_step("needs bad", depends_on=["bad"]),
        ))
        self.assertEqual(done["status"], "partially_completed")
        statuses = {s["title"]: s["status"] for s in done["steps"]}
        self.assertEqual(statuses, {"good": "completed", "bad": "failed", "needs bad": "blocked"})
        self.assertIn("**Not completed:**", done["finalResult"])
        self.assertIn("bad (Your access doesn't allow this step.)", done["finalResult"])
        self.assertIn("good result", done["finalResult"])
        # The user gets fixed text; the detail is redacted and kept apart.
        public = repr(views.public(done))
        self.assertNotIn(SECRET, public)
        self.assertNotIn("denied for token", public)
        details = repr(views.diagnostics(done))
        self.assertIn("denied for token", details)
        self.assertNotIn(SECRET, details)

    def test_diagnostics_are_for_this_organizations_admins_only(self):
        done = self.run_workflow(raw_plan(read_step("a")))
        admin = service.Actor(ORG, OTHER_USER, ("admin",))
        shown = views.diagnostics(service.diagnostics(admin, done["_id"]))
        for private in ("goal", "result", "finalResult"):
            self.assertNotIn(private, shown)
        with self.assertRaises(service.ServiceError) as caught:
            service.diagnostics(service.Actor(ORG, USER, ("manager",)), done["_id"])
        self.assertEqual(caught.exception.status, 403)
        with self.assertRaises(service.ServiceError) as caught:
            service.diagnostics(service.Actor(OTHER_ORG, USER, ("owner",)), done["_id"])
        self.assertEqual(caught.exception.status, 404)

    def test_a_failed_final_summary_still_returns_the_results(self):
        self.synthesis = RuntimeError("model down")
        done = self.run_workflow(raw_plan(read_step("a"), read_step("b", tools=["crm_quote"])))
        self.assertEqual(done["status"], "completed")
        self.assertIn("result of task a", done["finalResult"])
        self.assertIn("result of task b", done["finalResult"])

    def test_retry_resumes_only_what_failed_up_to_the_attempt_limit(self):
        def leaf(state):
            if task_of(state) == "task bad":
                raise PermissionError("no")
            return reply("ok")

        self.leaf = leaf
        done = self.run_workflow(raw_plan(read_step("good"), read_step("bad", tools=["crm_quote"])))
        for _ in range(config.MAX_STEP_ATTEMPTS - 1):
            done = service.retry(self.actor, done["_id"])
        with self.assertRaises(service.ServiceError):
            service.retry(self.actor, done["_id"])
        self.assertEqual(self.leaf_tasks().count("task good"), 1)
        self.assertEqual(self.leaf_tasks().count("task bad"), config.MAX_STEP_ATTEMPTS)

    def test_a_reconnected_integration_can_be_retried(self):
        self.unavailable.add("crm_quote")
        done = self.run_workflow(raw_plan(read_step("q", tools=["crm_quote"]), read_step("a")))
        self.assertEqual(self.step(done, "q")["status"], "blocked")
        self.unavailable.clear()
        again = service.retry(self.actor, done["_id"])
        self.assertEqual(again["status"], "completed")
        self.assertEqual(self.leaf_states[-1]["allowed_tools"], ["crm_quote"])

    def test_every_failure_category_has_a_fixed_message(self):
        for category, (_, message) in recovery.FAILURES.items():
            self.assertTrue(message.endswith("."), category)
        self.assertFalse(recovery.failure("something new")["transient"])


if __name__ == "__main__":
    unittest.main()
