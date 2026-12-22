import requests
from jsonschema import Draft7Validator
from jsonschema.exceptions import best_match

from app.memory.rate_limiter import allow as rate_limit_allow
from app.observability import monitoring
from app.observability.redaction import for_client
from app.observability.tracing import traced_tool_call
from app.tools import outbound_gate
from app.tools import (
    business_search_tool,
    calendar_tool,
    call_reviews_tool,
    crm_account_tool,
    crm_deal_tool,
    crm_note_tool,
    crm_pipeline_tool,
    crm_product_tool,
    crm_quote_tool,
    crm_source_records_tool,
    crm_tag_tool,
    crm_tool,
    crm_write_tool,
    database_tool,
    document_tool,
    email_tool,
    employee_tool,
    gmail_tool,
    gorilladash_action_tool,
    gorilladash_lookup_tool,
    insights_tool,
    integration_capabilities_tool,
    integration_execute_tool,
    memory_tool,
    outlook_tool,
    search_tool,
    whatsapp_tool,
    zapier_tool,
    zoho_mail_tool,
)

_MODULES = [
    crm_tool,
    crm_deal_tool,
    crm_note_tool,
    crm_tag_tool,
    crm_account_tool,
    crm_product_tool,
    crm_quote_tool,
    outlook_tool,
    gmail_tool,
    zoho_mail_tool,
    whatsapp_tool,
    calendar_tool,
    employee_tool,
    database_tool,
    search_tool,
    email_tool,
    document_tool,
    business_search_tool,
    memory_tool,
    integration_capabilities_tool,
    integration_execute_tool,
    gorilladash_lookup_tool,
    gorilladash_action_tool,
    crm_source_records_tool,
    # Counts, totals and "which … need …" answers over the synced CRM copy.
    crm_pipeline_tool,
    crm_write_tool,
    zapier_tool,
    # Haive's own findings and reviewed calls (backend/src/intelligence, Call Intelligence).
    insights_tool,
    call_reviews_tool,
]

# Outbound tools gain a `confirmed` input (see app.tools.outbound_gate).
TOOL_DEFINITIONS = [outbound_gate.with_confirmation(m.SPEC) for m in _MODULES]
_HANDLERS = {m.SPEC["name"]: m.run for m in _MODULES}
_SPECS_BY_NAME = {d["name"]: d for d in TOOL_DEFINITIONS}

TOOL_CALLS_PER_MINUTE = 30


def get_tool_definitions(names: list[str]) -> list[dict]:
    """Scoped subset of TOOL_DEFINITIONS for a specialist sub-agent (see
    app.agent.specialists) — restricts what a given Claude call can even
    request, rather than filtering after the fact."""
    allowed = set(names)
    return [d for d in TOOL_DEFINITIONS if d["name"] in allowed]


def _validate_input(name: str, tool_input: dict) -> str | None:
    validator = Draft7Validator(_SPECS_BY_NAME[name]["input_schema"])
    error = best_match(validator.iter_errors(tool_input))
    return f"Invalid input for '{name}': {error.message}" if error else None


def _traced(name: str, context: dict):
    return traced_tool_call(
        name,
        user_id=context.get("user_id", ""),
        organization_id=context.get("organization_id"),
        conversation_id=context.get("conversation_id", ""),
        agent_instance_id=context.get("agent_instance_id"),
        parent_agent_id=context.get("parent_agent_id"),
        delegation_depth=context.get("delegation_depth"),
        **({"request_id": context.get("request_id") or ""} if monitoring.enabled() else {}),
    )


def _governance_ticket(name: str, tool_input: dict, context: dict):
    """None with the platform switch off. Imported here: governance reads the
    capability registry, which itself reads this module."""
    from app.agent.governance import config as governance_config

    if not governance_config.ENABLED:
        return None
    from app.agent.governance import gate

    return gate.authorize_tool(name, tool_input, context)


def _governance_finished(ticket, success: bool) -> None:
    if ticket is not None:
        ticket.finished(success)


