"""Puts a failure into one category and makes its message safe to store."""

from app.agent.governance import redaction as audit_redaction
from app.observability import redaction

LLM_PROVIDER = "llm_provider"
MODEL_TIMEOUT = "model_timeout"
RATE_LIMIT = "rate_limit"
TOOL = "tool"
INTEGRATION = "integration"
PERMISSION_DENIED = "permission_denied"
APPROVAL = "approval"
BUDGET = "budget_exhausted"
DELEGATION = "delegation"
SPECIALIST = "specialist"
WORKFLOW = "workflow"
PLANNING = "planning"
REPLANNING = "replanning"
VERIFICATION = "verification"
DATABASE = "database"
REDIS = "redis"
STREAMING = "streaming"
CANCELLATION = "cancellation"
BACKGROUND = "background_task"
SCHEDULED = "scheduled_task"
INTERNAL = "internal"

CATEGORIES = (
    LLM_PROVIDER, MODEL_TIMEOUT, RATE_LIMIT, TOOL, INTEGRATION, PERMISSION_DENIED, APPROVAL, BUDGET,
    DELEGATION, SPECIALIST, WORKFLOW, PLANNING, REPLANNING, VERIFICATION, DATABASE, REDIS, STREAMING,
    CANCELLATION, BACKGROUND, SCHEDULED, INTERNAL,
)

MAX_MESSAGE = 300

def safe_message(text: object, limit: int = MAX_MESSAGE) -> str:
    """Credentials, card numbers, email addresses and phone numbers removed,
    one line, cut. The audit trail's rules run as well, so nothing they remove
    can get through here."""
    value = redaction.scrub(text)
    return audit_redaction.for_log(" ".join(value.split()), limit)


def _from_status(status: int | None) -> str | None:
    if status == 429:
        return RATE_LIMIT
    if status in (408, 504):
        return MODEL_TIMEOUT
    return None


def classify(exc: BaseException, default: str = INTERNAL) -> dict:
    """{category, errorType, errorCode, statusCode}. Judged by class names and
    status codes, so a provider added later is classified the same way."""
    name = type(exc).__name__
    module = type(exc).__module__ or ""
    status = getattr(exc, "status_code", None)
    status = status if isinstance(status, int) else None
    category, code = default, name

    if name == "BudgetExhaustedError" or name == "InsufficientCreditsError":
        category, code = BUDGET, "budget_exhausted"
    elif name == "DeadlineExceededError":
        category, code = MODEL_TIMEOUT, "deadline_exceeded"
    elif module.startswith("pymongo") or module.startswith("bson"):
        category = DATABASE
    elif module.startswith("redis"):
        category = REDIS
    elif name in ("WorkflowNotPermitted", "PermissionError"):
        category, code = PERMISSION_DENIED, "not_permitted"
    elif "RateLimit" in name:
        category, code = RATE_LIMIT, "rate_limit"
    elif "Timeout" in name:
        category, code = MODEL_TIMEOUT, "timeout"
    elif _from_status(status):
        category = _from_status(status)
        code = f"http_{status}"
    elif status is not None:
        code = f"http_{status}"
        if default == INTERNAL and module.split(".")[0] in ("anthropic", "groq", "openai"):
            category = LLM_PROVIDER
    elif module.split(".")[0] in ("anthropic", "groq", "openai"):
        category = LLM_PROVIDER

    return {"category": category, "errorType": name[:80], "errorCode": code[:80], "statusCode": status}


# app.agent.dynamic.retry_policy's categories, and the other reasons a
# delegated task or workflow step can carry.
_TASK_REASONS = {
    "budget_exhausted": BUDGET,
    "timed_out": MODEL_TIMEOUT,
    "timeout": MODEL_TIMEOUT,
    "cancelled": CANCELLATION,
    "dependency_failed": DELEGATION,
    "rate_limit": RATE_LIMIT,
    "provider_5xx": LLM_PROVIDER,
    "provider_error": LLM_PROVIDER,
    "network": LLM_PROVIDER,
    "authentication": PERMISSION_DENIED,
    "permission_denied": PERMISSION_DENIED,
    "invalid_structured_output": VERIFICATION,
    "infrastructure": DATABASE,
}


def for_task_reason(reason: str | None, default: str) -> str:
    text = str(reason or "")
    if text in _TASK_REASONS:
        return _TASK_REASONS[text]
    if "approval" in text:
        return APPROVAL
    if "verif" in text:
        return VERIFICATION
    if "permission" in text or "not_permitted" in text:
        return PERMISSION_DENIED
    return default
