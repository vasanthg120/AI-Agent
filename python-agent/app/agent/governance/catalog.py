"""What each registered tool is, for governance: the integration it reaches, the
kind of data it touches and whether one call changes something.

EVERY registered tool must be in TOOLS (a test fails until it is). An unlisted
one is treated as a write to an unknown integration.

backend/src/agent-governance/governance-catalog.contract.json lists the same
tool names and integration ids for the settings screen; a test on each side
compares it with its own copy.
"""

import re

from app.agent.dynamic import capabilities as capability_module
from app.agent.dynamic import tool_policy

INTEGRATIONS = (
    "crm", "outlook", "gmail", "zoho_mail", "email_smtp", "whatsapp", "gorilladash", "zapier", "custom_integrations",
    "web_search", "internal",
)
DATA_CATEGORIES = ("crm", "email", "calendar", "documents", "business_data", "employees", "external", "internal")
APPROVAL_CATEGORIES = ("communication", "crm_write", "financial", "integration")

# tool -> (integration, data category, approval category of a write)
TOOLS: dict[str, tuple[str, str, str]] = {
    "business_insights": ("internal", "business_data", "integration"),
    "calendar_tool": ("outlook", "calendar", "integration"),
    "call_reviews": ("internal", "employees", "integration"),
    "crm_account": ("crm", "crm", "crm_write"),
    "crm_contact": ("crm", "crm", "crm_write"),
    "crm_create_task": ("crm", "crm", "crm_write"),
    "crm_deal": ("crm", "crm", "crm_write"),
    "crm_note": ("crm", "crm", "crm_write"),
    "crm_product": ("crm", "crm", "crm_write"),
    "crm_quote": ("crm", "crm", "crm_write"),
    "crm_source_records": ("crm", "crm", "crm_write"),
    "crm_pipeline_summary": ("crm", "crm", "crm_write"),
    "crm_tag": ("crm", "crm", "crm_write"),
    "employee_lookup": ("internal", "employees", "integration"),
    "gmail_lookup": ("gmail", "email", "integration"),
    "gorilladash_action": ("gorilladash", "crm", "integration"),
    "gorilladash_lookup": ("gorilladash", "crm", "integration"),
    "integration_capabilities": ("custom_integrations", "internal", "integration"),
    "integration_execute": ("custom_integrations", "external", "integration"),
    "outlook_lookup": ("outlook", "email", "integration"),
    "query_database": ("internal", "business_data", "integration"),
    "remember": ("internal", "internal", "integration"),
    "search_business_context": ("internal", "business_data", "integration"),
    "search_documents": ("internal", "documents", "integration"),
    "send_email": ("email_smtp", "email", "communication"),
    "send_whatsapp_message": ("whatsapp", "external", "communication"),
    "web_search": ("web_search", "external", "integration"),
    "zapier": ("zapier", "external", "integration"),
    "zoho_mail_lookup": ("zoho_mail", "email", "integration"),
}
UNKNOWN_TOOL = ("unknown", "external", "integration")

# Tools whose one name covers many provider operations.
_GENERIC_WRITERS = ("integration_execute", "zapier", "gorilladash_action")
_OPERATION_FIELDS = (
    "tool_name", "action", "operation", "capability", "capability_key", "key", "name", "endpoint", "path",
    "resource_key", "endpoint_key",
)
_FINANCIAL = re.compile(r"invoice|payment|payout|refund|billing|\bbill\b|charge|transfer|credit.?note|expense|payroll", re.I)


def describe(tool: str) -> tuple[str, str, str]:
    return TOOLS.get(tool, UNKNOWN_TOOL)


def integration_of(tool: str) -> str:
    return describe(tool)[0]


def integrations_of(tool: str, tool_input: dict) -> tuple[str, ...]:
    """Every integration id a rule may name for this call. A custom connector is
    also addressable by its provider, as "custom:<provider>"."""
    ids = [integration_of(tool)]
    if tool == "integration_execute":
        provider = str(tool_input.get("provider") or "").strip().lower()
        if provider:
            ids.append(f"custom:{provider}")
    return tuple(ids)


def data_category_of(tool: str) -> str:
    return describe(tool)[1]


def is_write(tool: str, tool_input: dict) -> bool:
    """Whether this one call can change an external or business system. Follows
    the sub-agent tool policy's own classification."""
    kind = tool_policy.TOOL_CLASSIFICATION.get(tool)
    if kind in (tool_policy.READ_ONLY, tool_policy.MEMORY_WRITE):
        return False
    if kind == tool_policy.READ_ACTIONS:
        return tool_input.get("action") not in tool_policy._READ_ACTIONS.get(tool, set())
    if kind == tool_policy.PREVIEW_ONLY:
        return bool(tool_input.get("confirmed"))
    return True


def approval_categories(tool: str, tool_input: dict) -> tuple[str, ...]:
    """The categories a write falls in. A financial-looking operation of a
    generic tool is in both, so either kind of rule applies."""
    categories = [describe(tool)[2]]
    if tool in _GENERIC_WRITERS:
        text = " ".join(
            re.sub(r"[_\-./]", " ", str(tool_input.get(field) or "")) for field in _OPERATION_FIELDS
        )
        if _FINANCIAL.search(text):
            categories.append("financial")
    return tuple(categories)


def capabilities_of(tool: str, organization_id: str | None) -> list[str]:
    return [c.id for c in capability_module.registry.all(organization_id) if tool in c.tools]
