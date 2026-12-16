"""Phase 5 over HTTP: real FastAPI routing, JWT verification and request
validation around the real service. Models, tools and billing are faked."""

import time
import unittest
from unittest.mock import patch

import jwt
from fastapi import FastAPI
from fastapi.testclient import TestClient

from tests.phase5_harness import ORG, OTHER_ORG, OTHER_USER, USER, WorkflowTest, action_step, raw_plan

from app.config import settings
from app.routes import agent_workflows

EMAIL = {"to": "boss@example.com", "subject": "S", "body": "B"}


def _expiry():
    # Every real token carries an expiry; app.security refuses one without.
    return int(time.time()) + 600


def token(user=USER, organization=ORG, key=None, **claims):
    claims = {"sub": user, "organizationId": organization, "jti": "session-1", "exp": _expiry(), **claims}
    return {"Authorization": f"Bearer {jwt.encode(claims, key or settings.jwt_secret, algorithm='HS256')}"}


class RouteTest(WorkflowTest):
    def setUp(self):
        super().setUp()
        # The session these tokens name is live (session revocation itself is
        # covered in tests/test_agent_token_acceptance.py).
        patcher = patch("app.security._session_is_live", return_value=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        app = FastAPI()
        app.include_router(agent_workflows.router)
        self.client = TestClient(app)

    def create_over_http(self, **headers):
        return self.client.post("/agent-workflows", json={"goal": "email boss@example.com"}, headers=token())

    def test_the_whole_flow_over_http(self):
        self.plan = raw_plan(action_step("mail", payload=dict(EMAIL)))
        created = self.create_over_http()
        self.assertEqual(created.status_code, 201, created.text)
        workflow_id = created.json()["id"]
        waiting = self.client.post(f"/agent-workflows/{workflow_id}/start", headers=token()).json()
        step = waiting["steps"][0]
        self.assertEqual((waiting["status"], step["status"]), ("awaiting_approval", "awaiting_approval"))
        done = self.client.post(
            f"/agent-workflows/{workflow_id}/steps/{step['id']}/decision",
            json={"decision": "approve", "payload_hash": step["action"]["payloadHash"]}, headers=token(),
        )
        self.assertEqual(done.json()["status"], "completed", done.text)
        self.assertEqual(len(self.tool_calls), 1)
        for secret in ("costUsd", "spentUsd", "diagnostics", "requestId"):
            self.assertNotIn(secret, done.text)
        listed = self.client.get("/agent-workflows", headers=token()).json()["workflows"]
        self.assertEqual([w["id"] for w in listed], [workflow_id])
        self.assertEqual(self.client.get("/agent-workflows/metrics", headers=token()).status_code, 200)

    def test_missing_forged_and_service_tokens_are_refused(self):
        paths = [("get", "/agent-workflows"), ("get", "/agent-workflows/metrics"), ("post", "/agent-workflows")]
        service_token = {"sub": USER, "organizationId": ORG, "roles": ["service"], "exp": _expiry()}
        for method, path in paths:
            body = {"json": {"goal": "g"}} if method == "post" else {}
            self.assertEqual(getattr(self.client, method)(path, **body).status_code, 401)
            forged = token(key="another-secret-another-secret-000000")
            self.assertEqual(getattr(self.client, method)(path, headers=forged, **body).status_code, 401)
            headers = {"Authorization": f"Bearer {jwt.encode(service_token, settings.jwt_secret, algorithm='HS256')}"}
            self.assertEqual(getattr(self.client, method)(path, headers=headers, **body).status_code, 403)
        self.assertEqual(self.model_requests, [])

    def test_another_user_gets_404_for_every_route(self):
        workflow_id = self.create_over_http().json()["id"]
        stranger = token(user=OTHER_USER)
        self.assertEqual(self.client.get(f"/agent-workflows/{workflow_id}", headers=stranger).status_code, 404)
        for action in ("start", "cancel"):
            response = self.client.post(f"/agent-workflows/{workflow_id}/{action}", headers=stranger)
            self.assertEqual(response.status_code, 404, action)

    def test_status_says_off_without_an_error(self):
        self.assertEqual(self.client.get("/agent-workflows/status", headers=token()).json(), {"enabled": True})
        with patch("app.agent.autonomy.config.AUTONOMY_ENABLED", False):
            response = self.client.get("/agent-workflows/status", headers=token())
            self.assertEqual((response.status_code, response.json()), (200, {"enabled": False}))
            self.assertEqual(self.create_over_http().status_code, 404)

    def test_bad_requests_are_rejected_before_the_service(self):
        base = "/agent-workflows/wf-x"
        bad = [
            ("/agent-workflows", {"goal": ""}),
            ("/agent-workflows", {"goal": "x" * 4001}),
            (f"{base}/steps/s1/decision", {"decision": "maybe", "payload_hash": "0" * 64}),
            (f"{base}/steps/s1/decision", {"decision": "approve", "payload_hash": "short"}),
            (f"{base}/answers", {"answers": []}),
            (f"{base}/retry", {"step_id": "../etc"}),
        ]
        for path, body in bad:
            self.assertEqual(self.client.post(path, json=body, headers=token()).status_code, 422, (path, body))

    def test_an_internal_error_reveals_nothing(self):
        with patch("app.agent.autonomy.service.list_workflows", side_effect=RuntimeError("mongodb://user:pw@host")):
            response = self.client.get("/agent-workflows", headers=token())
        self.assertEqual(response.status_code, 500)
        self.assertNotIn("mongodb", response.text)


if __name__ == "__main__":
    unittest.main()
