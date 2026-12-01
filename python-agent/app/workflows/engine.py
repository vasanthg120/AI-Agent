"""Generic workflow engine — a named, inspectable unit of automation
decoupled from any specific API route (see app.workflows.definitions for the
actual workflows).

Scheduling stays owned by the NestJS backend (@nestjs/schedule, already
wired to /reports/generate and /store-settings/run-now) — this engine
answers "what happens", not "when". Workflows here are triggered by an HTTP
call (app.routes.workflows) or a domain event (app.events.bus), never by
their own wall-clock timer, so there's exactly one scheduling system rather
than two that could drift out of sync.
"""

import logging
from dataclasses import dataclass
from typing import Callable

from app.agent.governance import config as governance_config
from app.observability import monitoring

logger = logging.getLogger(__name__)


@dataclass
class Workflow:
    name: str
    description: str
    run: Callable[[dict], dict]


_WORKFLOWS: dict[str, Workflow] = {}


def register(workflow: Workflow) -> None:
    _WORKFLOWS[workflow.name] = workflow


def list_workflows() -> list[dict]:
    return [{"name": w.name, "description": w.description} for w in _WORKFLOWS.values()]


class WorkflowNotPermitted(RuntimeError):
    """The organization's policy doesn't let this workflow run."""


def _governed(context: dict) -> dict:
    """Checks the organization's policy before anything runs. The organization
    is the caller's token or the user's account record, never a workflow input."""
    context = {k: v for k, v in context.items() if k != "governance_organization_id"}
    if not governance_config.ENABLED:
        return context
    from app.agent.governance import gate, policy

    user_id = context.get("user_id") or "*"
    try:
        organization_id = gate.governing_organization(context)
    except policy.GovernanceUnavailable as exc:
        raise WorkflowNotPermitted("your organization's policy couldn't be checked, so nothing was done") from exc
    # No credits are reserved for these workflows.
    reason = gate.unattended_refusal(organization_id, user_id, None, metered=False)
    if reason is not None:
        raise WorkflowNotPermitted(reason)
    if organization_id:
        context["governance_organization_id"] = organization_id
    return context


def run_workflow(name: str, context: dict | None = None) -> dict:
    workflow = _WORKFLOWS.get(name)
    if workflow is None:
        raise ValueError(f"Unknown workflow: {name}")
    context = _governed(context or {})
    logger.info("Running workflow '%s'", name)
    organization_id = context.get("organization_id") or context.get("governance_organization_id")
    with monitoring.execution(
        "background_workflow", monitoring.organization_of(organization_id, context.get("user_id", "")),
        user_id=context.get("user_id", ""),
    ):
        result = workflow.run(context)
    logger.info("Workflow '%s' completed", name)
    return result
