"""Which bearer tokens python-agent accepts (app.security.verify_token, used by
every REST route and by /mcp).

Threats covered:
  - a login 2FA challenge token (password known, second factor not passed)
    used directly against the agent;
  - an OAuth `state` (it travels through Google/Microsoft URLs) replayed as a
    credential;
  - a logged-out / revoked session's access token, or a deactivated account's;
  - forged, algorithm-confused ("none"), expired and expiry-less tokens.

    python -m pytest tests/test_agent_token_acceptance.py
"""

import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import jwt
from bson import ObjectId
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import mcp_server, security  # noqa: E402
from app.config import settings  # noqa: E402

LOGIN = str(ObjectId())
ORG = "org-A"


def make(claims: dict, key: str | None = None, algorithm: str = "HS256", expires: bool = True) -> str:
    body = {**claims}
    if expires and "exp" not in body:
        body["exp"] = int(time.time()) + 300
    return jwt.encode(body, key or settings.jwt_secret, algorithm=algorithm)


class FakeUsers:
    def __init__(self):
        self.docs = {}

    def find_one(self, query, projection=None):
        doc = self.docs.get(query["_id"])
        if not doc:
            return None
        if doc.get("active") is False:
            return None
        if not any(s["jti"] == query["sessions.jti"] for s in doc.get("sessions", [])):
            return None
        return {"_id": doc["_id"]}


class FakeDb:
    def __init__(self):
        self.users = FakeUsers()


class TokenAcceptanceTests(unittest.TestCase):
    def setUp(self):
        security._session_cache.clear()
        self.db = FakeDb()
        self.db.users.docs[ObjectId(LOGIN)] = {"_id": ObjectId(LOGIN), "sessions": [{"jti": "live-session"}]}
        patcher = patch("app.memory.mongo_client.get_db", return_value=self.db)
        patcher.start()
        self.addCleanup(patcher.stop)
        app = FastAPI()

        @app.get("/whoami")
        def whoami(user: dict = __import__("fastapi").Depends(security.get_current_user)):
            return {"sub": user["sub"]}

        self.client = TestClient(app)

    def call(self, token: str) -> int:
        return self.client.get("/whoami", headers={"Authorization": f"Bearer {token}"}).status_code

    # --- accepted ---------------------------------------------------------
    def test_backend_bridge_token_is_accepted(self):
        self.assertEqual(self.call(make({"sub": LOGIN, "organizationId": ORG})), 200)

    def test_service_token_is_accepted(self):
        self.assertEqual(self.call(make({"sub": "system", "organizationId": ORG, "roles": ["service"]})), 200)

    def test_live_session_token_is_accepted(self):
        self.assertEqual(self.call(make({"sub": LOGIN, "organizationId": ORG, "jti": "live-session"})), 200)

    # --- refused ----------------------------------------------------------
    def test_two_factor_challenge_token_is_refused(self):
        self.assertEqual(self.call(make({"sub": LOGIN, "purpose": "login-2fa-challenge"})), 401)

    def test_oauth_states_are_refused(self):
        for purpose in ("gmail-oauth", "outlook-oauth", "outlook-admin-consent", "xero-oauth", "oauth-login"):
            with self.subTest(purpose=purpose):
                self.assertEqual(self.call(make({"sub": LOGIN, "organizationId": ORG, "purpose": purpose})), 401)

    def test_revoked_session_is_refused(self):
        self.assertEqual(self.call(make({"sub": LOGIN, "organizationId": ORG, "jti": "logged-out"})), 401)

    def test_deactivated_account_is_refused(self):
        self.db.users.docs[ObjectId(LOGIN)]["active"] = False
        self.assertEqual(self.call(make({"sub": LOGIN, "organizationId": ORG, "jti": "live-session"})), 401)

    def test_member_record_session_is_checked_on_the_login(self):
        member = str(ObjectId())
        ok = make({"sub": member, "loginUserId": LOGIN, "organizationId": ORG, "jti": "live-session"})
        self.assertEqual(self.call(ok), 200)
        bad = make({"sub": LOGIN, "loginUserId": member, "organizationId": ORG, "jti": "live-session"})
        self.assertEqual(self.call(bad), 401)

    def test_session_check_failure_refuses(self):
        with patch("app.memory.mongo_client.get_db", side_effect=RuntimeError("mongo down")):
            self.assertEqual(self.call(make({"sub": LOGIN, "organizationId": ORG, "jti": "uncached"})), 401)

    def test_forged_expired_expiryless_and_none_alg_tokens_are_refused(self):
        cases = {
            "forged": make({"sub": LOGIN}, key="another-secret-another-secret-0000"),
            "expired": make({"sub": LOGIN, "exp": int(time.time()) - 10}),
            "no expiry": make({"sub": LOGIN}, expires=False),
            "alg none": jwt.encode({"sub": LOGIN, "exp": int(time.time()) + 300}, None, algorithm="none"),
            "no subject": make({"organizationId": ORG}),
        }
        for name, token in cases.items():
            with self.subTest(case=name):
                self.assertEqual(self.call(token), 401)

    def test_mcp_uses_the_same_rules(self):
        class Req:
            def __init__(self, token):
                self.headers = {"authorization": f"Bearer {token}"}

        self.assertIsNone(mcp_server._verify_jwt(Req(make({"sub": LOGIN, "purpose": "login-2fa-challenge"}))))
        self.assertIsNone(mcp_server._verify_jwt(Req(make({"sub": LOGIN, "organizationId": ORG, "jti": "revoked"}))))
        self.assertIsNotNone(mcp_server._verify_jwt(Req(make({"sub": LOGIN, "organizationId": ORG}))))


if __name__ == "__main__":
    unittest.main()
