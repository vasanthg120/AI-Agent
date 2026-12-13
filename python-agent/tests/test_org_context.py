"""An organization's AI configuration on agent turns (app.agent.org_context).

The backend renders and fences the organization's text; this side only fetches
it with a service token, caches it, appends it after the persona's own prompt,
applies the default model tier, and refuses agents the organization turned off.
These cases check exactly that, plus failing open when the backend is away, and
that the chat routes refuse a turned-off agent before credits are reserved.

Plain stdlib unittest. Run with:
    .venv/Scripts/python.exe -m unittest tests.test_org_context -v
"""

import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import jwt  # noqa: E402
import requests  # noqa: E402
from fastapi import HTTPException  # noqa: E402

from app.agent import org_context  # noqa: E402
from app.agent.llm_client import SYSTEM_PROMPT  # noqa: E402
from app.agent.personas import Persona  # noqa: E402
from app.config import settings  # noqa: E402

BLOCK = "ORGANIZATION PROFILE ...\n<organization_instructions>\nTone: friendly\n</organization_instructions>"


def _response(status=200, body=None):
    resp = MagicMock()
    resp.status_code = status
    resp.json.return_value = body if body is not None else {}
    return resp


class OrgContextTests(unittest.TestCase):
    def setUp(self):
        org_context.clear()

    def tearDown(self):
        org_context.clear()

    def test_fetches_with_a_service_token_for_that_organization_only(self):
        with patch("app.agent.org_context.requests.get", return_value=_response(body={"contextBlock": BLOCK})) as get:
            org_context.runtime("org-a")
        url = get.call_args.args[0]
        self.assertTrue(url.endswith("/v1/ai-configuration/runtime"))
        token = get.call_args.kwargs["headers"]["Authorization"].removeprefix("Bearer ")
        claims = jwt.decode(token, settings.jwt_secret, algorithms=["HS256"])
        self.assertEqual(claims["organizationId"], "org-a")
        self.assertEqual(claims["roles"], ["service"])

    def test_appends_after_the_persona_prompt_and_applies_the_default_tier(self):
        body = {"contextBlock": BLOCK, "disabledAgents": [], "defaultModelTier": "fast"}
        with patch("app.agent.org_context.requests.get", return_value=_response(body=body)):
            custom = org_context.apply(Persona("You are the Store Manager.", ["crm"], None), "org-a")
            default = org_context.apply(Persona(None, None, "standard"), "org-a")
        self.assertTrue(custom.system_prompt.startswith("You are the Store Manager."))
        self.assertTrue(custom.system_prompt.endswith(BLOCK))
        self.assertEqual(custom.allowed_tools, ["crm"])  # tools never change
        self.assertEqual(custom.model_tier, "fast")
        # The default assistant keeps the platform prompt first; an agent's own tier wins.
        self.assertTrue(default.system_prompt.startswith(SYSTEM_PROMPT))
        self.assertEqual(default.model_tier, "standard")

    def test_caches_per_organization(self):
        with patch("app.agent.org_context.requests.get", return_value=_response(body={"contextBlock": BLOCK})) as get:
            org_context.runtime("org-a")
            org_context.runtime("org-a")
            org_context.runtime("org-b")
        self.assertEqual(get.call_count, 2)

    def test_fails_open_and_remembers_the_failure_briefly(self):
        with patch("app.agent.org_context.requests.get", side_effect=requests.ConnectionError("down")) as get:
            persona = Persona("Prompt", None, None)
            self.assertIs(org_context.apply(persona, "org-a"), persona)
            org_context.apply(persona, "org-a")
        self.assertEqual(get.call_count, 1)
        with patch("app.agent.org_context.requests.get", return_value=_response(status=403)):
            self.assertEqual(org_context.runtime("org-z"), org_context.EMPTY)

    def test_keeps_only_expected_shapes(self):
        parsed = org_context.parse({"contextBlock": "  ", "disabledAgents": ["a", 3, None], "defaultModelTier": "huge"})
        self.assertIsNone(parsed.context_block)
        self.assertEqual(parsed.disabled_agents, frozenset({"a"}))
        self.assertIsNone(parsed.default_model_tier)
        self.assertEqual(org_context.parse(["not", "a", "dict"]), org_context.EMPTY)
        self.assertLessEqual(len(org_context.parse({"contextBlock": "x" * 50_000}).context_block), 12_000)

    def test_no_organization_means_no_lookup(self):
        with patch("app.agent.org_context.requests.get") as get:
            self.assertEqual(org_context.runtime(None), org_context.EMPTY)
        get.assert_not_called()

    def test_refuses_an_agent_the_organization_turned_off(self):
        with patch("app.agent.org_context.requests.get", return_value=_response(body={"disabledAgents": ["sales_consultant"]})):
            self.assertEqual(org_context.agent_refusal("org-a", "sales_consultant"), org_context.DISABLED_AGENT_MESSAGE)
            self.assertIsNone(org_context.agent_refusal("org-a", "store_manager"))
            self.assertIsNone(org_context.agent_refusal("org-a", None))


