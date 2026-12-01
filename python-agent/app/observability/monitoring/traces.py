"""Groups the Langfuse observations of one execution into one trace (Phase 7.5).

    agent.execution                 one per execution
      agent: <name>                 one per sub-agent that did something
        <model and tool calls>
      <model and tool calls>        calls with no sub-agent

The trace id is derived from the organization and the execution (a workflow's
runs share the workflow's), so it is the same in every thread and process and a
trace can't be created twice. The parent spans are opened on first use and
closed when the execution ends.

Used only with AGENT_MONITORING_ENABLED on; app.core.langfuse_config calls in
here only after it has a working client. Nothing raises, and no prompt, reply
or tool content is put on a parent span.
"""

import logging
import threading
import time
from collections import OrderedDict

from app.observability.monitoring import config

logger = logging.getLogger(__name__)

MAX_OPEN = 500
_URL_RETRY_SECONDS = 60

_lock = threading.RLock()
_open: "OrderedDict[tuple[str, str], dict]" = OrderedDict()
_url_failed_at = float("-inf")


def trace_id_for(client, organization_id: str, seed_id: str) -> str:
    return client.create_trace_id(seed=f"{organization_id}:{seed_id}")


def sampled_in(trace_id: str, sampling_rate: float) -> bool:
    """Decided per trace, so a trace is kept whole or not at all."""
    if sampling_rate >= 100:
        return True
    if sampling_rate <= 0:
        return False
    return int(trace_id[:8], 16) / 0x100000000 * 100 < sampling_rate


def _end(observation, **update) -> None:
    try:
        if update:
            observation.update(**update)
        observation.end()
    except Exception as exc:
        logger.warning("Could not close a Langfuse span: %s", type(exc).__name__)


def _close(entry: dict, status: str | None) -> None:
    for observation in entry["agents"].values():
        _end(observation)
    if status is None:
        _end(entry["root"])
        return
    _end(
        entry["root"],
        metadata={**entry["metadata"], "executionStatus": status},
        level="DEFAULT" if status == "completed" else "WARNING" if status in ("partially_completed", "cancelled") else "ERROR",
    )


def plan(client, settings_, organization_id: str | None, request_id: str, agent_instance_id: str | None):
    """(trace_context, sampled) for one observation, or (None, None) when this
    call doesn't belong to a known execution: then it is traced as before."""
    if not config.ENABLED or not request_id:
        return None, None
    try:
        from app.observability import monitoring

        info = monitoring.execution_info(organization_id, request_id)
        organization_id = organization_id or info.get("organizationId")
        if not organization_id:
            return None, None
        execution_id = info.get("executionId") or request_id
        trace_id = trace_id_for(client, organization_id, info.get("workflowId") or execution_id)
        if not sampled_in(trace_id, settings_.sampling_rate):
            return None, False
        with _lock:
            key = (organization_id, execution_id)
            entry = _open.get(key)
            if entry is not None and entry["client"] is not client:  # the configuration changed
                _close(_open.pop(key), None)
                entry = None
            if entry is None:
                metadata = {
                    "organizationId": organization_id,
                    "executionId": execution_id,
                    **{
                        k: info[k]
                        for k in ("userId", "parentExecutionId", "workflowId", "agentId", "executionType")
                        if info.get(k)
                    },
                }
                root = client.start_observation(
                    name="agent.execution", as_type="agent", trace_context={"trace_id": trace_id}, metadata=metadata
                )
                entry = _open[key] = {"client": client, "root": root, "agents": {}, "metadata": metadata}
                while len(_open) > MAX_OPEN:
                    _close(_open.popitem(last=False)[1], None)
            parent = entry["root"]
            if agent_instance_id:
                parent = entry["agents"].get(agent_instance_id)
                if parent is None:
                    agent = monitoring.agent_info(execution_id, agent_instance_id)
                    parent = entry["agents"][agent_instance_id] = entry["root"].start_observation(
                        name=f"agent:{agent.get('name') or 'sub-agent'}",
                        as_type="agent",
                        metadata={
                            "organizationId": organization_id,
                            "executionId": execution_id,
                            "agentId": agent_instance_id,
                            **{k: agent[k] for k in ("parentId", "specialist", "depth") if agent.get(k)},
                        },
                    )
            return {"trace_id": trace_id, "parent_span_id": parent.id}, True
    except Exception as exc:
        logger.warning("Could not place a call in its Langfuse trace: %s", type(exc).__name__)
        return None, None


def trace_url(client, trace_id: str) -> str | None:
    """The link to the trace. Looking up the project is a network call, so after
    a failure it isn't tried again for a minute: an unreachable Langfuse must
    not slow every model call. The trace id is kept either way."""
    global _url_failed_at
    if time.monotonic() - _url_failed_at < _URL_RETRY_SECONDS:
        return None
    try:
        return client.get_trace_url(trace_id=trace_id)
    except Exception as exc:
        _url_failed_at = time.monotonic()
        logger.warning("Could not look up a Langfuse trace link: %s", type(exc).__name__)
        return None


def finish(organization_id: str, execution_id: str, status: str) -> None:
    with _lock:
        entry = _open.pop((organization_id, execution_id), None)
    if entry is not None:
        _close(entry, status)


def reset() -> None:
    global _url_failed_at
    with _lock:
        _open.clear()
    _url_failed_at = float("-inf")
