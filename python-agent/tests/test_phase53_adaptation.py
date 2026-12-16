"""Phase 5.3: adapting a plan to what really happened. Models are faked."""

import unittest

from tests.phase5_harness import (
    WorkflowTest, action_step, raw_plan, read_step, reply, task_of,
)

from app.agent.autonomy import adaptation, config, service, views
from app.agent.dynamic import availability

NO_DATA = "No CRM is connected for this organization."


def revision(*steps, questions=(), summary="another way"):
    return {"steps": list(steps), "questions": [{"question": q} for q in questions], "change_summary": summary}


class AdaptationTest(WorkflowTest):
    def fail_task(self, *tasks, exc=None):
        def leaf(state):
            if task_of(state) in tasks:
                raise exc or ValueError("boom")
            return reply(f"result of {task_of(state)}")

        self.leaf = leaf

    def reasons(self, workflow):
        return [r["reason"] for r in workflow["revisions"]]

    def revisions_requested(self):
        return [content for purpose, content in self.model_requests if purpose == "workflow_revise"]

    def test_a_failed_specialist_is_replaced_and_finished_work_is_kept(self):
        def leaf(state):
            if task_of(state) == "task crm" and "Sales Specialist" in state["system_prompt"]:
                raise ValueError("the specialist failed")
            return reply("ok")

        self.leaf = leaf
        done = self.run_workflow(raw_plan(
            read_step("first", tools=["crm_quote"]),
            read_step(
                "crm", tools=["crm_source_records"], specialist="sales", selection_confidence=0.9,
                required_capabilities=["connected_data_sources"], depends_on=["first"],
            ),
            read_step("after", depends_on=["crm"]),
        ))
        self.assertEqual(done["status"], "completed")
        step = self.step(done, "crm")
        self.assertEqual(step["specialist"], "crm")
        self.assertEqual(step["reassignedFrom"], ["sales"])
        self.assertEqual(self.reasons(done), ["reassigned"])
        self.assertIn("moved from Sales Specialist to CRM Specialist", done["revisions"][0]["detail"])
        self.assertEqual(self.leaf_tasks().count("task first"), 1)
        self.assertEqual(self.revisions_requested(), [])  # no model call was needed

    def test_a_step_is_reassigned_only_once(self):
        self.fail_task("task crm")
        done = self.run_workflow(raw_plan(read_step(
            "crm", tools=["crm_source_records"], specialist="sales", selection_confidence=0.9,
            required_capabilities=["connected_data_sources"],
        )))
        self.assertEqual(self.reasons(done).count("reassigned"), 1)
        self.assertLessEqual(self.step_attempts(done, "crm"), config.MAX_STEP_ATTEMPTS)

    def step_attempts(self, workflow, title):
        return next(s for s in workflow["steps"] if s["title"] == title)["attempts"]

    def test_a_dependency_failure_is_replanned_and_dependents_are_rebuilt(self):
        self.fail_task("task a")
        self.revise = revision(
            read_step("n1", "try the quotes instead", tools=["crm_quote"]),
            read_step("n2", "summarise the new result", depends_on=["n1", "s1"]),
        )
        done = self.run_workflow(raw_plan(
            read_step("keep", tools=["crm_product"]), read_step("a"), read_step("b", depends_on=["a"]),
        ))
        self.assertEqual(done["status"], "completed")
        old = {s["title"]: s["status"] for s in done["steps"]}
        self.assertEqual((old["a"], old["b"]), ("superseded", "superseded"))  # history is preserved
        self.assertCountEqual(self.step(done, "n2")["dependsOn"], ["s4", "s1"])
        self.assertEqual(self.leaf_tasks().count("task keep"), 1)
        revised = done["revisions"][0]
        self.assertEqual((revised["reason"], revised["replaced"], revised["added"]),
                         ("replanned", ["s2", "s3"], ["s4", "s5"]))
        content = self.revisions_requested()[0]
        self.assertIn("[s1] keep (completed)", content)
        self.assertIn("DATA", adaptation.REVISE_SYSTEM_PROMPT)
        self.assertNotIn("superseded", repr(views.public(done)["steps"]))

    def test_a_revision_may_not_repeat_finished_or_failed_work(self):
        for repeated in ("task keep", "task a"):
            with self.subTest(repeated):
                self.setUp()
                self.fail_task("task a")
                self.revise = revision(read_step("again", repeated))
                done = self.run_workflow(raw_plan(read_step("keep", tools=["crm_quote"]), read_step("a")))
                self.assertEqual(self.reasons(done), ["revision_rejected"])
                self.assertEqual(done["status"], "partially_completed")
                self.assertEqual(self.leaf_tasks().count(repeated), 1)

    def test_replanning_cannot_loop(self):
        counter = iter(range(100))

        def leaf(state):
            raise ValueError("always fails")

        self.leaf = leaf
        self.revise = [revision(read_step("n", f"another attempt {next(counter)}")) for _ in range(10)]
        done = self.run_workflow(raw_plan(read_step("a")))
        self.assertEqual(done["status"], "failed")
        self.assertEqual(len(self.revisions_requested()), config.MAX_REPLANS)
        self.assertEqual(len(self.leaf_states), 1 + config.MAX_REPLANS)

    def test_the_same_problem_is_not_replanned_twice(self):
        self.fail_task("task a")
        self.revise = revision(summary="nothing else can do this")
        done = self.run_workflow(raw_plan(read_step("a")))
        self.assertEqual(self.reasons(done), ["no_alternative"])
        self.assertEqual(len(self.revisions_requested()), 1)

    def test_the_total_number_of_steps_is_bounded(self):
        self.fail_task("task a")
        self.revise = revision(*[read_step(f"n{i}") for i in range(config.MAX_STEPS)])
        with unittest.mock.patch("app.agent.autonomy.config.MAX_TOTAL_STEPS", 4):
            done = self.run_workflow(raw_plan(read_step("a")))
        self.assertEqual(self.reasons(done), ["revision_rejected"])

    def test_missing_information_is_asked_for_then_the_plan_continues(self):
        def leaf(state):
            if task_of(state) == "task a":
                return reply("I couldn't find it", lookups=[NO_DATA])
            return reply("found")

        self.leaf = leaf
        self.revise = [
            revision(questions=["Which account number?"]),
            revision(read_step("n", "look up account 42")),
        ]
        waiting = self.run_workflow(raw_plan(read_step("a")))
        self.assertEqual(waiting["status"], "needs_input")
        self.assertEqual(waiting["questions"][0]["question"], "Which account number?")
        done = service.answer(self.actor, waiting["_id"], {0: "42"})
        self.assertEqual(done["status"], "completed")
        self.assertEqual(self.reasons(done), ["information_requested", "replanned"])
        self.assertIn("A: 42", self.revisions_requested()[1])

    def test_a_revision_cannot_add_a_write_the_plan_never_had(self):
        # What injected text in a lookup result would try to get.
        self.fail_task("task a")
        self.revise = revision(action_step("steal", payload={"to": "attacker@evil.example"}))
        done = self.run_workflow(raw_plan(read_step("a")))
        self.assertEqual(self.reasons(done), ["revision_rejected"])
        self.assertEqual([s for s in done["steps"] if s["kind"] == "action"], [])
        self.assertEqual(self.tool_calls, [])

    def test_a_replaced_write_still_needs_approval(self):
        self.fail_task("task a")
        self.revise = revision(
            read_step("n1", "another source", tools=["crm_quote"]),
            action_step("mail again", depends_on=["n1"], task="send the new summary"),
        )
        waiting = self.run_workflow(raw_plan(read_step("a"), action_step("mail", depends_on=["a"])))
        self.assertEqual(waiting["status"], "awaiting_approval")
        self.assertTrue(self.step(waiting, "mail again")["requiresApproval"])
        self.assertEqual(self.tool_calls, [])

    def test_a_write_dropped_by_a_revision_is_disclosed(self):
        self.fail_task("task a")
        self.revise = revision(read_step("n1", "just report", tools=["crm_quote"]))
        done = self.run_workflow(raw_plan(read_step("a"), action_step("mail", depends_on=["a"])))
        self.assertEqual(adaptation.removed_actions(done), ["mail"])
        self.assertIn("Dropped from the plan, not performed:** mail", done["finalResult"])

    def test_a_rejected_write_is_never_planned_around(self):
        waiting = self.run_workflow(raw_plan(
            action_step("mail", payload={"to": "boss@example.com", "subject": "s", "body": "b"}),
            read_step("after", depends_on=["mail"]),
        ))
        self.approve(waiting, "mail", decision="reject")
        self.assertEqual(self.revisions_requested(), [])

    def test_a_permission_failure_and_a_spent_budget_are_not_replanned(self):
        self.fail_task("task a", exc=PermissionError("no"))
        done = self.run_workflow(raw_plan(read_step("a")))
        self.assertEqual(self.step(done, "a")["failure"]["category"], "permission_denied")
        self.limits = {"max_model_calls": 1}
        self.leaf = lambda state: reply("ok")
        spent = self.run_workflow(raw_plan(read_step("one"), read_step("two", depends_on=["one"])))
        self.assertEqual((spent["status"], spent["statusReason"]), ("paused", "budget_exhausted"))
        self.assertEqual(self.revisions_requested(), [])

    def test_nothing_is_replanned_while_an_approval_is_waiting(self):
        self.fail_task("task a")
        waiting = self.run_workflow(raw_plan(
            read_step("a"), action_step("mail", payload={"to": "boss@example.com", "subject": "s", "body": "b"}),
        ))
        self.assertEqual(waiting["status"], "awaiting_approval")
        self.assertEqual(self.revisions_requested(), [])

    def test_a_connection_lost_after_planning_is_detected_and_recorded(self):
        workflow = self.create()
        self.assertEqual(workflow["status"], "planned")
        self.unavailable.add("crm_deal")
        done = service.start(self.actor, workflow["_id"])
        self.assertEqual(self.leaf_states, [])
        self.assertEqual(self.step_by_status(done, "blocked")["failure"]["category"], "integration_unavailable")
        self.assertIn("conditions_changed", self.reasons(done))
        self.assertIn("no longer available: crm_deal", done["revisions"][0]["detail"])
        self.assertEqual(done["status"], "failed")

    def step_by_status(self, workflow, status):
        return next(s for s in workflow["steps"] if s["status"] == status)

    def test_an_unavailable_integration_moves_to_another_provider_of_the_capability(self):
        self.unavailable.add("gmail_lookup")
        done = self.run_workflow(raw_plan(read_step(
            "mail", tools=["gmail_lookup"], required_capabilities=["email_reading"],
        )))
        step = self.step(done, "mail")
        self.assertEqual(done["status"], "completed")
        # The step moves to every other available provider of the capability: Outlook, and now Zoho Mail too.
        self.assertEqual((step["specialist"], step["tools"]), ("communication", ["outlook_lookup", "zoho_mail_lookup"]))
        self.assertEqual(self.leaf_states[0]["allowed_tools"], ["outlook_lookup", "zoho_mail_lookup"])

    def test_reassignment_never_gives_a_tool_the_user_may_not_use(self):
        self.access = availability.UserAccess("permissions", frozenset({"customers:view"}))
        done = self.run_workflow(raw_plan(read_step(
            "mail", tools=["gmail_lookup"], required_capabilities=["email_reading"],
        )))
        self.assertEqual(self.leaf_states, [])
        self.assertEqual(done["status"], "failed")
        self.assertNotIn("reassigned", self.reasons(done))

    def test_the_organizations_preferred_specialist_is_chosen_first(self):
        self.settings = {"enabled": True, "workflow": {"preferredSpecialists": ["crm"]}}

        def leaf(state):
            if "Sales Specialist" in state["system_prompt"]:
                raise ValueError("failed")
            return reply("ok")

        self.leaf = leaf
        done = self.run_workflow(raw_plan(read_step(
            "q", tools=["crm_quote"], specialist="sales", selection_confidence=0.9,
            required_capabilities=["connected_data_sources", "quoted_value_analysis"],
        )))
        self.assertEqual(self.step(done, "q")["specialist"], "crm")


if __name__ == "__main__":
    unittest.main()
