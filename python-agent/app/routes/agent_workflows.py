"""HTTP surface of Phase 5 workflows. Called by the NestJS backend
(backend/src/agent-workflows) with the signed-in user's own token. Who the
caller is and what they own are decided in app.agent.autonomy.service."""

import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.agent.autonomy import config, service, views
from app.security import get_current_user

router = APIRouter(prefix="/agent-workflows")
logger = logging.getLogger(__name__)


def _fail(exc: service.ServiceError) -> HTTPException:
    return HTTPException(exc.status, detail={"code": exc.code, "message": exc.message})


def _actor(user: dict = Depends(get_current_user)) -> service.Actor:
    try:
        return service.actor_from(user)
    except service.ServiceError as exc:
        raise _fail(exc) from exc


def _call(operation):
    try:
        return operation()
    except service.ServiceError as exc:
        raise _fail(exc) from exc
    except Exception as exc:
        # The type only. Nothing internal is sent to the caller.
        logger.exception("Workflow request failed: %s", type(exc).__name__)
        raise HTTPException(500, detail={"code": "internal_error", "message": "Something went wrong."}) from exc


def _view(operation) -> dict:
    return views.public(_call(operation))


class CreateRequest(BaseModel):
    goal: str = Field(min_length=1, max_length=config.MAX_GOAL_CHARS)
    conversation_id: str = Field(default="", max_length=100)
    agent_id: str | None = Field(default=None, max_length=100)


class Answer(BaseModel):
    index: int = Field(ge=0, le=200)
    answer: str = Field(min_length=1, max_length=config.MAX_ANSWER_CHARS)


class AnswersRequest(BaseModel):
    answers: list[Answer] = Field(min_length=1, max_length=20)


class DecisionRequest(BaseModel):
    decision: str = Field(pattern="^(approve|reject)$")
    payload_hash: str = Field(pattern="^[0-9a-f]{64}$")
    allow_repeat: bool = False


class RetryRequest(BaseModel):
    step_id: str | None = Field(default=None, pattern="^s[0-9]{1,3}$")
    confirm_not_performed: bool = False


class FeedbackRequest(BaseModel):
    accepted: bool


@router.get("/status")
def status(user: dict = Depends(get_current_user)):
    """Whether to offer workflows at all. Never an error when they're off."""
    return {"enabled": bool(user.get("jti")) and config.enabled_for(user.get("organizationId"))}


@router.get("")
def list_workflows(actor: service.Actor = Depends(_actor)):
    return {"workflows": [views.summary(w) for w in _call(lambda: service.list_workflows(actor))]}


# Before "/{workflow_id}", which would otherwise read "metrics" as an id.
@router.get("/metrics")
def metrics(actor: service.Actor = Depends(_actor)):
    return _call(lambda: service.metrics(actor))


@router.post("", status_code=201)
def create(payload: CreateRequest, actor: service.Actor = Depends(_actor)):
    return _view(lambda: service.create(actor, payload.goal, payload.conversation_id, payload.agent_id))


@router.get("/{workflow_id}")
def get(workflow_id: str, actor: service.Actor = Depends(_actor)):
    return _view(lambda: service.load(actor, workflow_id))


@router.get("/{workflow_id}/diagnostics")
def diagnostics(workflow_id: str, actor: service.Actor = Depends(_actor)):
    return views.diagnostics(_call(lambda: service.diagnostics(actor, workflow_id)))


@router.post("/{workflow_id}/start")
def start(workflow_id: str, actor: service.Actor = Depends(_actor)):
    return _view(lambda: service.start(actor, workflow_id))


@router.post("/{workflow_id}/answers")
def answer(workflow_id: str, payload: AnswersRequest, actor: service.Actor = Depends(_actor)):
    answers = {a.index: a.answer for a in payload.answers}
    return _view(lambda: service.answer(actor, workflow_id, answers))


@router.post("/{workflow_id}/steps/{step_id}/decision")
def decide(workflow_id: str, step_id: str, payload: DecisionRequest, actor: service.Actor = Depends(_actor)):
    return _view(lambda: service.decide(
        actor, workflow_id, step_id, payload.decision, payload.payload_hash, payload.allow_repeat
    ))


@router.post("/{workflow_id}/cancel")
def cancel(workflow_id: str, actor: service.Actor = Depends(_actor)):
    return _view(lambda: service.cancel(actor, workflow_id))


@router.post("/{workflow_id}/retry")
def retry(workflow_id: str, payload: RetryRequest, actor: service.Actor = Depends(_actor)):
    return _view(lambda: service.retry(actor, workflow_id, payload.step_id, payload.confirm_not_performed))


@router.post("/{workflow_id}/feedback")
def feedback(workflow_id: str, payload: FeedbackRequest, actor: service.Actor = Depends(_actor)):
    return _view(lambda: service.feedback(actor, workflow_id, payload.accepted))
