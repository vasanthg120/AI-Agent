"""The operations on a workflow, and the billed run each of them may start.

Every run (planning, or executing a segment) is billed exactly like a chat turn
that delegates, through the existing routes: reserve, then
reserve-execution (which fails closed), a spend ledger capped at what the hold
covers, then settle if a model was called and release if not. It also stays
inside the workflow's own total budget.
"""

import logging
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass

from bson import ObjectId

from app.agent import org_context, personas
from app.agent.autonomy import (
    action_catalog, adaptation, config, executor, history, planner, recovery, store,
)
from app.agent.dynamic import (
    availability, execution_report, org_limits, specialist_profiles, spend_ledger, tool_policy,
)
from app.agent.governance import config as governance_config
from app.agent.governance import context as governance_context
from app.billing import client as billing_client
from app.billing.client import InsufficientCreditsError
from app.memory import rate_limiter
from app.observability import monitoring
from app.memory.mongo_client import get_db
from app.observability.guardrails import redact_secrets

logger = logging.getLogger(__name__)

_CREATES_PER_HOUR = 20
_events: dict[str, threading.Event] = {}
_events_lock = threading.Lock()


class ServiceError(Exception):
    """`message` is written for the user."""

    def __init__(self, status: int, message: str, code: str = ""):
        super().__init__(message)
        self.status, self.message, self.code = status, message, code


@dataclass(frozen=True)
class Actor:
    organization_id: str
    user_id: str
    roles: tuple[str, ...] = ()
    assigned_agent_id: str | None = None

    @property
    def is_admin(self) -> bool:
        return "owner" in self.roles or "admin" in self.roles


def load_user(user_id: str) -> dict | None:
    if not ObjectId.is_valid(user_id or ""):
        return None
    return get_db().users.find_one(
        {"_id": ObjectId(user_id)},
        {"roles": 1, "organizationId": 1, "assignedAgentId": 1, "active": 1, "aiAccessEnabled": 1},
    )


def actor_from(claims: dict) -> Actor:
    """The person behind a request. The account is read now, not taken from the
    token. A service token (no `jti`) is never a person, so it can't create,
    approve or run anything."""
    # `purpose` marks a half-finished sign-in or an OAuth state token.
    if not claims.get("jti") or claims.get("purpose"):
        raise ServiceError(403, "This needs your own signed-in session.")
    organization_id = claims.get("organizationId")
    if not config.enabled_for(organization_id):
        raise ServiceError(404, "Autonomous workflows aren't enabled.", "disabled")
    user = load_user(claims.get("sub", ""))
    if not user or str(user.get("organizationId") or "") != organization_id or user.get("active") is False:
        raise ServiceError(403, "Your account can't use this.")
    if user.get("aiAccessEnabled") is False:
        raise ServiceError(403, "AI access has been disabled for your account by an administrator.")
    return Actor(
        organization_id, claims["sub"], tuple(user.get("roles") or ()), user.get("assignedAgentId"),
    )


# ---- organization governance ---------------------------------------------------------
# Each is inert with governance off.


def _require_agent(organization_id: str, user_id: str, agent_id: str | None) -> None:
    """The policy's say on this user running this agent, as it is now."""
    if not governance_config.ENABLED:
        return
    from app.agent.governance import gate

    reason = gate.check_agent(organization_id, user_id, agent_id)
    if reason is not None:
        raise ServiceError(403, f"You can't use this AI agent right now: {reason}.", "agent_not_permitted")


def _audit(workflow: dict, event_type: str, **fields) -> None:
    if not governance_config.ENABLED:
        return
    from app.agent.governance import gate

    gate.record(
        workflow["organizationId"], event_type, actorUserId=workflow["userId"], correlationId=workflow["_id"],
        parentExecutionId=workflow["_id"], agentId=governance_context.agent_key(workflow.get("agentId"), workflow["organizationId"]), **fields,
    )


def _close_approvals(organization_id: str, workflow_id: str, step_id: str | None = None) -> None:
    if governance_config.ENABLED:
        from app.agent.governance import workflow_hooks

        workflow_hooks.close_requests(organization_id, workflow_id, step_id)


# ---- what a run may use ------------------------------------------------------------


