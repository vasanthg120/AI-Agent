"""send_whatsapp_message must send through the calling organization's own Meta connection (via the backend), never
through another organization's credentials, and must not report success it did not have."""

import unittest
from unittest.mock import MagicMock, patch

import jwt

from app.config import settings
from app.tools import whatsapp_tool


def _response(status: int, body: dict | None = None):
    r = MagicMock()
    r.status_code = status
    r.json.return_value = body or {}
    return r


class WhatsappToolOrganizationTests(unittest.TestCase):
    def test_sends_through_the_backend_with_a_service_token_for_the_calling_organization_only(self):
        with patch("app.tools.whatsapp_tool.requests.post", return_value=_response(200, {"messageId": "w1"})) as post:
            out = whatsapp_tool.run({"to": "+911", "message": "hello"}, {"organization_id": "org-a", "user_id": "u1"})
        self.assertEqual(out, "WhatsApp message sent to +911.")
        url = post.call_args.args[0]
        self.assertTrue(url.endswith("/meta/agent/whatsapp/send"))
        token = post.call_args.kwargs["headers"]["Authorization"].split(" ", 1)[1]
        claims = jwt.decode(token, settings.jwt_secret, algorithms=["HS256"])
        self.assertEqual(claims["organizationId"], "org-a")
        self.assertIn("service", claims["roles"])
        # The organization is carried by the signed token — never by the body the model controls.
        self.assertNotIn("organizationId", post.call_args.kwargs["json"])
        self.assertEqual(post.call_args.kwargs["json"], {"to": "+911", "text": "hello"})

    def test_passes_the_requested_number_through_and_reports_the_backends_refusal_honestly(self):
        refusal = _response(400, {"message": {"code": "WHATSAPP_OUTSIDE_WINDOW", "message": "No message in 24 hours."}})
        with patch("app.tools.whatsapp_tool.requests.post", return_value=refusal) as post:
            out = whatsapp_tool.run({"to": "+911", "message": "hi", "phone_number_id": "123"}, {"organization_id": "org-a"})
        self.assertTrue(out.startswith("WhatsApp message not sent:"))
        self.assertIn("No message in 24 hours.", out)
        self.assertEqual(post.call_args.kwargs["json"]["phoneNumberId"], "123")

    def test_an_organization_without_a_connection_is_told_so_and_the_global_account_is_not_used(self):
        with patch.object(settings, "whatsapp_access_token", "GLOBAL"), patch.object(settings, "whatsapp_phone_number_id", "999"), \
             patch.object(settings, "whatsapp_legacy_global_credentials", False), \
             patch("app.tools.whatsapp_tool.requests.post", return_value=_response(404)) as post:
            out = whatsapp_tool.run({"to": "+911", "message": "hi"}, {"organization_id": "org-b"})
        self.assertIn("not connected", out)
        self.assertNotIn("graph.facebook.com", " ".join(str(c) for c in post.call_args_list))
        self.assertEqual(post.call_count, 1)  # only the backend was asked

    def test_legacy_global_account_only_when_an_operator_opted_in(self):
        with patch.object(settings, "whatsapp_access_token", "GLOBAL"), patch.object(settings, "whatsapp_phone_number_id", "999"), \
             patch.object(settings, "whatsapp_legacy_global_credentials", True), \
             patch("app.tools.whatsapp_tool.requests.post", side_effect=[_response(404), _response(200)]) as post:
            out = whatsapp_tool.run({"to": "+911", "message": "hi"}, {"organization_id": "org-b"})
        self.assertEqual(out, "WhatsApp message sent to +911.")
        self.assertIn("graph.facebook.com", post.call_args_list[1].args[0])

    def test_network_failure_is_reported_not_swallowed(self):
        import requests

        with patch("app.tools.whatsapp_tool.requests.post", side_effect=requests.ConnectionError("down")):
            out = whatsapp_tool.run({"to": "+911", "message": "hi"}, {"organization_id": "org-a"})
        self.assertTrue(out.startswith("Failed to send WhatsApp message"))

    def test_no_organization_context_never_sends_through_the_backend(self):
        with patch("app.tools.whatsapp_tool.requests.post") as post:
            out = whatsapp_tool.run({"to": "+911", "message": "hi"}, {})
        post.assert_not_called()
        self.assertIn("not connected", out)


if __name__ == "__main__":
    unittest.main()
