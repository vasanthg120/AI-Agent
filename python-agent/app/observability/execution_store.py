"""Persists what app.observability.tracing's context managers already
compute (latency/tokens/cost/success) to Mongo — the OTel spans alone are
console-only in this dev environment (see tracing.py's docstring) and were
never queryable by the NestJS backend's Command Center API.

Field names are deliberately camelCase, not Python's native snake_case —
every other collection in this shared "agent" database (Conversation,
DailyReport, TimelineEvent, ...) uses camelCase, and NestJS reads this
collection directly (read-only from its side; this module is the only
writer), so matching that convention keeps the database internally
consistent instead of introducing the one snake_case collection in it.
"""

from datetime import datetime, timezone

from app.memory.mongo_client import get_db


def record_llm_execution(
    *,
    organization_id: str | None,
    user_id: str,
    conversation_id: str,
    name: str,
    provider: str,
    model: str,
    input_tokens: int,
    output_tokens: int,
    cost_usd: float | None,
    latency_ms: float,
    success: bool,
    error: str | None,
    request_id: str = "",
    cache_creation_input_tokens: int = 0,
    cache_read_input_tokens: int = 0,
    langfuse_trace_id: str | None = None,
    langfuse_trace_url: str | None = None,
    reasoning_tokens: int | None = None,
    agent_instance_id: str | None = None,
    parent_agent_id: str | None = None,
    delegation_depth: int | None = None,
    settlement_cost_usd: float | None = None,
    execution_ref: str = "",
) -> None:
    now = datetime.now(timezone.utc)
    # Written only where the customer-charge fallback differs from the provider
    # cost (see app.observability.cost.settlement_fallback_cost). The backend
    # falls back to costUsd when it is absent.
    charge_basis = {} if settlement_cost_usd is None else {"settlementCostUsd": settlement_cost_usd}
    # The execution a call belongs to when it is NOT billed to it. Settlement
    # reads requestId only (see app.billing.attribution).
    reference = {"executionRef": execution_ref} if execution_ref else {}
    get_db().agent_executions.insert_one(
        {
            **charge_basis,
            **reference,
            "organizationId": organization_id,
            "userId": user_id,
            "conversationId": conversation_id,
            # Correlates this row back to the billing reservation that
            # pre-authorized the chat turn it belongs to (see
            # backend/src/billing/reservation.service.ts's settle()) — empty
            # string for call sites that don't thread a request_id through
            # yet (e.g. the scheduled report crew), which settle() simply
            # won't find any rows for.
            "requestId": request_id,
            "kind": "llm",
            "name": name,
            "provider": provider,
            "model": model,
            "inputTokens": input_tokens,
            "outputTokens": output_tokens,
            # Cache tokens are reported separately by Anthropic and are NOT
            # already included in inputTokens — see cost.py's docstring.
            # totalTokens intentionally excludes them too (matches Anthropic's
            # own "input + output" definition of billable-turn size); they're
            # kept as their own fields for the Admin token-usage breakdown.
            "cacheCreationInputTokens": cache_creation_input_tokens,
            "cacheReadInputTokens": cache_read_input_tokens,
            "totalTokens": input_tokens + output_tokens,
            "costUsd": cost_usd,
            "currency": "USD",
            "latencyMs": latency_ms,
            "success": success,
            "error": error,
            "occurredAt": now,
            # Written directly (not left to Mongoose's timestamps:true) —
            # this collection's sole writer is pymongo, which bypasses
            # Mongoose's document middleware entirely.
            "createdAt": now,
            # Only set when Langfuse actually created a trace for this call
            # (see app/core/langfuse_config.py) — None means no trace exists
            # for this row, same "never fabricated" rule every other
            # optional field here follows.
            "langfuseTraceId": langfuse_trace_id,
            "langfuseTraceUrl": langfuse_trace_url,
            # groq's CompletionUsage.completion_tokens_details.reasoning_tokens
            # (see groq_client.py) — None for every other provider/call site,
            # which don't expose an equivalent field in this codebase today.
            "reasoningTokens": reasoning_tokens,
            # Delegation-tree identity (app.agent.dynamic, Phase 4) — None
            # for every call that doesn't belong to a dynamic agent's own
            # execution (the fixed-specialist path, the plain single-loop
            # path, crew_reports.py, ...), same "never fabricated" rule
            # every other optional field here follows. Lets the NestJS
            # Command Center reconstruct a request's full delegation tree
            # from this collection's own requestId-grouped rows.
            "agentInstanceId": agent_instance_id,
            "parentAgentId": parent_agent_id,
            "delegationDepth": delegation_depth,
        }
    )


def record_tool_execution(
    *,
    organization_id: str | None,
    user_id: str,
    conversation_id: str,
    name: str,
    latency_ms: float,
    success: bool,
    agent_instance_id: str | None = None,
    parent_agent_id: str | None = None,
    delegation_depth: int | None = None,
    blocked: bool = False,
    block_reason: str | None = None,
) -> None:
    now = datetime.now(timezone.utc)
    get_db().agent_executions.insert_one(
        {
            "organizationId": organization_id,
            "userId": user_id,
            "conversationId": conversation_id,
            "kind": "tool",
            "name": name,
            # Set only when app.agent.dynamic.tool_policy refused a dynamic
            # sub-agent's write/irreversible tool call outright — a
            # queryable audit trail of what was attempted and blocked,
            # reusing this collection rather than a new one (Phase 2.5,
            # Sub-step A). False/None for every ordinary successful or
            # failed call, dynamic or not.
            "blocked": blocked,
            "blockReason": block_reason,
            "latencyMs": latency_ms,
            "success": success,
            "occurredAt": now,
            "createdAt": now,
            "agentInstanceId": agent_instance_id,
            "parentAgentId": parent_agent_id,
            "delegationDepth": delegation_depth,
        }
    )