def _persona(workflow: dict):
    """The workflow's agent with its organization's AI configuration applied.
    An agent the organization has turned off doesn't run."""
    refusal = org_context.agent_refusal(workflow["organizationId"], workflow["agentId"])
    if refusal is not None:
        raise ServiceError(403, refusal, "agent_disabled")
    return org_context.apply(personas.resolve_persona(workflow["agentId"], workflow["organizationId"]), workflow["organizationId"])


def _catalog(workflow: dict, persona) -> "availability.Catalog":
    """What this user and organization can use NOW. Connections, permissions and
    settings may have changed since the plan was made."""
    overrides = org_limits.settings_for(workflow["organizationId"])
    if governance_config.ENABLED:
        from app.agent.governance import gate

        overrides = gate.restrict_overrides(
            overrides, workflow["organizationId"], workflow["userId"], workflow.get("agentId")
        )
    catalog = availability.discover(
        workflow["organizationId"], workflow["userId"], tool_policy.permitted_tools(persona.allowed_tools),
        settings_overrides=overrides,
    )
    specialist_profiles.discover(catalog, settings_overrides=overrides)
    return catalog


def _action_check(workflow: dict, persona):
    def check(tool: str):
        # Read each time: a permission or setting can be withdrawn mid-run.
        if governance_config.ENABLED:
            from app.agent.governance import workflow_hooks

            refused = workflow_hooks.access_refusal(
                workflow["organizationId"], workflow["userId"], workflow.get("agentId"), tool
            )
            if refused is not None:
                return refused
        return action_catalog.blocked_reason(
            tool,
            organization_id=workflow["organizationId"],
            user_id=workflow["userId"],
            access=availability.load_user_access(workflow["userId"], workflow["organizationId"]),
            role_tools=persona.allowed_tools,
            actions_enabled=config.preferences(workflow["organizationId"]).actions_enabled,
        )

    return check


# ---- billed runs -------------------------------------------------------------------


@dataclass
class Segment:
    request_id: str
    resolved: "org_limits.OrgDynamicAgentLimits"
    cost_limit_usd: float
    record: dict


def _remaining_budget(workflow: dict, resolved) -> float:
    limit = config.workflow_cost_limit(resolved, config.preferences(workflow["organizationId"]))
    # A limit tightened since the workflow was made applies; a raised one doesn't.
    stored = workflow["budget"]["limitUsd"]
    return min(stored or limit, limit) - workflow["budget"]["spentUsd"]


def _open_segment(workflow: dict, kind: str) -> Segment:
    """Holds credits before anything runs. Raises, having run and held nothing."""
    if len(workflow["segments"]) >= config.MAX_SEGMENTS:
        raise ServiceError(409, "This workflow has reached its limit of runs.", "workflow_budget_exhausted")
    organization_id, user_id = workflow["organizationId"], workflow["userId"]
    resolved = org_limits.resolve(organization_id)
    remaining = _remaining_budget(workflow, resolved)
    if remaining <= 0.0001:
        raise ServiceError(409, "This workflow has used its whole budget.", "workflow_budget_exhausted")
    request_id = str(uuid.uuid4())
    budget_context = {}
    if governance_config.ENABLED:
        from app.agent.governance import gate

        budget_context = gate.billing_context(
            workflow.get("agentId"), workflow["_id"], workflow["organizationId"]
        )
    try:
        billing_client.reserve(
            organization_id, user_id, request_id, workflow["conversationId"] or workflow["_id"], **budget_context
        )
    except InsufficientCreditsError as exc:
        raise ServiceError(402, exc.message, "insufficient_credits") from exc
    except Exception as exc:
        logger.error("Workflow billing reserve failed: %s", type(exc).__name__)
        raise ServiceError(503, "Billing couldn't be confirmed, so nothing was run.", "billing_unavailable") from exc
    try:
        affordable = billing_client.reserve_execution_budget(
            organization_id, user_id, request_id, min(resolved.max_cost_usd, remaining)
        )
        if affordable is None:
            raise ValueError("no budget was confirmed")
    except Exception as exc:
        billing_client.release(organization_id, user_id, request_id)
        logger.error("Workflow budget authorisation failed: %s", type(exc).__name__)
        raise ServiceError(503, "Billing couldn't be confirmed, so nothing was run.", "billing_unavailable") from exc
    if affordable <= 0:
        billing_client.release(organization_id, user_id, request_id)
        raise ServiceError(402, "There aren't enough Haive Credits to run this.", "insufficient_credits")
    record = {
        "requestId": request_id, "kind": kind, "startedAt": time.time(), "endedAt": None, "status": "running",
        "costUsd": 0.0, "tokens": 0,
    }
    workflow["segments"].append(record)
    return Segment(request_id, resolved, min(affordable, remaining), record)


