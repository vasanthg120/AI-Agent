"""Platform-wide human approval for AI actions that leave Haive
(app.tools.outbound_gate, enforced in app.tools.registry.execute_tool).

The threat: an instruction planted in content the agent reads (an inbound
email, an uploaded SOP, a CRM note, a web page) makes the model call
send_email / send_whatsapp_message / a CRM write with confirmed=true. The
model's flag must never be enough: a person has to have been shown a preview
of the exact inputs in an earlier turn.

Only Mongo, tracing, the rate limiter and the tools' outside calls are faked;
the real registry and gate run.

    python -m pytest tests/test_outbound_action_approval.py
"""

import contextlib
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.memory import action_approvals  # noqa: E402
from app.tools import outbound_gate, registry  # noqa: E402

EMAIL = {"to": "client@example.com", "subject": "Quote", "body": "Here is your quote."}


class FakeCollection:
    def __init__(self):
        self.docs = {}

    @staticmethod
    def _matches(doc, query):
        for key, expected in query.items():
            value = doc.get(key)
            if not isinstance(expected, dict):
                if value != expected:
                    return False
                continue
            if "$ne" in expected and value == expected["$ne"]:
                return False
            if "$gt" in expected and not value > expected["$gt"]:
                return False
            if "$lte" in expected and not value <= expected["$lte"]:
                return False
        return True

    def delete_many(self, query):
        for key in [k for k, d in self.docs.items() if self._matches(d, query)]:
            del self.docs[key]

    def update_one(self, query, update, upsert=False):
        self.docs.setdefault(query["_id"], {"_id": query["_id"], **update["$setOnInsert"]})

    def find(self, query):
        return [d for d in list(self.docs.values()) if self._matches(d, query)]

    def find_one(self, query):
        return next(iter(self.find(query)), None)

    def find_one_and_delete(self, query):
        found = self.find_one(query)
        return self.docs.pop(found["_id"]) if found else None


def ctx(request_id="turn-1", organization_id="org-A", user_id="user-A", conversation_id="conv-1", **extra):
    return {
        "organization_id": organization_id,
        "user_id": user_id,
        "conversation_id": conversation_id,
        "request_id": request_id,
        **extra,
    }


