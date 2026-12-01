"""Phase 7 switches. Off by default: with AGENT_MONITORING_ENABLED unset, no
monitoring record is written, no index is created and Langfuse traces are
shaped exactly as before."""

import os


def _flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes")


def _days(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, "") or default)
    except ValueError:
        return default
    return min(max(value, 1), 730)


ENABLED = _flag("AGENT_MONITORING_ENABLED")
# How long monitoring and failure records are kept (TTL index on expireAt).
RETENTION_DAYS = _days("AGENT_MONITORING_RETENTION_DAYS", 90)

RUNS = "agent_monitor_runs"
FAILURES = "agent_monitor_failures"

MAX_ACTIVITY = 100  # newest events kept on one execution record
MAX_AGENTS = 200
MAX_FAILURE_EVENTS = 50  # distinct events counted on one failure record