def _watch(workflow: dict, run_id: str, cancel_event, stop: threading.Event, lost: threading.Event) -> None:
    """Renews the lease and carries a cancel request into the run, including one
    made through another process."""
    ids = workflow["organizationId"], workflow["userId"], workflow["_id"]
    while not stop.wait(config.HEARTBEAT_SECONDS):
        try:
            current = store.heartbeat(*ids, run_id)
        except Exception as exc:
            logger.warning("Workflow heartbeat failed: %s", type(exc).__name__)
            continue
        if current is None:
            lost.set()
            cancel_event.set()
            return
        if current.get("cancelRequested"):
            cancel_event.set()


@contextmanager
def _billed_run(workflow: dict, segment: Segment, run_id: str):
    """The ledger, cancel event and deadline of one run. On leaving, what it
    spent is added to the workflow (not yet saved) and the hold is closed,
    whatever happened inside."""
    cancel_event, stop, lost = threading.Event(), threading.Event(), threading.Event()
    deadline = time.monotonic() + segment.resolved.max_execution_seconds
    agents: list = []
    with _events_lock:
        _events[workflow["_id"]] = cancel_event
    watcher = threading.Thread(target=_watch, args=(workflow, run_id, cancel_event, stop, lost), daemon=True)
    watcher.start()
    ledger = None
    governance_context.bind(segment.request_id, workflow.get("agentId"), workflow["organizationId"])
    _audit(workflow, "workflow_run_started", executionId=segment.request_id, outcome="started")
    monitoring.start(
        segment.request_id, workflow["organizationId"], user_id=workflow["userId"],
        execution_type="planner" if segment.record["kind"] == "planning" else "workflow_run",
        parent_id=workflow["_id"], workflow_id=workflow["_id"], conversation_id=workflow["conversationId"],
        agent_id=workflow.get("agentId"),
    )
    try:
        with spend_ledger.execution(
            segment.request_id,
            lambda: spend_ledger.for_limits(
                segment.request_id, segment.resolved, deadline=deadline, cancel_event=cancel_event,
                max_cost_usd=segment.cost_limit_usd,
            ),
        ) as ledger:
            yield ledger, cancel_event, deadline, agents
    finally:
        stop.set()
        watcher.join(timeout=5)
        with _events_lock:
            _events.pop(workflow["_id"], None)
        _close_segment(workflow, segment, ledger, agents, cancel_event.is_set() and not lost.is_set())
        governance_context.unbind(segment.request_id)


def _close_segment(workflow: dict, segment: Segment, ledger, agents: list, cancelled: bool) -> None:
    organization_id, user_id = workflow["organizationId"], workflow["userId"]
    metered = []
    try:
        if ledger is not None:
            metered = ledger.delegated_records()
            snapshot = ledger.snapshot()
            budget = workflow["budget"]
            budget["spentUsd"] += snapshot["spentCostUsd"]
            budget["tokensUsed"] += snapshot["spentTokens"]
            budget["modelCalls"] += snapshot["modelCalls"]
            budget["activeSeconds"] += snapshot["durationMs"] / 1000
            segment.record.update(costUsd=snapshot["spentCostUsd"], tokens=snapshot["spentTokens"])
            if metered:
                result = {"plan": [a.task_record() for a in agents], "verification": None, "agents": agents}
                execution_report.save(execution_report.build(
                    request_id=segment.request_id, organization_id=organization_id, user_id=user_id,
                    conversation_id=workflow["conversationId"], ledger=ledger, result=result,
                    status=execution_report.overall_status(result, ledger, cancelled=cancelled),
                ))
    except Exception:
        logger.exception("Could not record a workflow run: request_id=%s", segment.request_id)
    finally:
        segment.record.update(endedAt=time.time(), status="cancelled" if cancelled else "finished")
        try:
            # Exactly one of the two, as for a chat turn.
            close = billing_client.settle if metered else billing_client.release
            close(organization_id, user_id, segment.request_id)
        except Exception:
            logger.exception("Could not close a workflow run's billing hold: %s", segment.request_id)


def _spawn(target) -> None:
    threading.Thread(target=target, daemon=True).start()


