"""Defects found by reviewing Phase 5 after its own tests passed."""

import time
import unittest
from unittest.mock import patch

from tests.phase5_harness import ORG, USER, WorkflowTest, action_step, raw_plan, read_step, reply, task_of

from app.agent.autonomy import config, executor, planner, service, store

EMAIL = {"to": "boss@example.com", "subject": "S", "body": "B"}


class AuditTest(WorkflowTest):
    def test_a_checkpoint_never_shortens_the_lease_of_a_live_run(self):
        workflow = self.create()
        claimed = store.claim(self.reload(workflow), ("planned",), "r1")
        later = time.time() + config.LEASE_SECONDS + 30
        with patch("time.time", return_value=later):
            store.save_run(claimed, "r1")  # the copy in memory still has the old expiry
        saved = self.db.agent_workflows.find_one({"_id": workflow["_id"]})
        self.assertGreater(saved["run"]["leaseExpiresAt"], later)

    def test_a_revision_cannot_turn_one_write_into_two(self):
        def leaf(state):
            if task_of(state) == "task a":
                raise ValueError("boom")
            return reply("ok")

        self.leaf = leaf
        self.revise = {"change_summary": "x", "questions": [], "steps": [
            read_step("n", "another source", tools=["crm_quote"]),
            action_step("one", depends_on=["n"], task="send to the boss"),
            action_step("two", depends_on=["n"], task="send to someone else too"),
        ]}
        done = self.run_workflow(raw_plan(read_step("a"), action_step("mail", depends_on=["a"])))
        self.assertEqual([r["reason"] for r in done["revisions"]], ["revision_rejected"])
        self.assertEqual([s["title"] for s in done["steps"] if s["kind"] == "action"], ["mail"])

    def test_a_recipient_that_is_only_part_of_a_typed_one_is_still_flagged(self):
        workflow = {"goal": "Email boss@example.com the totals.", "questions": []}

        def flagged(to):
            return bool(executor.target_warnings(workflow, "send_email", {"to": to}))

        self.assertFalse(flagged("boss@example.com"))
        self.assertFalse(flagged("BOSS@example.com"))
        for other in ("oss@example.com", "boss@example.co", "s@example.com", "example.com"):
            self.assertTrue(flagged(other), other)

    def test_action_inputs_cannot_hide_or_smuggle_content(self):
        bad = {
            "newline in recipient": {**EMAIL, "to": "boss@example.com\nBcc: x@evil.example"},
            "newline in subject": {**EMAIL, "subject": "a\r\nBcc: x@evil.example"},
            "direction override": {**EMAIL, "body": "pay \u202eelpmaxe\u202c"},
            "zero width": {**EMAIL, "to": "bo\u200bss@example.com"},
            "control": {**EMAIL, "body": "a\x00b"},
        }
        for name, payload in bad.items():
            with self.subTest(name):
                self.assertIsNotNone(planner.schema_problem("send_email", payload))
        self.assertIsNone(planner.schema_problem("send_email", {**EMAIL, "body": "line one\nline\ttwo"}))

    def test_a_prepared_payload_with_hidden_content_is_never_offered_for_approval(self):
        self.prepare = lambda content: {"input": {**EMAIL, "to": "boss@example.com\nBcc: x@evil.example"}}
        waiting = self.run_workflow(raw_plan(read_step("a"), action_step("mail", depends_on=["a"])))
        self.assertEqual(self.step(waiting, "mail")["status"], "needs_input")
        self.assertIsNone(self.step(waiting, "mail")["action"]["input"])

    def test_feedback_does_not_carry_over_to_a_retried_result(self):
        def leaf(state):
            raise PermissionError("no")

        self.leaf = leaf
        failed = self.run_workflow(raw_plan(read_step("a")))
        service.feedback(self.actor, failed["_id"], False)
        self.leaf = lambda state: reply("ok")
        self.assertIsNone(service.retry(self.actor, failed["_id"])["feedback"])

    def test_special_purpose_tokens_are_not_a_person(self):
        with self.assertRaises(service.ServiceError):
            service.actor_from({"sub": USER, "organizationId": ORG, "jti": "j", "purpose": "2fa"})


if __name__ == "__main__":
    unittest.main()
