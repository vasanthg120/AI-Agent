"""The real chat route functions with governance on: who may run which agent, and
what is recorded. Billing, memory, history and the agent run itself are faked.

Needs GOVERNANCE_TEST_MONGO_URI (see phase6_harness)."""

import asyncio
import unittest
from unittest.mock import patch

from fastapi import HTTPException

from tests.phase6_harness import ORG, USER, GovernanceTest

from app.agent.governance import context
from app.agent.personas import Persona
from app.models.schemas import ChatRequest
from app.routes import chat


class GovernedChatRouteTests(GovernanceTest):
    def setUp(self):
        super().setUp()
        self.reserved: list[dict] = []
        self.closed: list[str] = []
        self.seen_chains: list[tuple] = []
        self.result = {"messages": [], "tools_used": [], "suggestions": []}
        self.failure = None

        def run_agent(state):
            self.seen_chains.append(context.chain(state["request_id"]))
            self.request_id = state["request_id"]
            if self.failure:
                raise self.failure
            return self.result

        patches = [
            patch("app.routes.chat.billing_client.reserve",
                  side_effect=lambda *a, **kw: self.reserved.append(kw)),
            patch("app.routes.chat.billing_client.settle", side_effect=lambda *a: self.closed.append("settle")),
            patch("app.routes.chat.billing_client.release", side_effect=lambda *a: self.closed.append("release")),
            patch("app.routes.chat.run_agent", side_effect=run_agent),
            patch("app.routes.chat.resolve_persona", return_value=Persona(None, None, None)),
            patch("app.routes.chat._build_messages", return_value=[]),
            patch("app.routes.chat._system_prompt_with_memory", return_value=None),
            patch("app.routes.chat._with_attachments", return_value=None),
            patch("app.routes.chat._extract_memory_in_background"),
            patch("app.routes.chat.final_text", return_value="reply"),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    def ask(self, route=chat.chat, agent_id=None):
        payload = ChatRequest(user_id=USER, conversation_id="conv-1", message="hello", agent_id=agent_id)
        return route(payload, {"sub": USER, "organizationId": ORG})

    @staticmethod
    def frames(response) -> str:
        async def read():
            return "".join([part async for part in response.body_iterator])

        return asyncio.run(read())

    def types(self):
        return [e["eventType"] for e in self.events()]

    def test_a_blocked_agent_is_refused_before_anything_is_held_or_run(self):
        self.set_rule("user", USER, deny={"agents": ["sales_consultant"]})
        with self.assertRaises(HTTPException) as raised:
            self.ask(agent_id="sales_consultant")
        self.assertEqual(raised.exception.status_code, 403)
        streamed = self.frames(self.ask(chat.chat_stream, "sales_consultant"))
        self.assertIn('"type": "error"', streamed)
        self.assertEqual((self.reserved, self.seen_chains), ([], []))
        self.assertEqual(self.types(), ["agent_blocked", "agent_blocked"])

    def test_an_allowed_turn_is_bound_recorded_and_billed_with_its_agent(self):
        self.assertEqual(self.ask().reply, "reply")
        self.assertEqual(self.reserved, [{"agent_id": "default"}])
        self.assertEqual(self.seen_chains, [("default",)])
        self.assertEqual(context.chain(self.request_id), ())  # unbound afterwards
        started, finished = self.assert_chain_intact()
        self.assertEqual((started["eventType"], finished["outcome"]), ("agent_execution_started", "completed"))
        self.assertEqual({started["correlationId"], finished["correlationId"]}, {self.request_id})

    def test_a_streamed_turn(self):
        self.assertIn('"type": "done"', self.frames(self.ask(chat.chat_stream)))
        self.assertEqual(self.types(), ["agent_execution_started", "agent_execution_finished"])

    def test_a_failed_turn_records_why_without_the_error_text(self):
        self.failure = RuntimeError("secret detail from a provider")
        with self.assertRaises(RuntimeError):
            self.ask()
        finished = self.events("agent_execution_finished")[0]
        self.assertEqual((finished["outcome"], finished["reason"]), ("failed", "RuntimeError"))
        self.assertEqual(self.closed, ["release"])

    def test_with_the_platform_switch_off_the_turn_is_as_before(self):
        self.set_rule("user", USER, deny={"agents": ["default"]})
        with patch("app.agent.governance.config.ENABLED", False):
            self.assertEqual(self.ask().reply, "reply")
        self.assertEqual(self.reserved, [{}])
        self.assertEqual(self.events(), [])


if __name__ == "__main__":
    unittest.main()