# ---- planning ------------------------------------------------------------------------


def _plan(workflow: dict, run_id: str, segment: Segment) -> None:
    """Fills in the plan. Ends with the workflow needs_input, planned or failed,
    saved, and the lease released."""
    status, reason = store.FAILED, "planning_failed"
    try:
        with _billed_run(workflow, segment, run_id) as (_, cancel_event, _, _):
            persona = _persona(workflow)
            catalog = _catalog(workflow, persona)
            check = _action_check(workflow, persona)
            refusals = {tool: check(tool) for tool in action_catalog.ACTIONS}
            raw = planner.propose(
                workflow["goal"],
                catalog=catalog,
                action_tools=[t for t, r in refusals.items() if r is None],
                blocked_actions={t: r[1] for t, r in refusals.items() if r is not None},
                clarifications=workflow["questions"],
                history_note=history.planning_note(workflow["organizationId"], catalog),
                organization_id=workflow["organizationId"],
                user_id=workflow["userId"],
                conversation_id=workflow["conversationId"],
                request_id=segment.request_id,
            )
            plan = planner.build_plan(raw, workflow["goal"], catalog=catalog, action_check=check)
            _adopt_plan(workflow, plan, segment.resolved)
            status, reason = (
                (store.NEEDS_INPUT, None) if executor.open_questions(workflow) else (store.PLANNED, None)
            )
            if cancel_event.is_set():
                status, reason = store.CANCELLED, "cancelled_by_user"
    except planner.PlanError as exc:
        reason = "invalid_plan"
        recovery.diagnose(workflow, None, "invalid_plan", exc)
    except Exception as exc:
        logger.error("Workflow planning failed: workflow_id=%s error=%s", workflow["_id"], type(exc).__name__)
        recovery.diagnose(workflow, None, "planning_failed", exc)
    workflow["status"], workflow["statusReason"], workflow["run"] = status, reason, None
    store.save_run(workflow, run_id)
    history.record(workflow)


def _adopt_plan(workflow: dict, plan: dict, resolved) -> None:
    """A fresh plan, replacing one on which nothing has run."""
    answered = [q for q in workflow["questions"] if q.get("answer")]
    asked = {q["question"] for q in answered}
    workflow["questions"] = answered + [q for q in plan["questions"] if q["question"] not in asked]
    workflow["understanding"] = plan["understanding"]
    workflow["requirements"] = plan["requirements"]
    workflow["steps"] = plan["steps"]
    workflow["originalActionTools"] = sorted({s["action"]["tool"] for s in plan["steps"] if s["action"]})
    if not workflow["budget"]["limitUsd"]:
        workflow["budget"]["limitUsd"] = config.workflow_cost_limit(
            resolved, config.preferences(workflow["organizationId"])
        )
    workflow["estimate"] = planner.estimate(
        plan["steps"], budget_limit_usd=_remaining_budget(workflow, resolved),
        per_step=history.typical_step(workflow["organizationId"]),
    )


# ---- operations ------------------------------------------------------------------------


def load(actor: Actor, workflow_id: str) -> dict:
    workflow = store.get(actor.organization_id, actor.user_id, workflow_id)
    if workflow is None:
        raise ServiceError(404, "Workflow not found.")
    return recovery.recover(workflow)


def list_workflows(actor: Actor) -> list[dict]:
    return store.list_for(actor.organization_id, actor.user_id)


def create(actor: Actor, goal: str, conversation_id: str = "", agent_id: str | None = None) -> dict:
    goal = (goal or "").strip()
    if not goal:
        raise ServiceError(400, "Describe what you want done.")
    if len(goal) > config.MAX_GOAL_CHARS:
        raise ServiceError(400, f"Keep the request under {config.MAX_GOAL_CHARS} characters.")
    # Someone locked to one AI role can't pick another with wider tools.
    if "agent_user" in actor.roles and not actor.is_admin:
        agent_id = actor.assigned_agent_id
    _require_agent(actor.organization_id, actor.user_id, agent_id)
    if not rate_limiter.allow(f"workflow_create:{actor.user_id}", _CREATES_PER_HOUR, 3600):
        raise ServiceError(429, "Too many workflows created recently. Try again later.")
    prefs = config.preferences(actor.organization_id)
    store.ensure_indexes()
    workflow = store.new_document(
        organization_id=actor.organization_id, user_id=actor.user_id, conversation_id=conversation_id or "",
        agent_id=agent_id, goal=goal, retention_days=prefs.retention_days,
    )
    segment = _open_segment(workflow, "planning")  # before anything is saved or spent
    run_id = uuid.uuid4().hex
    workflow["run"] = {"id": run_id, "leaseExpiresAt": time.time() + config.LEASE_SECONDS}
    try:
        store.insert(workflow)
    except Exception:
        billing_client.release(actor.organization_id, actor.user_id, segment.request_id)
        raise
    _plan(workflow, run_id, segment)
    if workflow["status"] == store.PLANNED and not prefs.require_plan_review:
        return _auto_start(actor, workflow)
    return load(actor, workflow["_id"])


