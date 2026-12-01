"""Gates, platform limits and one organization's workflow preferences.

Four things must all be true before a workflow can be created or run:

  DYNAMIC_AGENTS_ENABLED               the platform switch for delegation
  DYNAMIC_AGENTS_SPECIALISTS_ENABLED   the capability registry, which is what
                                       applies the user's permissions
  DYNAMIC_AGENTS_AUTONOMY_ENABLED      this phase (default off)
  dynamicAgentsSettings.enabled        the organization's own opt-in

Executing an approved write also needs the organization's
dynamicAgentsSettings.workflow.actionsEnabled (default off).

An organization's preferences can only narrow or reorder: they never add a
tool, a permission or budget beyond the platform's.
"""

import os
from typing import NamedTuple

from app.agent.dynamic import org_limits, runner
from app.agent.governance import config as governance_config


def _flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes")


def _number(name: str, default: float, low: float, high: float) -> float:
    """A blank or unreadable value means the default."""
    try:
        value = float(os.environ.get(name, "").strip() or default)
    except ValueError:
        return default
    return min(max(value, low), high) if value == value else default  # NaN


AUTONOMY_ENABLED = _flag("DYNAMIC_AGENTS_AUTONOMY_ENABLED")

MAX_STEPS = 8  # in one plan
MAX_TOTAL_STEPS = 16  # including every revision
MAX_QUESTIONS = 5
MAX_CLARIFICATION_ROUNDS = 3
MAX_REPLANS = 2
MAX_STEP_ATTEMPTS = 3
MAX_SEGMENTS = 12  # billed runs of one workflow
MAX_ACTIVE_PER_ORG = 3  # workflows running at the same time
MAX_GOAL_CHARS = 4000
MAX_ANSWER_CHARS = 2000

LEASE_SECONDS = 90
HEARTBEAT_SECONDS = 2.0
APPROVAL_TTL_SECONDS = int(_number("DYNAMIC_AGENTS_APPROVAL_TTL_HOURS", 72, 1, 24 * 14) * 3600)
# An approval that wasn't acted on in this time is asked for again.
APPROVED_ACTION_TTL_SECONDS = 3600
# A repeat of the same write within this window needs a second, explicit yes.
DUPLICATE_WINDOW_SECONDS = int(_number("DYNAMIC_AGENTS_DUPLICATE_WINDOW_HOURS", 24, 1, 24 * 30) * 3600)

DEFAULT_RETENTION_DAYS = 90
MIN_RETENTION_DAYS, MAX_RETENTION_DAYS = 7, 365
# Fewer observations than this say nothing about a specialist.
MIN_HISTORY_SAMPLES = 5


class Preferences(NamedTuple):
    actions_enabled: bool = False
    history_learning: bool = True
    require_plan_review: bool = True
    retention_days: int = DEFAULT_RETENTION_DAYS
    max_parallel_steps: int = 3
    preferred_specialists: tuple[str, ...] = ()
    # None: only the platform limit.
    max_cost_usd: float | None = None


def preferences(organization_id: str | None) -> Preferences:
    saved = _saved_preferences(organization_id)
    if governance_config.ENABLED:
        from app.agent.governance import gate

        # Autonomy "supervised": every plan waits for its owner.
        if gate.plan_review_forced(organization_id):
            return saved._replace(require_plan_review=True)
    return saved


def _saved_preferences(organization_id: str | None) -> Preferences:
    raw = org_limits.settings_for(organization_id).get("workflow")
    if not isinstance(raw, dict):
        return Preferences()

    def whole(key: str, default: int, low: int, high: int) -> int:
        value = raw.get(key)
        return min(max(value, low), high) if type(value) is int else default

    cost = raw.get("maxCostUsd")
    preferred = raw.get("preferredSpecialists")
    return Preferences(
        actions_enabled=raw.get("actionsEnabled") is True,
        history_learning=raw.get("historyLearning") is not False,
        require_plan_review=raw.get("requirePlanReview") is not False,
        retention_days=whole("retentionDays", DEFAULT_RETENTION_DAYS, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS),
        max_parallel_steps=whole("maxParallelSteps", 3, 1, 4),
        preferred_specialists=tuple(p for p in preferred if isinstance(p, str))[:20]
        if isinstance(preferred, list) else (),
        max_cost_usd=float(cost)
        if isinstance(cost, (int, float)) and not isinstance(cost, bool) and cost >= 0.01 else None,
    )


def platform_enabled() -> bool:
    return runner.ENABLED and runner.SPECIALISTS_ENABLED and AUTONOMY_ENABLED


def enabled_for(organization_id: str | None) -> bool:
    if not (platform_enabled() and bool(organization_id) and org_limits.is_org_enabled(organization_id)):
        return False
    if governance_config.ENABLED:
        from app.agent.governance import gate

        # Autonomy "disabled" or "assist" in the organization policy: no workflows.
        return gate.workflows_allowed(organization_id)
    return True


def workflow_cost_limit(resolved, prefs: Preferences) -> float:
    """The most all of one workflow's runs may cost together, in provider USD.
    One run stays within the request limit (`resolved.max_cost_usd`)."""
    ceiling = _number("DYNAMIC_AGENTS_WORKFLOW_MAX_COST_USD", resolved.max_cost_usd, 0.0, 100.0)
    return ceiling if prefs.max_cost_usd is None else min(ceiling, prefs.max_cost_usd)