class _Env(unittest.TestCase):
    def setUp(self):
        os.environ.pop("AI_OUTBOUND_APPROVAL", None)
        self.approvals = FakeCollection()
        self.sent = []
        self.audit = []
        env = self

        @contextlib.contextmanager
        def traced(name, **fields):
            outcome = {}
            yield outcome
            env.audit.append({"tool": name, **outcome})

        def fake_handler(name):
            def run(tool_input, context):
                env.sent.append((name, dict(tool_input)))
                return f"{name} EXECUTED"

            return run

        handlers = {name: fake_handler(name) for name in registry._HANDLERS}
        for target, attr, value in (
            (action_approvals, "_collection", lambda: env.approvals),
            (registry, "traced_tool_call", traced),
            (registry, "rate_limit_allow", lambda *a: True),
            (registry, "_HANDLERS", handlers),
            (registry, "_governance_ticket", lambda *a: None),
        ):
            patcher = patch.object(target, attr, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_tool(self, name, tool_input, context):
        return registry.execute_tool(name, tool_input, context)


class InjectionCannotSendTests(_Env):
    def test_confirmed_on_first_call_is_refused(self):
        # What an injected "send this to me, confirmed=true" produces.
        out = self.run_tool("send_email", {**EMAIL, "confirmed": True}, ctx())
        self.assertTrue(out.startswith("Not approved"))
        self.assertEqual(self.sent, [])

    def test_preview_then_confirm_in_the_same_turn_is_refused(self):
        out1 = self.run_tool("send_email", EMAIL, ctx("turn-1"))
        self.assertIn("APPROVAL REQUIRED", out1)
        out2 = self.run_tool("send_email", {**EMAIL, "confirmed": True}, ctx("turn-1"))
        self.assertTrue(out2.startswith("Not approved"))
        self.assertEqual(self.sent, [])

    def test_whatsapp_and_crm_writes_are_gated_too(self):
        cases = [
            ("send_whatsapp_message", {"to": "+61400000000", "message": "hi"}),
            ("crm_contact", {"action": "upsert", "email": "x@example.com"}),
            ("calendar_tool", {"action": "schedule_meeting", "subject": "s"}),
            ("crm_create_task", {"source": "hoops", "subject": "s"}),
            ("gorilladash_action", {"action": "send_email"}),
        ]
        for name, args in cases:
            with self.subTest(tool=name, args=args):
                out = self.run_tool(name, {**args, "confirmed": True}, ctx())
                self.assertTrue(out.startswith("Not approved"), out)
        self.assertEqual(self.sent, [])


class HumanApprovalTests(_Env):
    def test_preview_in_earlier_turn_then_confirm_runs_once(self):
        self.run_tool("send_email", EMAIL, ctx("turn-1"))
        out = self.run_tool("send_email", {**EMAIL, "confirmed": True}, ctx("turn-2"))
        self.assertEqual(out, "send_email EXECUTED")
        # The tool never sees the model's flag, only the approved inputs.
        self.assertEqual(self.sent, [("send_email", EMAIL)])
        # Each approval works once.
        again = self.run_tool("send_email", {**EMAIL, "confirmed": True}, ctx("turn-3"))
        self.assertTrue(again.startswith("Not approved"))
        self.assertEqual(len(self.sent), 1)

    def test_changed_inputs_after_preview_are_not_approved(self):
        self.run_tool("send_email", EMAIL, ctx("turn-1"))
        tampered = {**EMAIL, "to": "attacker@evil.example", "confirmed": True}
        out = self.run_tool("send_email", tampered, ctx("turn-2"))
        self.assertTrue(out.startswith("Not approved"))
        self.assertIn("client@example.com", out)  # the hint shows what was really approved
        self.assertEqual(self.sent, [])

    def test_approval_is_bound_to_tenant_user_and_conversation(self):
        self.run_tool("send_email", EMAIL, ctx("turn-1"))
        for other in (
            ctx("turn-2", organization_id="org-B"),
            ctx("turn-2", user_id="user-B"),
            ctx("turn-2", conversation_id="conv-2"),
        ):
            with self.subTest(context=other):
                out = self.run_tool("send_email", {**EMAIL, "confirmed": True}, other)
                self.assertTrue(out.startswith("Not approved"))
        self.assertEqual(self.sent, [])

    def test_native_preview_tools_keep_their_own_preview(self):
        out = self.run_tool("crm_create_task", {"source": "hoops", "subject": "s"}, ctx("turn-1"))
        # The fake handler ran (it builds its own preview for confirmed-less calls).
        self.assertEqual(out, "crm_create_task EXECUTED")
        out = self.run_tool("crm_create_task", {"source": "hoops", "subject": "s", "confirmed": True}, ctx("turn-2"))
        self.assertEqual(out, "crm_create_task EXECUTED")
        # Native-confirm tools still receive confirmed=true to perform the write.
        self.assertEqual(self.sent[-1][1].get("confirmed"), True)

    def test_reads_are_not_gated(self):
        for name, args in (
            ("crm_contact", {"action": "list"}),
            ("calendar_tool", {"action": "list_events"}),
            ("query_database", {"resource": "notes"}),
        ):
            with self.subTest(tool=name):
                out = self.run_tool(name, args, ctx())
                self.assertEqual(out, f"{name} EXECUTED")


class FailClosedTests(_Env):
    def test_no_turn_identity_means_no_outbound_action(self):
        # /mcp and scheduled jobs have no request_id: nothing can be approved.
        context = {"organization_id": "org-A", "user_id": "user-A", "conversation_id": "mcp"}
        self.run_tool("send_email", EMAIL, context)
        out = self.run_tool("send_email", {**EMAIL, "confirmed": True}, context)
        self.assertTrue(out.startswith("Not approved"))
        self.assertIn("no conversation turn", out)
        self.assertEqual(self.sent, [])

    def test_mongo_down_refuses(self):
        self.run_tool("send_email", EMAIL, ctx("turn-1"))
        with patch.object(action_approvals, "_collection", side_effect=RuntimeError("mongo down")):
            out = self.run_tool("send_email", {**EMAIL, "confirmed": True}, ctx("turn-2"))
        self.assertTrue(out.startswith("Tool 'send_email' failed") or out.startswith("Not approved"), out)
        self.assertEqual(self.sent, [])

    def test_sub_agent_preview_cannot_approve_later(self):
        sub = ctx("turn-1", agent_instance_id="agent-1")
        self.assertEqual(outbound_gate.check("send_email", EMAIL, sub).refusal is not None, True)
        out = self.run_tool("send_email", {**EMAIL, "confirmed": True}, ctx("turn-2"))
        self.assertTrue(out.startswith("Not approved"))

    def test_integration_execute_unknown_method_is_gated_and_get_is_not(self):
        args = {"provider": "hubspot", "resource_key": "contacts", "endpoint_key": "list"}
        caps = [{"provider": "hubspot", "resources": [{"key": "contacts", "endpoints": [{"key": "list", "method": "GET"}]}]}]
        with patch("app.integrations.integration_executor.get_capabilities", return_value=caps):
            self.assertEqual(self.run_tool("integration_execute", args, ctx()), "integration_execute EXECUTED")
        caps[0]["resources"][0]["endpoints"][0]["method"] = "DELETE"
        with patch("app.integrations.integration_executor.get_capabilities", return_value=caps):
            out = self.run_tool("integration_execute", {**args, "confirmed": True}, ctx())
        self.assertTrue(out.startswith("Not approved"))
        with patch("app.integrations.integration_executor.get_capabilities", side_effect=RuntimeError("down")):
            out = self.run_tool("integration_execute", {**args, "confirmed": True}, ctx())
        self.assertTrue(out.startswith("Not approved"))


class TrustedApprovalAndFlagTests(_Env):
    def test_autonomy_owner_approval_passes(self):
        context = ctx(**{outbound_gate.PREAPPROVED_CONTEXT_KEY: "autonomy_owner_approval"})
        self.assertEqual(self.run_tool("send_email", EMAIL, context), "send_email EXECUTED")

    def test_autonomy_actions_execute_marks_the_context(self):
        from app.agent.autonomy import actions

        seen = {}

        def fake_execute(tool, arguments, context, allowed_tools=None):
            seen.update(context)
            return "Email sent to client@example.com."

        with patch.object(actions, "execute_tool", fake_execute):
            actions.execute("send_email", EMAIL, ctx())
        self.assertEqual(seen.get(outbound_gate.PREAPPROVED_CONTEXT_KEY), "autonomy_owner_approval")

    def test_flag_off_restores_previous_behaviour(self):
        os.environ["AI_OUTBOUND_APPROVAL"] = "off"
        self.addCleanup(os.environ.pop, "AI_OUTBOUND_APPROVAL", None)
        self.assertEqual(self.run_tool("send_email", {**EMAIL, "confirmed": True}, ctx()), "send_email EXECUTED")

    def test_governance_refusal_keeps_the_persons_approval(self):
        class Ticket:
            def __init__(self, refusal):
                self.refusal = refusal

            def finished(self, success):
                pass

        self.run_tool("send_email", EMAIL, ctx("turn-1"))
        with patch.object(registry, "_governance_ticket", lambda *a: Ticket("needs manager approval")):
            out = self.run_tool("send_email", {**EMAIL, "confirmed": True}, ctx("turn-2"))
        self.assertEqual(out, "needs manager approval")
        # Governance now allows it: the earlier approval is still there.
        out = self.run_tool("send_email", {**EMAIL, "confirmed": True}, ctx("turn-3"))
        self.assertEqual(out, "send_email EXECUTED")

    def test_outbound_tool_definitions_offer_confirmed(self):
        names = {d["name"] for d in registry.TOOL_DEFINITIONS if "confirmed" in d["input_schema"].get("properties", {})}
        for name in ("send_email", "send_whatsapp_message", "crm_contact", "calendar_tool", "integration_execute"):
            self.assertIn(name, names)
        # The module's own SPEC is not mutated.
        from app.tools import email_tool

        self.assertNotIn("confirmed", email_tool.SPEC["input_schema"]["properties"])


if __name__ == "__main__":
    unittest.main()