def _auto_start(actor: Actor, workflow: dict) -> dict:
    """Continues after a decision. If it can't start (no credits, say), the
    decision stays saved and the workflow says why it waits."""
    try:
        return start(actor, workflow["_id"])
    except ServiceError as exc:
        current = load(actor, workflow["_id"])
        if current["status"] in (store.PLANNED, store.PAUSED):
            current["statusReason"] = exc.code or None
            store.save_change(current)
        return current


def start(actor: Actor, workflow_id: str) -> dict:
    """Starts or resumes. Returns at once; the run continues in the background."""
    workflow = load(actor, workflow_id)
    if workflow["status"] not in (store.PLANNED, store.PAUSED):
        raise ServiceError(409, "This workflow can't be started from its current state.")
    _require_agent(actor.organization_id, actor.user_id, workflow.get("agentId"))
    if store.running_count(actor.organization_id) >= config.MAX_ACTIVE_PER_ORG:
        raise ServiceError(429, "Your organization already has its limit of workflows running.")
    previous = workflow["status"], workflow["statusReason"]
    run_id = uuid.uuid4().hex
    # The lease first: two starts can't both pass this, so only one is billed.
    workflow = _claim(workflow, (store.PLANNED, store.PAUSED), run_id)
    try:
        segment = _open_segment(workflow, "execution")
    except ServiceError as exc:
        workflow["status"], workflow["statusReason"], workflow["run"] = previous[0], exc.code or previous[1], None
        store.save_run(workflow, run_id)
        raise
    store.save_run(workflow, run_id)
    _spawn(lambda: _execute(workflow, run_id, segment))
    return load(actor, workflow_id)


def _claim(workflow: dict, statuses: tuple[str, ...], run_id: str) -> dict:
    try:
        return store.claim(workflow, statuses, run_id)
    except store.Conflict as exc:
        raise ServiceError(409, str(exc)) from exc


def _execute(workflow: dict, run_id: str, segment: Segment) -> None:
    try:
        failure = None
        with _billed_run(workflow, segment, run_id) as (ledger, cancel_event, deadline, agents):
            try:
                persona = _persona(workflow)
                catalog = _catalog(workflow, persona)
                adaptation.note_changed_conditions(workflow, catalog)
                runtime = executor.Runtime(
                    workflow=workflow, run_id=run_id, request_id=segment.request_id,
                    catalog=catalog, resolved=segment.resolved, adapt=adaptation.adapt,
                    prefs=config.preferences(workflow["organizationId"]), ledger=ledger,
                    cancel_event=cancel_event, deadline=deadline,
                    action_check=_action_check(workflow, persona), role_tools=persona.allowed_tools,
                    system_prompt=persona.system_prompt, model_tier=persona.model_tier, agents=agents,
                    ranking=history.ranking(workflow["organizationId"]),
                )
                executor.run_segment(runtime)
            except store.LeaseLost:
                raise
            except Exception as exc:
                failure = exc
        if failure is not None:
            _after_crash(workflow, failure)
        workflow["run"] = None
        store.save_run(workflow, run_id)
        history.record(workflow)
        _audit(
            workflow, "workflow_run_finished", executionId=segment.request_id, outcome=workflow["status"],
            reason=workflow.get("statusReason") or "",
        )
    except store.LeaseLost:
        # Another process recovered it. Nothing more may be written here.
        logger.warning("Workflow run lost its lease: workflow_id=%s", workflow["_id"])
    except Exception:
        # The lease expires and the next read recovers from the last checkpoint.
        logger.exception("Workflow run could not be saved: workflow_id=%s", workflow["_id"])


