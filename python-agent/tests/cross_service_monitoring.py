"""The Python half of the cross-service monitoring test. Not a unittest module:
backend/src/agent-monitoring/agent-monitoring.cross-service.spec.ts runs it
against a running backend, a throwaway MongoDB and Redis.

One real chat turn: the real route, the real billing client calling the real
backend (reserve, then settle or release), the real usage and monitoring writes.
Only the agent run is replaced, by one model call record and one tool call, with
no model called. Whether monitoring is on comes from AGENT_MONITORING_ENABLED.

Prints one JSON object as its last line.
"""

import json
import sys
import threading
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.personas import Persona  # noqa: E402
from app.billing import client as billing_client  # noqa: E402
from app.config import settings  # noqa: E402
from app.models.schemas import ChatRequest  # noqa: E402
from app.observability import monitoring  # noqa: E402
from app.observability.tracing import traced_llm_call, traced_tool_call  # noqa: E402
from app.routes import chat  # noqa: E402


def main(args: dict) -> dict:
    if settings.smtp_host:
        raise SystemExit("SMTP must be blank for this test")
    organization_id, user_id = args["organizationId"], args["userId"]
    seen: dict = {}
    closed = threading.Event()

    def run_agent(state):
        seen["requestId"] = state["request_id"]
        ids = {"organization_id": state["organization_id"], "conversation_id": "cross"}
        with traced_llm_call(
            "chat", user_id=user_id, provider="anthropic", model=settings.anthropic_model,
            request_id=state["request_id"], **ids,
        ) as usage:
            usage.update(input_tokens=20_000, output_tokens=1_000)
        with traced_tool_call("crm_deal", user_id, request_id=state["request_id"], **ids) as outcome:
            outcome["success"] = True
        if args.get("fail"):
            raise RuntimeError("the agent broke; password=hunter2 for jane@example.test")
        return {"messages": [], "tools_used": ["crm_deal"], "suggestions": []}

    def closing(real):
        def run(*a, **kw):
            try:
                return real(*a, **kw)
            finally:
                closed.set()

        return run

    payload = ChatRequest(user_id=user_id, conversation_id="cross", message="hello")
    with patch.object(chat, "run_agent", side_effect=run_agent), patch.object(
        chat, "resolve_persona", return_value=Persona(None, None, None)
    ), patch.object(chat, "_build_messages", return_value=[]), patch.object(
        chat, "_system_prompt_with_memory", return_value=None
    ), patch.object(chat, "_with_attachments", return_value=None), patch.object(
        chat, "_extract_memory_in_background"
    ), patch.object(chat, "final_text", return_value="reply"), patch.object(
        billing_client, "settle", closing(billing_client.settle)
    ), patch.object(billing_client, "release", closing(billing_client.release)):
        try:
            chat.chat(payload, {"sub": user_id, "organizationId": organization_id})
            failed = False
        except RuntimeError:
            failed = True
        if not closed.wait(60):
            raise SystemExit("billing was never closed")
    if not monitoring.flush(30):
        raise SystemExit("monitoring didn't finish writing")
    return {"requestId": seen["requestId"], "failed": failed}


if __name__ == "__main__":
    output = main(json.loads(sys.argv[1]))
    print(json.dumps(output))
