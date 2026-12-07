"""Phase 8.2: the chat routes hand the turn's request id back to the caller, so
NestJS can save it on the assistant reply and link that reply to its
delegated_executions record (whose requestId is the same value).

The real route functions; billing, monitoring, governance, memory and the agent
run itself are faked. No database, no network."""

import asyncio
import contextlib
import json
import unittest
import uuid
from unittest.mock import patch

from app.agent.personas import Persona
from app.models.schemas import ChatRequest, ChatResponse
from app.routes import chat

USER = "user-1"
ORG = "org-1"


class RequestIdRouteTests(unittest.TestCase):
    def setUp(self):
        self.seen: list[str] = []
        self.failure: Exception | None = None

        def run_agent(state):
            # The id every delegated execution record of this turn is saved under
            # (orchestrator._record_execution -> execution_report.build(request_id=...)).
            self.seen.append(state["request_id"])
            if self.failure:
                raise self.failure
            return {"messages": [], "tools_used": [], "suggestions": []}

        patches = [
            patch("app.routes.chat._agent_refusal", return_value=None),
            patch("app.routes.chat._budget_context", return_value={}),
            patch("app.routes.chat._governed_turn", side_effect=lambda *a, **kw: contextlib.nullcontext()),
            patch("app.routes.chat._delegation_state", return_value={}),
            patch("app.routes.chat._close_failed_turn"),
            patch("app.routes.chat.billing_client.reserve"),
            patch("app.routes.chat.billing_client.settle"),
            patch("app.routes.chat.billing_client.release"),
            patch("app.routes.chat.monitoring"),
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

    def payload(self, **extra):
        return ChatRequest(user_id=USER, conversation_id="conv-1", message="hello", **extra)

    @staticmethod
    def frames(response) -> list[dict]:
        async def read():
            return "".join([part async for part in response.body_iterator])

        text = asyncio.run(read())
        return [json.loads(f[len("data: "):]) for f in text.split("\n\n") if f.startswith("data: ")]

    def test_the_done_frame_carries_the_same_request_id_the_agent_ran_under(self):
        frames = self.frames(chat.chat_stream(self.payload(), {"sub": USER, "organizationId": ORG}))
        done = [f for f in frames if f["type"] == "done"]
        self.assertEqual(len(done), 1)
        self.assertEqual(done[0]["request_id"], self.seen[0])
        uuid.UUID(done[0]["request_id"])  # a server-generated uuid4

    def test_a_failed_turn_still_names_its_request_in_the_error_frame(self):
        self.failure = RuntimeError("boom")
        frames = self.frames(chat.chat_stream(self.payload(), {"sub": USER, "organizationId": ORG}))
        error = [f for f in frames if f["type"] == "error"]
        self.assertEqual(len(error), 1)
        self.assertEqual(error[0]["request_id"], self.seen[0])

    def test_every_turn_gets_its_own_id(self):
        for _ in range(3):
            self.frames(chat.chat_stream(self.payload(), {"sub": USER, "organizationId": ORG}))
        self.assertEqual(len(set(self.seen)), 3)

    def test_the_rest_route_returns_it_too(self):
        response = chat.chat(self.payload(), {"sub": USER, "organizationId": ORG})
        self.assertEqual(response.request_id, self.seen[0])
        self.assertEqual(response.reply, "reply")

    def test_a_caller_cannot_choose_the_id(self):
        # ChatRequest has no request id field; an extra key is ignored by pydantic.
        payload = ChatRequest(user_id=USER, conversation_id="conv-1", message="hello", request_id="client-chosen")
        frames = self.frames(chat.chat_stream(payload, {"sub": USER, "organizationId": ORG}))
        self.assertNotEqual(self.seen[0], "client-chosen")
        self.assertEqual(frames[-1]["request_id"], self.seen[0])

    def test_chat_response_stays_backward_compatible(self):
        self.assertIsNone(ChatResponse(reply="x").request_id)
        self.assertEqual(ChatResponse(reply="x").model_dump()["tools_used"], [])


if __name__ == "__main__":
    unittest.main()