def _after_crash(workflow: dict, exc: Exception) -> None:
    logger.error("Workflow run crashed: workflow_id=%s error=%s", workflow["_id"], type(exc).__name__)
    recovery.diagnose(workflow, None, "internal_error", exc)
    monitoring.failure(
        workflow["_id"], workflow["organizationId"], exc, source="workflow_crash", category="background_task"
    )
    for step in workflow["steps"]:
        if step["status"] != "running":
            continue
        if step["kind"] == "action":
            recovery._resolve_interrupted_action(workflow, step)
        else:
            step["status"] = "pending"
    workflow["status"], workflow["statusReason"] = store.PAUSED, "internal_error"


def answer(actor: Actor, workflow_id: str, answers: dict[int, str]) -> dict:
    workflow = load(actor, workflow_id)
    if workflow["status"] not in (store.NEEDS_INPUT, store.AWAITING_APPROVAL):
        raise ServiceError(409, "This workflow isn't waiting for an answer.")
    step_ids = set()
    plan_level = False
    changed = False
    for index, text in answers.items():
        if not 0 <= index < len(workflow["questions"]) or workflow["questions"][index].get("answer"):
            raise ServiceError(400, "That question doesn't exist or was already answered.")
        text = (text or "").strip()[: config.MAX_ANSWER_CHARS]
        if not text:
            raise ServiceError(400, "An answer can't be empty.")
        question = workflow["questions"][index]
        question["answer"] = text
        changed = True
        # The problem it was asked about may now be planned again.
        if question.get("signature") in workflow["problemSignatures"]:
            workflow["problemSignatures"].remove(question["signature"])
        if question.get("stepId"):
            step_ids.add(question["stepId"])
        else:
            plan_level = True
    if not changed:
        raise ServiceError(400, "No answer was given.")

    waiting = executor.open_questions(workflow)
    for step in workflow["steps"]:
        if step["status"] == "needs_input" and step["id"] in step_ids \
                and not any(q.get("stepId") == step["id"] for q in waiting):
            step["status"] = "pending"
    if waiting:
        _save(workflow)
        return load(actor, workflow_id)

    nothing_ran = not any(s["attempts"] for s in workflow["steps"])
    if plan_level and nothing_ran:
        return _replan_from_start(actor, workflow)
    if any(s["status"] == "awaiting_approval" for s in workflow["steps"]):
        workflow["status"], workflow["statusReason"] = store.AWAITING_APPROVAL, None
        _save(workflow)
        return load(actor, workflow_id)
    workflow["status"], workflow["statusReason"] = store.PAUSED, None
    _save(workflow)
    return _auto_start(actor, workflow)


def _replan_from_start(actor: Actor, workflow: dict) -> dict:
    """Plans again with the user's answers. Only while nothing has run."""
    if workflow["clarificationRounds"] >= config.MAX_CLARIFICATION_ROUNDS:
        workflow["status"], workflow["statusReason"] = store.FAILED, "clarification_limit"
        _save(workflow)
        history.record(workflow)
        return load(actor, workflow["_id"])
    workflow["clarificationRounds"] += 1
    segment = _open_segment(workflow, "planning")
    run_id = uuid.uuid4().hex
    try:
        claimed = _claim(workflow, (workflow["status"],), run_id)
    except ServiceError:
        billing_client.release(actor.organization_id, actor.user_id, segment.request_id)
        raise
    # The claim read the saved document: keep the answers just given and the segment.
    workflow.update(version=claimed["version"], run=claimed["run"], status=store.PLANNING, statusReason=None)
    store.save_run(workflow, run_id)
    _plan(workflow, run_id, segment)
    if workflow["status"] == store.PLANNED and not config.preferences(actor.organization_id).require_plan_review:
        return _auto_start(actor, workflow)
    return load(actor, workflow["_id"])


def _save(workflow: dict) -> None:
    try:
        store.save_change(workflow)
    except store.Conflict as exc:
        raise ServiceError(409, str(exc)) from exc


