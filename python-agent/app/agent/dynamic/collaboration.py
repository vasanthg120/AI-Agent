"""How a sub-agent tells the coordinator it is blocked or needs help.

Sub-agents never talk to each other. A sub-agent may end its reply with one
report block; master_agent reads it, decides what to grant within the
request's limits, and runs the sub-agent at most ONE more time with the
outcome. A report in that second reply is recorded but never acted on, so a
collaboration can't loop.

A plain text block, not a tool: a new entry in the tool registry would also be
offered to normal chat.

The report is model output (and could echo text planted in a tool result), so
granting it never widens anything: a requested specialist gets a subset of the
requester's tools, and context only from what the requester's parent holds.
"""

import json
import re
from typing import NamedTuple

REQUEST_TYPES = ("specialist", "additional_context", "retry", "resolve_conflict")
CONTEXT_KINDS = ("memory", "documents", "conversation")
_STATUSES = ("complete", "partial", "blocked")
MAX_REQUESTS = 3
_MAX_BLOCKERS = 5
_MAX_TEXT = 600

_BLOCK = re.compile(r"\s*<coordinator_report>(.*?)</coordinator_report>\s*\Z", re.DOTALL)

PROMPT_ADDENDUM = """

If your task is fully done, just answer. If it is NOT fully done, give what you have and end your \
reply with exactly one report block for the coordinator:
<coordinator_report>{"status": "partial", "blockers": ["what stopped you"], "requests": []}</coordinator_report>
status is "partial" or "blocked". Each entry in requests is one of:
- {"type": "specialist", "task": "a self-contained detail another agent should investigate", "tools": ["tool names you hold"]}
- {"type": "additional_context", "context": "memory" | "documents" | "conversation", "reason": "why"}
- {"type": "retry", "reason": "what you would do differently"}
- {"type": "resolve_conflict", "reason": "which results disagree"}
Ask only for what is essential. You get at most one more turn."""


class Report(NamedTuple):
    status: str
    blockers: list[str]
    requests: list[dict]


def _text(value: object) -> str:
    return value.strip()[:_MAX_TEXT] if isinstance(value, str) else ""


def extract(reply: str) -> tuple[str, Report | None]:
    """(reply without the trailing report block, the report if it is usable).
    Only a block at the very end counts."""
    match = _BLOCK.search(reply or "")
    if match is None:
        return reply, None
    clean = reply[: match.start()].rstrip()
    try:
        data = json.loads(match.group(1).strip())
    except json.JSONDecodeError:
        data = None
    if not isinstance(data, dict):
        # Something was wrong enough to report, so it isn't called complete.
        return clean, Report("partial", ["the agent sent an unreadable status report"], [])

    status = data.get("status") if data.get("status") in _STATUSES else "partial"
    raw_blockers = data.get("blockers") if isinstance(data.get("blockers"), list) else []
    blockers = [t for t in (_text(b) for b in raw_blockers) if t][:_MAX_BLOCKERS]
    raw_requests = data.get("requests") if isinstance(data.get("requests"), list) else []
    requests = []
    for raw in raw_requests:
        if not isinstance(raw, dict) or raw.get("type") not in REQUEST_TYPES:
            continue
        requests.append(
            {
                "type": raw["type"],
                "task": _text(raw.get("task")),
                "reason": _text(raw.get("reason")),
                "context": raw.get("context") if raw.get("context") in CONTEXT_KINDS else None,
                "tools": [t for t in raw.get("tools") or [] if isinstance(t, str)] if isinstance(raw.get("tools"), list) else [],
            }
        )
        # Optional (Phase 4.4); app.agent.dynamic.selection decides whether it applies.
        if _text(raw.get("specialist")):
            requests[-1]["specialist"] = _text(raw.get("specialist"))[:40]
    return clean, Report(status, blockers, requests[:MAX_REQUESTS])
