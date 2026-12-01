"""The Python half of the cross-service governance test. Not a unittest module:
backend/src/agent-governance/agent-governance.cross-service.spec.ts runs it, one
step at a time, against a running backend, a throwaway MongoDB and Redis.

Nothing here is faked: the real tool boundary, the real billing client calling
the real backend over HTTP, and the real tool handlers. With SMTP blank the email
tool sends nothing and says so. No model is called.

Prints one JSON object as its last line.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.governance import context, gate  # noqa: E402
from app.billing import client as billing_client  # noqa: E402
from app.billing.client import InsufficientCreditsError  # noqa: E402
from app.config import settings  # noqa: E402
from app.observability import execution_store  # noqa: E402
from app.tools.registry import execute_tool  # noqa: E402

EMAIL = {"to": "customer@example.test", "subject": "Hello", "body": "Body"}


def tool(args, name, tool_input, request_id):
    return execute_tool(name, tool_input, {
        "user_id": args["userId"], "organization_id": args["organizationId"], "conversation_id": "cross",
        "request_id": request_id,
    })


def reserve(args, request_id, **extra):
    try:
        result = billing_client.reserve(args["organizationId"], args["userId"], request_id, "cross", **extra)
    except InsufficientCreditsError as exc:
        return {"refused": exc.message}
    return {"held": result["estimatedCredits"], "reservationId": result["reservationId"]}


def step_email(args):
    context.bind(args["requestId"], None)
    return {"reply": tool(args, "send_email", EMAIL, args["requestId"])}


def step_read(args):
    return {"reply": tool(args, "crm_deal", {"action": "list"}, args["requestId"])}


def step_billing(args):
    if settings.smtp_host:
        raise SystemExit("SMTP must be blank for this test")
    blocked = reserve(args, "cross-blocked", agent_id="sales_consultant")
    allowed = reserve(args, "cross-run", **gate.billing_context(None))
    affordable = billing_client.reserve_execution_budget(
        args["organizationId"], args["userId"], "cross-run", 0.5
    )
    # What a model call would have recorded; settlement adds these up.
    execution_store.record_llm_execution(
        organization_id=args["organizationId"], user_id=args["userId"], conversation_id="cross", name="llm",
        provider="anthropic", model=settings.anthropic_model, input_tokens=20_000, output_tokens=1_000,
        cost_usd=0.075, latency_ms=1.0, success=True, error=None, request_id="cross-run",
    )
    settled = billing_client.settle(args["organizationId"], args["userId"], "cross-run")
    return {"blocked": blocked, "allowed": allowed, "affordableUsd": affordable, "settled": settled}


STEPS = {"email": step_email, "read": step_read, "billing": step_billing}

if __name__ == "__main__":
    output = STEPS[sys.argv[1]](json.loads(sys.argv[2]))
    print(json.dumps(output))