def decide(
    actor: Actor, workflow_id: str, step_id: str, decision: str, payload_hash: str, allow_repeat: bool = False,
) -> dict:
    """The owner approves or rejects one action. The approval is for exactly the
    input they were shown (`payload_hash`)."""
    if decision not in ("approve", "reject"):
        raise ServiceError(400, "Choose approve or reject.")
    workflow = load(actor, workflow_id)
    if workflow["status"] not in (store.AWAITING_APPROVAL, store.NEEDS_INPUT, store.PAUSED):
        raise ServiceError(409, "This workflow isn't waiting for an approval.")
    step = executor.by_id(workflow).get(step_id)
    if step is None or step["status"] != "awaiting_approval":
        raise ServiceError(409, "That action isn't waiting for approval.")
    if step["action"]["payloadHash"] != payload_hash:
        raise ServiceError(409, "The action changed since you saw it. Review it again.", "payload_changed")
    if time.time() > step["approval"]["expiresAt"]:
        executor.request_approval(
            workflow, step, step["action"]["input"], ["The earlier request expired. Check it again."]
        )
        _save(workflow)
        raise ServiceError(409, "That approval request expired. Review the action again.", "approval_expired")
    if decision == "approve":
        refused = _action_check(workflow, _persona(workflow))(step["action"]["tool"])
        if refused is not None:
            raise ServiceError(403, f"This action isn't possible: {refused[1]}", refused[0])
        if step["action"].get("repeatRequired") and not allow_repeat:
            raise ServiceError(409, "This may repeat an action already performed. Allow a repeat to approve it.",
                               "repeat_confirmation_required")
        if governance_config.ENABLED:
            from app.agent.governance import workflow_hooks

            # Where the organization also asks a manager or admin: not yet, or no.
            blocker = workflow_hooks.decision_blocker(workflow, step)
            if blocker is not None:
                raise ServiceError(409, blocker[1], blocker[0])
        step["status"] = "approved"
    else:
        step["status"] = "rejected"
        step["failure"] = {"category": "rejected", "transient": False, "message": "You rejected this action."}
        step["action"]["state"] = "rejected"
    step["approval"].update(
        decision=decision, by=actor.user_id, at=time.time(), payloadHash=payload_hash,
        allowRepeat=bool(allow_repeat) and decision == "approve",
    )
    waiting = any(s["status"] == "awaiting_approval" for s in workflow["steps"])
    workflow["status"], workflow["statusReason"] = (store.AWAITING_APPROVAL if waiting else store.PAUSED), None
    _save(workflow)
    if decision == "reject":
        _close_approvals(actor.organization_id, workflow_id, step_id)
    _audit(
        workflow, "workflow_step_decision", executionId=step_id, tool=step["action"]["tool"], outcome=decision,
    )
    if waiting:
        return load(actor, workflow_id)
    return _continue(actor, workflow_id)


def _continue(actor: Actor, workflow_id: str) -> dict:
    """Resumes after a decision. With nothing left that could run (the last
    action was rejected, say), the workflow is closed without a billed run."""
    workflow = load(actor, workflow_id)
    executor._block_dead_ends(_BlockOnly(workflow))
    if any(s["status"] in ("pending", "approved") for s in workflow["steps"]) \
            or executor.open_questions(workflow):
        return _auto_start(actor, workflow)
    _close_without_run(workflow, cancelled=False)
    _save(workflow)
    history.record(workflow)
    return load(actor, workflow_id)


@dataclass
class _BlockOnly:
    workflow: dict


def _close_without_run(workflow: dict, *, cancelled: bool) -> None:
    status, reason = executor.next_status(workflow, None, cancelled)
    if status == store.CANCELLED:
        for step in workflow["steps"]:
            if step["status"] in ("pending", "approved", "awaiting_approval", "needs_input", "running"):
                step["status"], step["approval"] = "cancelled", None
    workflow["status"], workflow["statusReason"] = status, reason
    if status in store.TERMINAL:
        note = executor.disclosure(workflow)
        body = executor._plain_summary(workflow)
        workflow["finalResult"] = f"{body}\n\n{note}" if note else body


def cancel(actor: Actor, workflow_id: str) -> dict:
    workflow = load(actor, workflow_id)
    if workflow["status"] in store.TERMINAL:
        raise ServiceError(409, "This workflow has already ended.")
    if workflow["status"] in (store.RUNNING, store.PLANNING):
        if workflow["status"] == store.PLANNING:
            raise ServiceError(409, "It's still being planned. Try again in a moment.")
        # Saved first, so a run in another process sees it too.
        store.request_cancel(actor.organization_id, actor.user_id, workflow_id)
        _close_approvals(actor.organization_id, workflow_id)
        with _events_lock:
            event = _events.get(workflow_id)
        if event is not None:
            event.set()
        return load(actor, workflow_id)
    _close_without_run(workflow, cancelled=True)
    _save(workflow)
    history.record(workflow)
    _close_approvals(actor.organization_id, workflow_id)
    _audit(workflow, "workflow_cancelled", executionId=workflow_id, outcome="cancelled")
    return load(actor, workflow_id)