class ChatRouteRefusalTests(unittest.TestCase):
    """The chat route refuses before anything is reserved or run."""

    def setUp(self):
        org_context.clear()

    def tearDown(self):
        org_context.clear()

    def test_chat_refuses_a_disabled_agent_before_reserving_credits(self):
        from app.models.schemas import ChatRequest
        from app.routes import chat as chat_route

        payload = ChatRequest(user_id="u1", conversation_id="c1", message="hi", agent_id="sales_consultant")
        with (
            patch("app.agent.org_context.requests.get", return_value=_response(body={"disabledAgents": ["sales_consultant"]})),
            patch("app.routes.chat.billing_client.reserve") as reserve,
            patch("app.routes.chat.run_agent") as run_agent,
            patch("app.routes.chat.monitoring"),
        ):
            with self.assertRaises(HTTPException) as ctx:
                chat_route.chat(payload, {"sub": "u1", "organizationId": "org-a"})
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "AGENT_NOT_PERMITTED")
        reserve.assert_not_called()
        run_agent.assert_not_called()


class McpRefusalTests(unittest.TestCase):
    """An account that IS one AI agent can't reach that agent's tools over MCP
    while its organization has turned the agent off."""

    class _Stop(Exception):
        pass

    def _connect(self, payload, refusal):
        import asyncio

        from app import mcp_server

        opened = MagicMock(side_effect=self._Stop)
        with (
            patch.object(mcp_server, "_verify_jwt", return_value=payload),
            patch.object(mcp_server.org_context, "agent_refusal", return_value=refusal) as check,
            patch.object(mcp_server, "_resolve_allowed_tools", return_value=None),
            patch.object(mcp_server._sse, "connect_sse", opened),
        ):
            try:
                response = asyncio.run(mcp_server._handle_sse(MagicMock()))
            except self._Stop:
                response = None
        return response, check, opened

    def test_refuses_before_the_session_opens(self):
        payload = {"sub": "u1", "organizationId": "org-a", "roles": ["agent_user"], "assignedAgentId": "sales"}
        response, check, opened = self._connect(payload, org_context.DISABLED_AGENT_MESSAGE)
        self.assertEqual(response.status_code, 403)
        self.assertIn(b"AGENT_NOT_PERMITTED", response.body)
        check.assert_called_once_with("org-a", "sales")
        opened.assert_not_called()

    def test_an_enabled_agent_or_an_admin_connects_as_before(self):
        agent_user = {"sub": "u1", "organizationId": "org-a", "roles": ["agent_user"], "assignedAgentId": "sales"}
        response, _, opened = self._connect(agent_user, None)
        self.assertIsNone(response)
        opened.assert_called_once()

        admin = {"sub": "u2", "organizationId": "org-a", "roles": ["admin"]}
        response, check, opened = self._connect(admin, org_context.DISABLED_AGENT_MESSAGE)
        self.assertIsNone(response)
        check.assert_not_called()
        opened.assert_called_once()


if __name__ == "__main__":
    unittest.main()