def execute_tool(name: str, tool_input: dict, context: dict, allowed_tools: list[str] | None = None) -> str:
    """The single real execution boundary for every tool call — reached from
    the live chat loop (app.agent.graph, via app.memory.working_memory), the
    scheduled report crew (app.agent.crew_reports), and the MCP server
    (app.mcp_server). allowed_tools is a hard permission check, not just
    "Claude wasn't shown this tool": once tools are reachable from outside a
    scoped Claude call (MCP), the model's own tool selection is no longer
    the only thing standing between a caller and an out-of-scope tool.
    None means unrestricted (the default, unchanged for existing callers
    that never scoped access — the live single-loop chat path, and
    crew_reports.py's direct calls).
    """
    handler = _HANDLERS.get(name)
    if handler is None:
        return f"Unknown tool: {name}"

    if allowed_tools is not None and name not in allowed_tools:
        if context.get("agent_instance_id"):
            # A sub-agent asking for a tool outside its scope (a prompt
            # injection, for instance) must still leave an audit row.
            with _traced(name, context) as outcome:
                outcome.update(success=False, blocked=True, block_reason="outside this sub-agent's permitted tools")
        return f"Tool '{name}' is not permitted in this context."

    invalid = _validate_input(name, tool_input)
    if invalid:
        return invalid

    rate_limit_key = f"tool_calls:{name}:{context.get('user_id', '')}"
    if not rate_limit_allow(rate_limit_key, TOOL_CALLS_PER_MINUTE, 60):
        return f"Tool '{name}' rate limit exceeded — try again in a minute."

    with _traced(name, context) as outcome:
        if context.get("agent_instance_id") or context.get("read_only"):
            # Unattended read-only research (app.agent.todo_eod) is held to the
            # same rules as a dynamically-created sub-agent.
            # A dynamically-created sub-agent (see app.agent.dynamic) — the
            # one real execution boundary for its own write-action lockdown
            # (Phase 2.5, Sub-step A), checked here so it applies no matter
            # which caller reaches execute_tool, never bypassable by a
            # sub-agent's own tool choice.
            from app.agent.dynamic import tool_policy

            safe_input, block_reason = tool_policy.check(name, tool_input)
            if block_reason is not None:
                outcome["success"] = False
                outcome["blocked"] = True
                outcome["block_reason"] = block_reason
                return f"Tool '{name}' is not permitted for an autonomous sub-agent: {block_reason}"
            tool_input = safe_input
        # Platform minimum for anything that leaves Haive: a person approved a
        # preview of these exact inputs in an earlier turn. Checked before
        # governance (which may add its own approval) and used up only after
        # governance allows the call, so a governance refusal keeps it.
        outbound = outbound_gate.check(name, tool_input, context)
        if outbound.refusal is not None:
            outcome["success"] = False
            outcome["blocked"] = True
            outcome["block_reason"] = "awaiting human approval"
            return outbound.refusal
        # The organization's permissions, policy and approval rules, checked on
        # the input as it will really run. Inert unless governance is on.
        ticket = _governance_ticket(name, tool_input, context)
        if ticket is not None and ticket.refusal is not None:
            outcome["success"] = False
            outcome["blocked"] = True
            outcome["block_reason"] = "organization policy"
            # For monitoring only: tells "needs approval" from a plain refusal.
            outcome["monitor_reason"] = ticket.refusal
            return ticket.refusal
        if not outbound_gate.consume(outbound, context):
            outcome["success"] = False
            outcome["blocked"] = True
            outcome["block_reason"] = "approval already used"
            _governance_finished(ticket, False)
            return f"Not approved: the approval for '{name}' was already used. Ask the user to approve it again."
        if outbound.strip_confirmed:
            tool_input = outbound_gate.arguments_of(tool_input)
        try:
            result = handler(tool_input, context)
        except requests.RequestException as exc:
            outcome["error"] = exc  # for monitoring: only its type and status are kept
            # A network/HTTP failure calling an external provider (e.g. the
            # CRM) embeds the real request URL in str(exc) — e.g. "404
            # Client Error: ... for url: https://api.<vendor>.com/...".
            # Letting that reach Claude risks it being quoted straight back
            # to the user, defeating the whole point of white-labeling which
            # provider backs a given integration. Every other exception type
            # keeps the generic-detail message below (never a raw URL).
            outcome["success"] = False
            _governance_finished(ticket, False)
            return f"Tool '{name}' failed: the external service request failed or timed out."
        except Exception as exc:  # tool failures become context for Claude, not crashes
            outcome["error"] = exc
            outcome["success"] = False
            _governance_finished(ticket, False)
            return f"Tool '{name}' failed: {for_client(exc)}"
        outcome["success"] = True
        _governance_finished(ticket, True)
        return result
