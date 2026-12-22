"""The Python half of the cross-service Call Copilot billing test. Not a
unittest module: backend/src/call-copilot/call-copilot-billing.cross-service.spec.ts
runs it against a throwaway MongoDB.

The real Call Copilot routes over real HTTP: the real token check, the real
model helper with its retry, and the real usage writes. Only the Anthropic
client is replaced, so no model is called and nothing is paid for. Marker words
in a transcript make the fake provider fail.

Prints "READY <port>" and serves until its stdin closes.
"""

import sys
import threading
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import uvicorn  # noqa: E402
from fastapi import FastAPI  # noqa: E402

from app.agent import anthropic_client  # noqa: E402
from app.config import settings  # noqa: E402
from app.routes import call_copilot  # noqa: E402

INPUT_TOKENS = 200_000
OUTPUT_TOKENS = 20_000
_attempts: dict[str, int] = {}

_RESULTS = {
    "analyze_call_segment": {"sentiment": "positive", "events": [], "recommendations": []},
    "summarize_call": {
        "headline": "h", "outcome": "no_decision", "summaryPoints": [], "customerNeeds": [],
        "concernsRaised": [], "keyTakeaways": [], "followUpActions": [],
    },
    # The call review's two steps. Empty is enough: what is tested is who pays for them.
    "evaluate_call": {},
    "review_call_evaluation": {},
    "generate_coaching_report": {
        "categoryScores": [], "whatWentWell": [], "whatToImprove": [], "whatWouldHaveDoneDifferently": [],
        "nextCallFocus": [], "keyMoments": [], "coachingSummary": "s", "voiceScript": "v",
    },
}


def _create(**kwargs):
    tool = kwargs["tools"][0]["name"]
    text = kwargs["messages"][0]["content"][0]["text"]
    if "PROVIDERDOWN" in text or (tool == "summarize_call" and "SUMMARYDOWN" in text):
        raise RuntimeError("fake provider is down")
    if tool == "analyze_call_segment" and "FAILONCE" in text:
        _attempts[text] = _attempts.get(text, 0) + 1
        if _attempts[text] == 1:
            raise RuntimeError("fake provider failed once")
    return SimpleNamespace(
        content=[SimpleNamespace(type="tool_use", input=_RESULTS[tool])],
        usage=SimpleNamespace(input_tokens=INPUT_TOKENS, output_tokens=OUTPUT_TOKENS),
    )


def main() -> None:
    if settings.smtp_host:
        raise SystemExit("SMTP must be blank for this test")
    anthropic_client._resolve_api_key = lambda: "fake-key"
    anthropic_client._client = lambda key: SimpleNamespace(messages=SimpleNamespace(create=_create))

    app = FastAPI()
    app.include_router(call_copilot.router)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    while not server.started:
        if not thread.is_alive():
            raise SystemExit("the server didn't start")
        thread.join(0.05)
    port = server.servers[0].sockets[0].getsockname()[1]
    print(f"READY {port}", flush=True)
    sys.stdin.read()
    server.should_exit = True
    thread.join(10)


if __name__ == "__main__":
    main()
