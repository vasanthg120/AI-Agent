"""The only writes a workflow can ever propose, and who may approve each.

A tool is listed only if its reply says unambiguously when it succeeded (see
app.agent.autonomy.actions.interpret). gorilladash_action, zapier,
integration_execute, send_whatsapp_message and remember are left out: their
confirmation rules or success replies don't allow that, or no user permission
covers them. Adding one means adding its permission, availability check and
reply rules here and in actions.py, with tests.
"""

from dataclasses import dataclass

from app.agent.dynamic import availability
from app.config import settings
from app.tools.registry import TOOL_DEFINITIONS

DISABLED_TEXT = "your organization hasn't turned on approved actions"


@dataclass(frozen=True)
class ActionSpec:
    tool: str
    label: str
    permissions: tuple[str, ...]  # all of these, for a user held to a permission list
    # Inputs naming who or where the write goes. A value the user never typed is
    # pointed out before approval.
    target_fields: tuple[str, ...] = ()


ACTIONS: dict[str, ActionSpec] = {
    "crm_create_task": ActionSpec(
        "crm_create_task", "Create a CRM follow-up task", ("customers:view", "customers:create"),
        ("source", "related_external_id"),
    ),
    "send_email": ActionSpec("send_email", "Send an email", ("email:create",), ("to",)),
}


def input_schema(tool: str) -> dict:
    """The tool's own schema without `confirmed`: only code sets that, after
    approval."""
    spec = next(d for d in TOOL_DEFINITIONS if d["name"] == tool)
    schema = spec["input_schema"]
    return {
        **schema,
        "properties": {k: v for k, v in schema["properties"].items() if k != "confirmed"},
        "additionalProperties": False,
    }


def blocked_reason(
    tool: str, *, organization_id: str, user_id: str, access: "availability.UserAccess",
    role_tools: list[str] | None, actions_enabled: bool,
) -> tuple[str, str] | None:
    """(code, reason) why this user can't run this write now, else None. Checked
    when the plan is made, when the payload is prepared and again immediately
    before it is executed."""
    spec = ACTIONS.get(tool)
    if spec is None:
        return "unsupported", "workflows can't perform this action"
    if not actions_enabled:
        return "disabled", DISABLED_TEXT
    # An unreadable or foreign user record holds nothing.
    if access.mode == "unknown" or not access.holds(spec.permissions):
        return "not_permitted", "your access doesn't include it"
    if role_tools is not None and tool not in role_tools:
        return "tools_not_allowed", "the selected agent isn't allowed this tool"
    if tool == "send_email":
        # Without a mail server the tool answers "Stub: would email ...".
        if not settings.smtp_host:
            return "not_connected", "outgoing email isn't set up on this server"
        return None
    status, reason = availability.check_tool(tool, organization_id, user_id)
    if status != availability.OK:
        return "not_connected", reason or "its connection could not be checked"
    return None


def available(**kwargs) -> list[str]:
    return [tool for tool in ACTIONS if blocked_reason(tool, **kwargs) is None]