# Why a blocked step may be worth trying again once something has changed.
_UNBLOCKABLE = ("dependency_failed", "integration_unavailable", "specialist_unavailable", "disabled",
                "not_connected", "not_permitted", "tools_not_allowed")


def retry(actor: Actor, workflow_id: str, step_id: str | None = None, confirm_not_performed: bool = False) -> dict:
    """Resumes from the last checkpoint. Finished and rejected steps are never
    touched. A write whose outcome is unknown is only prepared again when named,
    with the owner's word that they checked it didn't happen; it still needs a
    new approval that allows a repeat."""
    workflow = load(actor, workflow_id)
    if workflow["status"] not in (store.PAUSED, store.PARTIALLY_COMPLETED, store.FAILED):
        raise ServiceError(409, "There is nothing to retry in this state.")
    if not workflow["steps"]:
        if step_id or workflow["statusReason"] == "clarification_limit":
            raise ServiceError(409, "There is nothing to retry. Start a new workflow.")
        return _replan_from_start(actor, workflow)

    chosen = executor.by_id(workflow)
    if step_id is not None and step_id not in chosen:
        raise ServiceError(404, "Step not found.")
    reset = 0
    for step in workflow["steps"]:
        named = step["id"] == step_id
        if step_id is not None and not named and (step["failure"] or {}).get("category") != "dependency_failed":
            continue
        if step["status"] == "unknown":
            if not (named and confirm_not_performed):
                continue
            recovery.note(workflow, step["id"], "owner_confirmed", "The owner confirmed it didn't happen.")
        elif step["status"] == "blocked":
            if (step["failure"] or {}).get("category") not in _UNBLOCKABLE:
                continue
        elif step["status"] != "failed":
            continue
        if step["attempts"] >= config.MAX_STEP_ATTEMPTS:
            continue
        step.update(status="pending", failure=None, approval=None, verified=False)
        if step["kind"] == "read":
            step["tools"] = list(step["requestedTools"])  # narrowed again when it runs
            step["missingTools"] = []
        else:
            step["action"].update(state="not_prepared", outcome=None, payloadHash=None, input=None)
        recovery.note(workflow, step["id"], "retry_requested", "Queued to run again.")
        reset += 1

    runnable = any(s["status"] in ("pending", "approved") for s in workflow["steps"])
    if not reset and not runnable:
        raise ServiceError(409, "No step can be retried. A step stops being retried after "
                                f"{config.MAX_STEP_ATTEMPTS} attempts.")
    workflow["status"], workflow["statusReason"], workflow["finalResult"] = store.PAUSED, None, ""
    workflow["feedback"] = None  # it was about the result being replaced
    _save(workflow)
    return start(actor, workflow_id)


def feedback(actor: Actor, workflow_id: str, accepted: bool) -> dict:
    """Whether the owner accepts the result. Rejected results don't count as
    verified successes in the history used for planning."""
    workflow = load(actor, workflow_id)
    if workflow["status"] not in store.TERMINAL:
        raise ServiceError(409, "The workflow hasn't finished.")
    if workflow["feedback"] is not None:
        raise ServiceError(409, "Feedback was already given.")
    workflow["feedback"] = {"accepted": bool(accepted), "at": time.time()}
    _save(workflow)
    history.record(workflow)
    return load(actor, workflow_id)


def metrics(actor: Actor) -> dict:
    """The organization's own history. Owners and admins only."""
    if not actor.is_admin:
        raise ServiceError(403, "Only an owner or admin can see workflow metrics.")
    return history.metrics(actor.organization_id)


def diagnostics(actor: Actor, workflow_id: str) -> dict:
    if not actor.is_admin:
        raise ServiceError(403, "Only an owner or admin can see diagnostics.")
    workflow = store.find_in_organization(actor.organization_id, workflow_id)
    if workflow is None:
        raise ServiceError(404, "Workflow not found.")
    return workflow


def public_error(exc: Exception) -> str:
    return redact_secrets(str(exc))[:300]
