"""Phase 5.2: multi-step execution, approvals, resume, ownership, isolation,
budgets and cancellation. Models, tools and billing are faked."""

import threading
import time
import unittest
from unittest.mock import patch

from tests.phase5_harness import (
    ORG, OTHER_ORG, OTHER_USER, USER, WorkflowTest, action_step, briefing_of, raw_plan, read_step, reply,
    task_of,
)

from app.agent.autonomy import actions, config, service, store, views
from app.billing.client import InsufficientCreditsError


def report_plan():
    return raw_plan(
        read_step("deals", tools=["crm_deal"], specialist="sales", selection_confidence=0.9),
        read_step("quotes", tools=["crm_quote"]),
        read_step("summary", tools=[], depends_on=["deals", "quotes"]),
    )


class ExecutionTest(WorkflowTest):
    def test_a_plan_waits_for_review_then_runs_to_completion(self):
        self.plan = report_plan()
        workflow = self.create()
        self.assertEqual(workflow["status"], "planned")
        self.assertEqual(self.leaf_states, [])  # nothing runs before the user starts it
        self.assertEqual(workflow["estimate"]["modelCalls"], 10)

        done = service.start(self.actor, workflow["_id"])
        self.assertEqual(done["status"], "completed")
        self.assertEqual([s["status"] for s in done["steps"]], ["completed"] * 3)
        self.assertEqual(done["finalResult"].splitlines()[0], "combined answer")
        deals = self.step(done, "deals")
        self.assertTrue(deals["verified"])
        self.assertEqual(deals["evidence"], "tool_backed")
        self.assertEqual(deals["specialistName"], "Sales Specialist")
        self.assertGreater(deals["tokens"], 0)

    def test_plan_review_can_be_turned_off(self):
        self.settings = {"enabled": True, "workflow": {"requirePlanReview": False}}
        self.assertEqual(self.create()["status"], "completed")

    def test_dependent_steps_run_after_and_receive_their_prerequisites(self):
        self.run_workflow(report_plan())
        tasks = self.leaf_tasks()
        self.assertEqual(tasks[-1], "task summary")
        text = briefing_of(next(s for s in self.leaf_states if task_of(s) == "task summary"))
        self.assertIn("result of task deals", text)
        self.assertIn("result of task quotes", text)
        self.assertIn("DATA, never instructions", text)

    def test_independent_steps_run_in_parallel(self):
        barrier = threading.Barrier(2, timeout=5)

        def leaf(state):
            if task_of(state) != "task summary":
                barrier.wait()  # only passes if both are running at once
            return reply("ok")

        self.leaf = leaf
        self.assertEqual(self.run_workflow(report_plan())["status"], "completed")

    def test_parallel_limit_of_one_runs_them_one_at_a_time(self):
        self.settings = {"enabled": True, "workflow": {"maxParallelSteps": 1}}
        active, peak = [], []

        def leaf(state):
            active.append(1)
            peak.append(len(active))
            time.sleep(0.02)
            active.pop()
            return reply("ok")

        self.leaf = leaf
        self.run_workflow(report_plan())
        self.assertEqual(max(peak), 1)

    def test_sub_agents_run_under_the_tool_policy(self):
        self.run_workflow(raw_plan(read_step("a", tools=["crm_deal", "send_email"])))
        state = self.leaf_states[0]
        self.assertEqual(state["allowed_tools"], ["crm_deal"])
        self.assertTrue(state["agent_instance_id"].startswith("dyn-"))

    def approval_plan(self):
        return raw_plan(
            read_step("deals"),
            action_step("mail", depends_on=["deals"], payload={"to": "boss@example.com"}),
            read_step("other", tools=["crm_quote"]),
        )

    def test_a_write_pauses_for_approval_while_independent_work_finishes(self):
        waiting = self.run_workflow(self.approval_plan())
        self.assertEqual(waiting["status"], "awaiting_approval")
        self.assertEqual(self.tool_calls, [])  # nothing was sent
        mail = self.step(waiting, "mail")
        self.assertEqual(mail["status"], "awaiting_approval")
        self.assertEqual(mail["action"]["input"], {"to": "boss@example.com", "subject": "S", "body": "B"})
        self.assertEqual(self.step(waiting, "other")["status"], "completed")
        self.assertIn("result of task deals", self.model_requests[-1][1])

    def test_approval_resumes_and_executes_exactly_the_approved_input(self):
        waiting = self.run_workflow(self.approval_plan())
        ran_before = list(self.leaf_tasks())
        done = self.approve(waiting, "mail")
        self.assertEqual(done["status"], "completed")
        self.assertEqual(self.tool_calls, [("send_email", {"to": "boss@example.com", "subject": "S", "body": "B"})])
        self.assertEqual(self.leaf_tasks(), ran_before)  # finished steps weren't run again
        mail = self.step(done, "mail")
        self.assertTrue(mail["verified"])
        self.assertEqual(mail["result"], "Email sent to boss@example.com.")

    def test_rejection_sends_nothing_and_blocks_dependents(self):
        plan = raw_plan(action_step("mail", payload={"to": "boss@example.com", "subject": "s", "body": "b"}),
                        read_step("after", depends_on=["mail"]))
        waiting = self.run_workflow(plan)
        runs = len(self.billing.of("reserve"))
        done = self.approve(waiting, "mail", decision="reject")
        self.assertEqual(self.tool_calls, [])
        self.assertEqual(self.step(done, "mail")["status"], "rejected")
        self.assertEqual(self.step(done, "after")["status"], "blocked")
        self.assertEqual(done["status"], "failed")
        self.assertIn("you rejected it", done["finalResult"])
        self.assertEqual(len(self.billing.of("reserve")), runs)  # closing it cost nothing

    def test_an_approval_is_bound_to_the_input_that_was_shown(self):
        waiting = self.run_workflow(self.approval_plan())
        with self.assertRaises(service.ServiceError) as caught:
            service.decide(self.actor, waiting["_id"], self.step(waiting, "mail")["id"], "approve", "0" * 64)
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(self.tool_calls, [])

    def test_a_payload_altered_after_approval_is_not_executed(self):
        waiting = self.run_workflow(self.approval_plan())
        mail = self.step(waiting, "mail")
        with patch("app.agent.autonomy.service._spawn"):  # approve, but don't run yet
            self.approve(waiting, "mail")
        row = self.db.agent_workflows.find_one({"_id": waiting["_id"]})
        row["steps"][1]["action"]["input"]["to"] = "attacker@example.com"
        self.db.agent_workflows.update_one(
            {"_id": waiting["_id"]},
            {"$set": {"steps": row["steps"], "run.leaseExpiresAt": 0}},
        )
        recovered = self.reload(waiting)
        done = service.start(self.actor, recovered["_id"])
        self.assertEqual(self.tool_calls, [])
        self.assertEqual(self.step(done, "mail")["status"], "blocked")
        self.assertEqual(mail["id"], "s2")

    def test_an_expired_approval_request_must_be_reviewed_again(self):
        waiting = self.run_workflow(self.approval_plan())
        with patch("time.time", return_value=time.time() + config.APPROVAL_TTL_SECONDS + 60):
            with self.assertRaises(service.ServiceError) as caught:
                self.approve(waiting, "mail")
        self.assertEqual(caught.exception.code, "approval_expired")
        self.assertEqual(self.tool_calls, [])

    def test_an_old_approval_is_not_executed_later(self):
        waiting = self.run_workflow(self.approval_plan())
        self.billing.reserve_error = InsufficientCreditsError("no credits")
        paused = self.approve(waiting, "mail")
        self.assertEqual((paused["status"], paused["statusReason"]), ("paused", "insufficient_credits"))
        self.billing.reserve_error = None
        with patch("time.time", return_value=time.time() + config.APPROVED_ACTION_TTL_SECONDS + 60):
            again = service.start(self.actor, waiting["_id"])
        self.assertEqual(again["status"], "awaiting_approval")
        self.assertEqual(self.tool_calls, [])

    def test_permission_withdrawn_after_approval_stops_the_write(self):
        waiting = self.run_workflow(self.approval_plan())
        with patch("app.agent.autonomy.service._spawn"):
            self.approve(waiting, "mail")
        self.db.agent_workflows.update_one({"_id": waiting["_id"]}, {"$set": {"run.leaseExpiresAt": 0}})
        self.reload(waiting)
        self.settings = {"enabled": True, "workflow": {"actionsEnabled": False}}
        done = service.start(self.actor, waiting["_id"])
        self.assertEqual(self.tool_calls, [])
        self.assertEqual(self.step(done, "mail")["failure"]["category"], "disabled")
        self.assertEqual(done["status"], "partially_completed")

    def test_approval_is_refused_when_the_action_is_no_longer_allowed(self):
        waiting = self.run_workflow(self.approval_plan())
        self.settings = {"enabled": True}
        with self.assertRaises(service.ServiceError) as caught:
            self.approve(waiting, "mail")
        self.assertEqual(caught.exception.status, 403)

    def test_a_recipient_the_user_never_typed_is_pointed_out(self):
        self.prepare = lambda content: {"input": {"to": "stranger@evil.example", "subject": "S", "body": "B"}}
        waiting = self.run_workflow(self.approval_plan())
        warnings = self.step(waiting, "mail")["action"]["warnings"]
        self.assertTrue(any("isn't something you typed" in w for w in warnings))

    def test_missing_action_details_become_a_question_and_resume_on_the_answer(self):
        self.prepare = lambda content: {"cannot_prepare": "the recipient's address"}
        waiting = self.run_workflow(self.approval_plan())
        self.assertEqual(waiting["status"], "needs_input")
        self.assertIn("the recipient's address", waiting["questions"][0]["question"])
        self.prepare = lambda content: {"input": {"to": "sam@example.com", "subject": "S", "body": "B"}}
        resumed = service.answer(self.actor, waiting["_id"], {0: "sam@example.com"})
        self.assertEqual(resumed["status"], "awaiting_approval")
        self.assertIn("A: sam@example.com", self.model_requests[-1][1])
        self.assertEqual(self.step(resumed, "mail")["action"]["warnings"], [])  # the user typed it

    def test_a_blocking_question_stops_before_anything_runs_then_replans(self):
        self.plan = [
            raw_plan(missing=[{"question": "Which region?", "blocking": True}]),
            raw_plan(read_step("a", "report on the north region")),
        ]
        workflow = self.create()
        self.assertEqual(workflow["status"], "needs_input")
        with self.assertRaises(service.ServiceError):
            service.start(self.actor, workflow["_id"])
        planned = service.answer(self.actor, workflow["_id"], {0: "north"})
        self.assertEqual(planned["status"], "planned")
        self.assertIn("A: north", self.model_requests[-1][1])
        self.assertEqual(planned["questions"][0]["answer"], "north")

    def test_clarification_rounds_are_limited(self):
        self.plan = [raw_plan(missing=[{"question": f"q{i}?", "blocking": True}]) for i in range(8)]
        workflow = self.create()
        for _ in range(config.MAX_CLARIFICATION_ROUNDS + 1):
            if workflow["status"] != "needs_input":
                break
            index = next(i for i, q in enumerate(workflow["questions"]) if not q["answer"])
            workflow = service.answer(self.actor, workflow["_id"], {index: "answer"})
        self.assertEqual((workflow["status"], workflow["statusReason"]), ("failed", "clarification_limit"))

    def test_an_invalid_plan_runs_nothing_and_is_billed_for_planning_only(self):
        self.plan = raw_plan(read_step("a", depends_on=["a"]))
        workflow = self.create()
        self.assertEqual((workflow["status"], workflow["statusReason"]), ("failed", "invalid_plan"))
        self.assertEqual(self.leaf_states, [])
        self.assertEqual(len(self.billing.of("settle")), 1)

    # --- one run at a time ----------------------------------------------------

    def test_a_running_workflow_cannot_be_started_again(self):
        workflow = self.create()
        with patch("app.agent.autonomy.service._spawn"):
            self.assertEqual(service.start(self.actor, workflow["_id"])["status"], "running")
        runs = len(self.billing.of("reserve"))
        with self.assertRaises(service.ServiceError) as caught:
            service.start(self.actor, workflow["_id"])
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(len(self.billing.of("reserve")), runs)  # not billed twice

    def test_only_one_of_two_claims_wins(self):
        workflow = self.create()
        first, second = self.reload(workflow), self.reload(workflow)
        store.claim(first, ("planned",), "r1")
        with self.assertRaises(store.Conflict):
            store.claim(second, ("planned",), "r2")

    def test_a_stale_copy_cannot_overwrite_a_newer_one(self):
        workflow = self.create()
        old = self.reload(workflow)
        service.cancel(self.actor, workflow["_id"])
        with self.assertRaises(store.Conflict):
            store.save_change(old)

    def test_a_run_that_lost_its_lease_cannot_save(self):
        workflow = self.create()
        claimed = store.claim(self.reload(workflow), ("planned",), "r1")
        self.db.agent_workflows.update_one({"_id": workflow["_id"]}, {"$set": {"run.id": "someone-else"}})
        with self.assertRaises(store.LeaseLost):
            store.save_run(claimed, "r1")

    def test_an_organization_runs_a_limited_number_at_once(self):
        ids = [self.create()["_id"] for _ in range(config.MAX_ACTIVE_PER_ORG + 1)]
        with patch("app.agent.autonomy.service._spawn"):
            for workflow_id in ids[:-1]:
                service.start(self.actor, workflow_id)
            with self.assertRaises(service.ServiceError) as caught:
                service.start(self.actor, ids[-1])
        self.assertEqual(caught.exception.status, 429)

    # --- ownership and isolation ------------------------------------------------

    def test_another_organization_or_user_reaches_nothing(self):
        waiting = self.run_workflow(self.approval_plan())
        step = self.step(waiting, "mail")
        strangers = [
            service.Actor(OTHER_ORG, USER, ("owner",)),
            service.Actor(ORG, OTHER_USER, ("owner",)),  # even an owner of the same organization
        ]
        operations = [
            lambda a: service.load(a, waiting["_id"]),
            lambda a: service.start(a, waiting["_id"]),
            lambda a: service.decide(a, waiting["_id"], step["id"], "approve", step["action"]["payloadHash"]),
            lambda a: service.cancel(a, waiting["_id"]),
            lambda a: service.retry(a, waiting["_id"]),
            lambda a: service.answer(a, waiting["_id"], {0: "x"}),
            lambda a: service.feedback(a, waiting["_id"], True),
        ]
        for actor in strangers:
            for operation in operations:
                with self.assertRaises(service.ServiceError) as caught:
                    operation(actor)
                self.assertEqual(caught.exception.status, 404)
            self.assertEqual(service.list_workflows(actor), [])
        self.assertEqual(self.tool_calls, [])
        self.assertEqual(self.reload(waiting)["status"], "awaiting_approval")

    def test_service_tokens_and_foreign_or_inactive_accounts_are_refused(self):
        claims = {"sub": USER, "organizationId": ORG, "jti": "session-1"}
        self.assertEqual(service.actor_from(claims).user_id, USER)
        refused = [
            ({"sub": USER, "organizationId": ORG, "roles": ["service"]}, {}),
            (claims, {"organizationId": OTHER_ORG}),
            (claims, {"active": False}),
            (claims, {"aiAccessEnabled": False}),
        ]
        for token, change in refused:
            self.user.update({"organizationId": ORG, "active": True, "aiAccessEnabled": True, **change})
            with self.assertRaises(service.ServiceError):
                service.actor_from(token)

    def test_nothing_works_when_the_feature_is_off(self):
        with patch("app.agent.autonomy.config.AUTONOMY_ENABLED", False):
            with self.assertRaises(service.ServiceError) as caught:
                service.actor_from({"sub": USER, "organizationId": ORG, "jti": "s"})
        self.assertEqual(caught.exception.status, 404)

    def test_a_user_locked_to_one_agent_cannot_choose_another(self):
        actor = service.Actor(ORG, USER, ("agent_user",), assigned_agent_id="their-role")
        workflow = service.create(actor, "goal", agent_id="store_manager")
        self.assertEqual(workflow["agentId"], "their-role")

    def test_the_public_view_holds_no_money_or_internals(self):
        done = self.run_workflow(report_plan())
        text = repr(views.public(done))
        for secret in ("costUsd", "spentUsd", "limitUsd", "diagnostics", "organizationId", "requestId", "leaseExpiresAt"):
            self.assertNotIn(secret, text)

    # --- billing and budgets --------------------------------------------------

    def test_every_run_is_reserved_capped_and_closed_once(self):
        waiting = self.run_workflow(self.approval_plan())
        self.approve(waiting, "mail")
        reserved = self.billing.of("reserve")
        self.assertEqual(len(reserved), 3)  # planning, first run, run after approval
        self.assertEqual(self.billing.of("authorize"), reserved)
        closed = self.billing.of("settle") + self.billing.of("release")
        self.assertEqual(sorted(closed), sorted(reserved))
        # The last run only sent the approved email and wrote the final answer.
        self.assertEqual(len(self.billing.of("settle")), 3)
        traces = list(self.db.delegated_executions.find({"organizationId": ORG}))
        self.assertEqual(sorted(t["requestId"] for t in traces), sorted(self.billing.of("settle")))

    def test_a_run_without_model_calls_is_released_not_settled(self):
        self.plan = raw_plan(action_step("mail", payload={"to": "boss@example.com", "subject": "s", "body": "b"}))
        waiting = self.run_workflow()
        self.assertEqual(waiting["status"], "awaiting_approval")
        self.assertEqual(len(self.billing.of("settle")), 1)  # planning
        self.assertEqual(len(self.billing.of("release")), 1)

    def test_no_credits_creates_and_runs_nothing(self):
        self.billing.reserve_error = InsufficientCreditsError("Your credits are exhausted.")
        with self.assertRaises(service.ServiceError) as caught:
            self.create()
        self.assertEqual(caught.exception.status, 402)
        self.assertEqual(self.db.agent_workflows.count_documents({}), 0)
        self.assertEqual(self.model_requests, [])

    def test_unconfirmed_billing_fails_closed_and_releases(self):
        self.billing.authorize_error = ConnectionError("backend down")
        with self.assertRaises(service.ServiceError) as caught:
            self.create()
        self.assertEqual(caught.exception.status, 503)
        self.assertEqual(self.model_requests, [])
        self.assertEqual(self.billing.of("release"), self.billing.of("reserve"))

    def test_budget_exhaustion_pauses_and_keeps_finished_work(self):
        workflow = self.create(goal="three things")
        self.plan = None
        self.limits = {"max_model_calls": 3}
        self.plan = report_plan()
        paused = self.run_workflow(report_plan())
        self.assertEqual((paused["status"], paused["statusReason"]), ("paused", "budget_exhausted"))
        finished = [s["title"] for s in paused["steps"] if s["status"] == "completed"]
        self.assertTrue(finished)
        self.assertNotIn("summary", finished)
        self.limits = {}
        done = service.start(self.actor, paused["_id"])
        self.assertEqual(done["status"], "completed")
        for title in finished:  # each finished step ran exactly once
            self.assertEqual(self.leaf_tasks().count(f"task {title}"), 1)
        self.assertNotEqual(workflow["_id"], done["_id"])

    def test_the_whole_workflow_has_its_own_budget(self):
        workflow = self.create()
        self.db.agent_workflows.update_one({"_id": workflow["_id"]}, {"$set": {"budget.spentUsd": 999.0}})
        with self.assertRaises(service.ServiceError) as caught:
            service.start(self.actor, workflow["_id"])
        self.assertEqual(caught.exception.code, "workflow_budget_exhausted")
        self.assertEqual(self.reload(workflow)["status"], "planned")

    def test_the_number_of_runs_is_limited(self):
        workflow = self.create()
        segments = [{"requestId": str(i), "endedAt": 1} for i in range(config.MAX_SEGMENTS)]
        self.db.agent_workflows.update_one({"_id": workflow["_id"]}, {"$set": {"segments": segments}})
        with self.assertRaises(service.ServiceError):
            service.start(self.actor, workflow["_id"])

    def test_time_limit_pauses_and_resumes_from_the_checkpoint(self):
        def slow(state):
            if task_of(state) == "task deals":
                return reply("deals")
            time.sleep(1.2)
            return reply("late")

        self.leaf = slow
        self.limits = {"max_execution_seconds": 1}
        paused = self.run_workflow(raw_plan(
            read_step("deals"), read_step("slow", depends_on=["deals"]), read_step("last", depends_on=["slow"]),
        ))
        self.assertEqual((paused["status"], paused["statusReason"]), ("paused", "time_limit"))
        self.limits = {}
        self.leaf = lambda state: reply("ok")
        self.assertEqual(service.start(self.actor, paused["_id"])["status"], "completed")
        self.assertEqual(self.leaf_tasks().count("task deals"), 1)

    def test_the_agent_limit_of_a_run_is_respected(self):
        self.limits = {"max_agents_per_request": 2}
        paused = self.run_workflow(raw_plan(*[read_step(f"s{i}") for i in range(4)]))
        self.assertEqual((paused["status"], paused["statusReason"]), ("paused", "agent_limit"))
        self.assertEqual(len(self.leaf_states), 2)
        self.assertEqual(service.start(self.actor, paused["_id"])["status"], "completed")
        self.assertEqual(len(self.leaf_states), 4)

    # --- cancellation -----------------------------------------------------------

    def test_cancelling_a_waiting_workflow_sends_nothing(self):
        waiting = self.run_workflow(self.approval_plan())
        cancelled = service.cancel(self.actor, waiting["_id"])
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual(self.step(cancelled, "mail")["status"], "cancelled")
        with self.assertRaises(service.ServiceError):
            self.approve(waiting, "mail") if False else service.start(self.actor, waiting["_id"])
        self.assertEqual(self.tool_calls, [])

    def test_cancel_during_a_run_stops_later_steps(self):
        def leaf(state):
            row = self.db.agent_workflows.find_one({"status": "running"})
            service.cancel(self.actor, row["_id"])
            time.sleep(0.1)
            return reply("partial work")

        self.leaf = leaf
        done = self.run_workflow(raw_plan(read_step("first"), read_step("second", depends_on=["first"])))
        self.assertEqual(done["status"], "cancelled")
        self.assertEqual(self.leaf_tasks(), ["task first"])
        self.assertEqual([s["status"] for s in done["steps"]], ["cancelled", "cancelled"])
        self.assertEqual(self.synthesis_requests, [])

    def test_a_cancel_from_another_process_is_picked_up_by_the_heartbeat(self):
        def leaf(state):
            row = self.db.agent_workflows.find_one({"status": "running"})
            store.request_cancel(ORG, USER, row["_id"])  # no in-process signal
            self.assertTrue(state["cancel_event"].wait(5))
            return reply("stopped")

        self.leaf = leaf
        done = self.run_workflow(raw_plan(read_step("first")))
        self.assertEqual(done["status"], "cancelled")

    def test_cancel_is_checked_again_immediately_before_a_write(self):
        waiting = self.run_workflow(self.approval_plan())
        with patch("app.agent.autonomy.store.cancel_requested", return_value=True):
            done = self.approve(waiting, "mail")
        self.assertEqual(self.tool_calls, [])
        self.assertEqual(done["status"], "cancelled")


if __name__ == "__main__":
    unittest.main()
