"""Phase 3.1: how this service proves to the backend that a delegated
execution's billing hold is its own request, and that both sides price it alike.

No request leaves the machine. The backend's side of the same contract is in
backend/src/billing/reserve-execution-security.spec.ts, which also runs this
client against the real route.

    .venv/Scripts/python.exe -m pytest tests/test_phase31_execution_auth.py
"""

import hashlib
import hmac
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import jwt

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import service_token  # noqa: E402
from app.billing import client as billing_client  # noqa: E402
from app.config import settings  # noqa: E402
from app.observability.cost import estimate_cost  # noqa: E402

BACKEND_BILLING = Path(__file__).resolve().parents[2] / "backend" / "src" / "billing"
SECRET = "jest-only-jwt-secret-not-used-anywhere-else"
DEDICATED = "a-dedicated-secret-of-at-least-32-characters"
AUDIENCE = "haive-backend:reserve-execution"
MODELS = ["claude-sonnet-4-6", "claude-haiku-4-5-20251001"]
DERIVED = hmac.new(SECRET.encode(), b"haive/internal/execution-budget/v1", hashlib.sha256).digest()


def _decode(token, key):
    return jwt.decode(token, key, algorithms=["HS256"], audience=AUDIENCE, issuer="haive-python-agent")


class _Settings(unittest.TestCase):
    def setUp(self):
        for name, value in (("jwt_secret", SECRET), ("internal_execution_secret", "")):
            p = patch.object(settings, name, value)
            p.start()
            self.addCleanup(p.stop)


class ExecutionTokenTests(_Settings):
    def _mint(self):
        return service_token.mint_execution_token("u1", "org1", "r1", 2.0, MODELS)

    def test_it_names_exactly_one_request_for_a_minute(self):
        claims = _decode(self._mint(), DERIVED)
        self.assertEqual(
            (claims["sub"], claims["organizationId"], claims["requestId"], claims["maxProviderCostUsd"], claims["models"]),
            ("u1", "org1", "r1", 2.0, MODELS),
        )
        self.assertEqual(claims["exp"] - claims["iat"], 60)

    def test_it_is_not_signed_with_the_key_user_tokens_use(self):
        with self.assertRaises(jwt.InvalidSignatureError):
            _decode(self._mint(), SECRET)

    def test_a_dedicated_secret_replaces_the_derived_key(self):
        with patch.object(settings, "internal_execution_secret", DEDICATED):
            token = self._mint()
        _decode(token, DEDICATED)
        with self.assertRaises(jwt.InvalidSignatureError):
            _decode(token, DERIVED)

    def test_a_short_dedicated_secret_is_refused(self):
        with patch.object(settings, "internal_execution_secret", "short"):
            with self.assertRaises(ValueError):
                self._mint()

    def test_the_header_and_key_label_match_the_backend_guard(self):
        guard = (BACKEND_BILLING / "guards" / "internal-execution.guard.ts").read_text(encoding="utf-8")
        for value in (
            service_token.INTERNAL_EXECUTION_HEADER.lower(), "haive-python-agent", AUDIENCE,
            "haive/internal/execution-budget/v1",
        ):
            self.assertIn(f"'{value}'", guard)


class _Response:
    def __init__(self, body):
        self._body = body

    def raise_for_status(self):
        pass

    def json(self):
        return self._body


class ExecutionBudgetRequestTests(_Settings):
    def setUp(self):
        super().setUp()
        for name, value in (("anthropic_model", MODELS[0]), ("anthropic_routing_model", MODELS[1])):
            p = patch.object(settings, name, value)
            p.start()
            self.addCleanup(p.stop)

    def _call(self, rates):
        body = {"affordableProviderCostUsd": 1.5, "rates": rates}
        with patch.object(billing_client.requests, "post", return_value=_Response(body)) as post:
            return billing_client.reserve_execution_budget("org1", "u1", "r1", 2.0), post

    def test_it_sends_both_credentials_and_no_price(self):
        result, post = self._call(billing_client.configured_model_rates())
        self.assertEqual(result, 1.5)
        sent, headers = post.call_args.kwargs["json"], post.call_args.kwargs["headers"]
        self.assertEqual(sent, {"requestId": "r1", "maxProviderCostUsd": 2.0, "models": MODELS})
        session = jwt.decode(headers["Authorization"].removeprefix("Bearer "), SECRET, algorithms=["HS256"])
        self.assertEqual(session["roles"], ["service"])
        self.assertNotIn("jti", session)  # the backend reads a jti as a login session
        claims = _decode(headers[service_token.INTERNAL_EXECUTION_HEADER], DERIVED)
        self.assertEqual({k: claims[k] for k in sent}, sent)

    def test_it_will_not_delegate_if_the_backend_priced_the_hold_differently(self):
        own = billing_client.configured_model_rates()
        dearer = [{**own[0], "inputCostPerMTokUsd": own[0]["inputCostPerMTokUsd"] * 2}, own[1]]
        for rates in (dearer, own[:1], list(reversed(own)), None, [{}, {}]):
            with self.subTest(rates=rates):
                with self.assertRaises(ValueError):
                    self._call(rates)


class RateContractTests(unittest.TestCase):
    def test_this_service_estimates_with_the_rates_the_backend_holds_with(self):
        contract = json.loads((BACKEND_BILLING / "execution-model-rates.contract.json").read_text(encoding="utf-8"))
        self.assertTrue(contract)
        for entry in contract:
            with self.subTest(model=entry["model"]):
                self.assertAlmostEqual(estimate_cost(1_000_000, 0, "anthropic", entry["model"]), entry["inputCostPerMTokUsd"])
                self.assertAlmostEqual(estimate_cost(0, 1_000_000, "anthropic", entry["model"]), entry["outputCostPerMTokUsd"])


if __name__ == "__main__":
    unittest.main()
