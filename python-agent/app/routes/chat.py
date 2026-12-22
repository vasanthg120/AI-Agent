import json
import logging
import queue
import threading
import time
import uuid
from contextlib import contextmanager

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.agent import cancellation, org_context
from app.agent.governance import config as governance_config
from app.agent.governance import context as governance_context
from app.agent.graph import final_text
from app.agent.llm_client import SYSTEM_PROMPT
from app.agent.orchestrator import run as run_agent
from app.agent.personas import Persona, resolve_persona
from app.billing import client as billing_client
from app.billing.client import InsufficientCreditsError
from app.memory import chat_attachment_store, mem0_client
from app.memory.conversation_store import get_recent_messages
from app.models.schemas import ChatRequest, ChatResponse
from app.observability import monitoring
from app.observability.guardrails import redact_secrets
from app.observability.redaction import for_client
from app.security import assert_user_id_matches, get_current_user

router = APIRouter()
logger = logging.getLogger(__name__)


def _perf(request_id: str, stage: str, started_at: float) -> None:
    # Timing-only instrumentation — never logs prompt content, tokens, or
    # credentials, only a stage name and a duration, so this is safe to leave
    # on in any environment.
    logger.info("[PERF] request_id=%s stage=%s ms=%d", request_id, stage, round((time.monotonic() - started_at) * 1000))


def _agent_refusal(organization_id: str | None, user_id: str, agent_id: str | None) -> str | None:
    """Why the organization's policy doesn't let this user run this agent, else
    None: an agent its administrators turned off (AI configuration), then
    governance's own rules (none with governance off)."""
    disabled = org_context.agent_refusal(organization_id, agent_id)
    if disabled is not None:
        return disabled
    if not governance_config.ENABLED:
        return None
    from app.agent.governance import gate

    reason = gate.check_agent(organization_id, user_id, agent_id)
    return None if reason is None else f"You can't use this AI agent right now: {reason}."


def _budget_context(agent_id: str | None, organization_id: str | None) -> dict:
    if not governance_config.ENABLED:
        return {}
    from app.agent.governance import gate

    return gate.billing_context(agent_id, organization_id=organization_id)


@contextmanager
def _governed_turn(organization_id: str | None, user_id: str, request_id: str, agent_id: str | None):
    """Tells governance which agent this request runs as, and records the
    execution's start and outcome. Inert with governance off."""
    if not governance_config.ENABLED:
        yield
        return
    from app.agent.governance import gate

    governance_context.bind(request_id, agent_id, organization_id)
    fields = {
        "actorUserId": user_id, "correlationId": request_id, "executionId": request_id,
        "agentId": governance_context.agent_key(agent_id, organization_id),
    }
    gate.record(organization_id, "agent_execution_started", outcome="started", **fields)
    try:
        yield
    except BaseException as exc:
        # The type only: an error message can quote content.
        gate.record(
            organization_id, "agent_execution_finished", outcome="failed", reason=type(exc).__name__, **fields
        )
        raise
    else:
        gate.record(organization_id, "agent_execution_finished", outcome="completed", **fields)
    finally:
        governance_context.unbind(request_id)


def _build_messages(payload: ChatRequest, organization_id: str | None) -> list[dict]:
    history = get_recent_messages(payload.conversation_id, payload.user_id, organization_id)
    messages = [{"role": m["role"], "content": m["content"]} for m in history]
    messages.append({"role": "user", "content": payload.message})
    return messages


def _system_prompt_with_memory(persona: Persona, message: str, user_id: str) -> str | None:
    """Automatic retrieval — folds any relevant Mem0 memories for this user
    straight into the system prompt, so the model has them without ever
    having to think to call search_business_context itself (see the Mem0
    integration this replaces the old fully-explicit-only retrieval with).
    Falls back to persona.system_prompt unchanged on any Mem0 failure —
    memory is an enhancement, never a hard dependency for a turn to proceed."""
    base_prompt = persona.system_prompt or SYSTEM_PROMPT
    memories = mem0_client.search(message, user_id, limit=5)
    if not memories:
        return persona.system_prompt
    memory_block = "\n".join(f"- {m}" for m in memories)
    return f"{base_prompt}\n\nRelevant memories about this user:\n{memory_block}"


def _with_attachments(system_prompt: str | None, payload: ChatRequest, organization_id: str | None) -> str | None:
    """Adds the documents attached in this conversation (if any) to the system
    prompt — on every turn, so follow-up questions still see them."""
    block = chat_attachment_store.context_block(
        payload.conversation_id, payload.user_id, organization_id, payload.message, payload.attachment_ids
    )
    if not block:
        return system_prompt
    return f"{system_prompt or SYSTEM_PROMPT}\n\n{block}"


def _context_parts(persona: Persona, with_memory: str | None, system_prompt: str | None) -> dict:
    """The finished system prompt split back into instructions, memories and
    attached documents, so a dynamic sub-agent can be given only what its task
    needs (see app.agent.dynamic.agent_context). Both helpers above only ever
    append, so each part is exactly what its step added. Read by the dynamic
    engine alone: the prompt every other path uses is unchanged."""
    instructions = persona.system_prompt or SYSTEM_PROMPT
    with_memory = with_memory or instructions
    return {
        "instructions": instructions,
        "memories": with_memory[len(instructions):],
        "documents": (system_prompt or with_memory)[len(with_memory):],
    }


def _delegation_state(organization_id: str | None, user_id: str, request_id: str, info: dict) -> dict:
    """What lets a delegated run (app.agent.orchestrator) enlarge this turn's
    reservation and report whether it made model calls."""
    return {
        "spend_authorizer": lambda max_cost_usd: billing_client.reserve_execution_budget(
            organization_id, user_id, request_id, max_cost_usd
        ),
        "delegation_info": info,
    }


def _close_failed_turn(organization_id: str | None, user_id: str, request_id: str, delegation: dict) -> None:
    """Billing for a turn that raised before it could be settled. As before, the
    hold is released and nothing is charged. The exception is a delegated run
    that had already made model calls: those are settled at what they used, so a
    late failure doesn't erase a whole tree's spend. Exactly one of the two."""
    if delegation.get("metered_calls"):
        billing_client.settle(organization_id, user_id, request_id)
    else:
        billing_client.release(organization_id, user_id, request_id)


def _with_page_context(system_prompt: str | None, payload: ChatRequest) -> str | None:
    """What the person has open right now (a call, a finding, a deal), so a question
    about "this call" or "the customer" is understood without them explaining it."""
    if not payload.page_context or not payload.page_context.strip():
        return system_prompt
    return (
        f"{system_prompt or SYSTEM_PROMPT}\n\n"
        "WHAT THE PERSON HAS OPEN IN HAIVE RIGHT NOW (use it to understand 'this', 'this call', 'the customer', 'it'; "
        "if their question is clearly about something else, ignore it):\n"
        f"{payload.page_context.strip()}"
    )


VOICE_STYLE_PROMPT = """

THIS REPLY WILL BE SPOKEN ALOUD by a voice, not read. Answer the way a person talks on the phone:
- Plain sentences only. No markdown: no headings, bullet points, numbered lists, tables, bold, \
code, links or emoji.
- Short: two to five sentences. Lead with the answer, then the one or two details that matter most.
- Never read out a list of records. Summarize instead: how many there are, the total, the biggest \
or most urgent one or two, and what stands out. Offer to go through the rest if they want.
- Round money and numbers the way people say them ("about 8 lakh", "just over 2 crore") rather \
than exact digits, unless the exact figure is what they asked for.
- Answer in the language they spoke."""


def _with_voice_style(system_prompt: str | None, payload: ChatRequest) -> str | None:
    """A turn from voice chat is heard, not read: markdown, tables and long lists
    don't survive being spoken, so it is answered the way a person would say it."""
    if not payload.voice:
        return system_prompt
    return f"{system_prompt or SYSTEM_PROMPT}{VOICE_STYLE_PROMPT}"


def _extract_memory_in_background(user_id: str, message: str, reply: str) -> None:
    # Fire-and-forget on a daemon thread — Mem0's own extraction call is
    # LLM-backed, and must never add latency to the user-visible reply,
    # which is already fully computed by the time this is called.
    threading.Thread(
        target=mem0_client.add_from_turn, args=(user_id, message, reply), daemon=True
    ).start()


@router.post("/chat", response_model=ChatResponse)
def chat(payload: ChatRequest, user: dict = Depends(get_current_user)):
    assert_user_id_matches(payload.user_id, user)
    organization_id = user.get("organizationId")
    request_id = str(uuid.uuid4())
    turn_started_at = time.monotonic()
    refusal = _agent_refusal(organization_id, payload.user_id, payload.agent_id)
    if refusal is not None:
        monitoring.refused(
            request_id, organization_id, user_id=payload.user_id, agent_id=payload.agent_id, message=refusal
        )
        raise HTTPException(403, detail={"code": "AGENT_NOT_PERMITTED", "message": refusal})

    # Hard stop — reserved BEFORE run_agent() is ever invoked, a structural
    # early return rather than a downstream check. Raises InsufficientCreditsError
    # (-> HTTP 402) on insufficient balance with AutoPay off/failed; see
    # app.billing.client.reserve.
    stage_started_at = time.monotonic()
    try:
        billing_client.reserve(
            organization_id, payload.user_id, request_id, payload.conversation_id,
            **_budget_context(payload.agent_id, organization_id),
        )
    except InsufficientCreditsError as exc:
        raise billing_client.to_http_exception(exc) from exc
    _perf(request_id, "reserve", stage_started_at)
    monitoring.start(
        request_id, organization_id, user_id=payload.user_id, conversation_id=payload.conversation_id,
        agent_id=payload.agent_id,
    )

    delegation: dict = {}
    try:
        persona = org_context.apply(resolve_persona(payload.agent_id, organization_id), organization_id)
        stage_started_at = time.monotonic()
        with_memory = _system_prompt_with_memory(persona, payload.message, payload.user_id)
        system_prompt = _with_attachments(with_memory, payload, organization_id)
        system_prompt = _with_page_context(system_prompt, payload)
        system_prompt = _with_voice_style(system_prompt, payload)
        _perf(request_id, "memory", stage_started_at)

        stage_started_at = time.monotonic()
        with _governed_turn(organization_id, payload.user_id, request_id, payload.agent_id):
            result = run_agent(
                {
                    "messages": _build_messages(payload, organization_id),
                    "pending_calls": [],
                    "tools_used": [],
                    "rounds": 0,
                    "provider": "",
                    "user_id": payload.user_id,
                    "organization_id": organization_id,
                    "conversation_id": payload.conversation_id,
                    "system_prompt": system_prompt,
                    "context_parts": _context_parts(persona, with_memory, system_prompt),
                    "has_attachments": system_prompt is not None and "<document name=" in system_prompt,
                    "allowed_tools": persona.allowed_tools,
                    "model_tier": persona.model_tier,
                    "request_id": request_id,
                    **_delegation_state(organization_id, payload.user_id, request_id, delegation),
                }
            )
    except Exception as exc:
        monitoring.finish(request_id, organization_id, error=exc, source="chat")
        _close_failed_turn(organization_id, payload.user_id, request_id, delegation)
        raise
    _perf(request_id, "run_agent", stage_started_at)

    # Fire-and-forget — settle() already fails soft (see billing/client.py),
    # so this can never affect the reply; it only removes its own network+DB
    # round-trip from the time the user waits. The existing
    # sweepExpiredReservations cron on the NestJS side already covers a
    # process crash in the small window before this thread completes.
    threading.Thread(
        target=billing_client.settle, args=(organization_id, payload.user_id, request_id), daemon=True
    ).start()
    try:
        reply = redact_secrets(final_text(result))
    except Exception as exc:
        monitoring.finish(request_id, organization_id, error=exc, source="chat")
        raise
    monitoring.finish(request_id, organization_id)
    _extract_memory_in_background(payload.user_id, payload.message, reply)
    _perf(request_id, "total", turn_started_at)
    return ChatResponse(
        reply=reply, tools_used=result["tools_used"], suggestions=result.get("suggestions", []), request_id=request_id
    )


@router.post("/chat/stream")
def chat_stream(payload: ChatRequest, user: dict = Depends(get_current_user)):
    assert_user_id_matches(payload.user_id, user)
    organization_id = user.get("organizationId")
    request_id = str(uuid.uuid4())
    turn_started_at = time.monotonic()
    refusal = _agent_refusal(organization_id, payload.user_id, payload.agent_id)
    if refusal is not None:
        monitoring.refused(
            request_id, organization_id, user_id=payload.user_id, agent_id=payload.agent_id, message=refusal
        )

        def refused_only():
            yield f"data: {json.dumps({'type': 'error', 'message': refusal})}\n\n"

        return StreamingResponse(refused_only(), media_type="text/event-stream")

    reserve_started_at = time.monotonic()
    try:
        billing_client.reserve(
            organization_id, payload.user_id, request_id, payload.conversation_id,
            **_budget_context(payload.agent_id, organization_id),
        )
    except InsufficientCreditsError as exc:
        # Values pulled out into plain locals before the except block ends —
        # Python implicitly `del`s the `as exc` binding on exit, but the
        # generator below only actually runs later (when Starlette iterates
        # it to send the response, well after this except block has
        # exited), so a closure over `exc` itself would raise
        # UnboundLocalError at send time instead of returning the error
        # frame (caught live: curl saw a broken/empty response, exit 18).
        error_message = exc.message
        available_credits = exc.available_credits
        required_credits = exc.required_credits

        # Same hard stop as the non-streaming route, in SSE shape — no
        # worker thread is started, so run_agent() (and therefore any LLM
        # call) never happens for this request.
        def error_only():
            yield f"data: {json.dumps({'type': 'billing_error', 'code': 'INSUFFICIENT_BALANCE', 'message': error_message, 'availableCredits': available_credits, 'requiredCredits': required_credits})}\n\n"

        return StreamingResponse(error_only(), media_type="text/event-stream")
    _perf(request_id, "reserve", reserve_started_at)
    monitoring.start(
        request_id, organization_id, user_id=payload.user_id, conversation_id=payload.conversation_id,
        agent_id=payload.agent_id,
    )

    try:
        messages = _build_messages(payload, organization_id)
        persona = org_context.apply(resolve_persona(payload.agent_id, organization_id), organization_id)
    except Exception as exc:
        monitoring.finish(request_id, organization_id, error=exc, source="chat_stream")
        billing_client.release(organization_id, payload.user_id, request_id)  # no model call was made
        raise

    def event_source():
        q: "queue.Queue[dict | None]" = queue.Queue()
        # Phase 8.3: the turn is registered for cancellation under its own
        # request id before anything is sent, and the id is the first frame,
        # so the browser can stop this turn (and its child agents) alone while
        # other turns in the conversation keep running. Removed in run()'s
        # finally. The id is server-generated; the caller never chooses it.
        cancel_event = (
            cancellation.start(payload.conversation_id, payload.user_id, organization_id, request_id)
            if payload.conversation_id
            else None
        )
        q.put({"type": "request_started", "request_id": request_id})

        def run():
            delegation: dict = {}
            settlement_started = False
            try:
                memory_started_at = time.monotonic()
                with_memory = _system_prompt_with_memory(persona, payload.message, payload.user_id)
                system_prompt = _with_attachments(with_memory, payload, organization_id)
                system_prompt = _with_page_context(system_prompt, payload)
                system_prompt = _with_voice_style(system_prompt, payload)
                _perf(request_id, "memory", memory_started_at)

                run_agent_started_at = time.monotonic()
                with _governed_turn(organization_id, payload.user_id, request_id, payload.agent_id):
                    result = run_agent(
                        {
                            "messages": messages,
                            "pending_calls": [],
                            "tools_used": [],
                            "rounds": 0,
                            "provider": "",
                            "user_id": payload.user_id,
                            "organization_id": organization_id,
                            "conversation_id": payload.conversation_id,
                            "on_event": q.put,
                            "system_prompt": system_prompt,
                            "context_parts": _context_parts(persona, with_memory, system_prompt),
                            "has_attachments": system_prompt is not None and "<document name=" in system_prompt,
                            "allowed_tools": persona.allowed_tools,
                            "model_tier": persona.model_tier,
                            "request_id": request_id,
                            "cancel_event": cancel_event,
                            **_delegation_state(organization_id, payload.user_id, request_id, delegation),
                        }
                    )
                _perf(request_id, "run_agent", run_agent_started_at)
                # Fire-and-forget — see chat()'s identical comment above.
                threading.Thread(
                    target=billing_client.settle, args=(organization_id, payload.user_id, request_id), daemon=True
                ).start()
                settlement_started = True
                reply = redact_secrets(final_text(result))
                monitoring.finish(request_id, organization_id)
                _extract_memory_in_background(payload.user_id, payload.message, reply)
                _perf(request_id, "total", turn_started_at)
                # request_id: generated above, never taken from the caller; it
                # names this turn's delegated execution record, so the saved
                # reply can be linked to it (Phase 8.2).
                q.put({
                    "type": "done", "reply": reply, "tools_used": result["tools_used"],
                    "suggestions": result.get("suggestions", []), "request_id": request_id,
                    # Phase 8.3: only present when this turn was stopped, so the
                    # saved reply can say so after a reload.
                    **({"cancelled": True} if cancel_event is not None and cancel_event.is_set() else {}),
                })
            except Exception as exc:
                # No effect when the execution already finished above.
                monitoring.finish(request_id, organization_id, error=exc, source="chat_stream")
                if not settlement_started:  # never release what is being settled
                    _close_failed_turn(organization_id, payload.user_id, request_id, delegation)
                # A failed delegated run is still recorded, so its reply is linked too.
                q.put({"type": "error", "message": for_client(exc), "request_id": request_id})
            finally:
                if cancel_event is not None:
                    cancellation.finish(payload.conversation_id, cancel_event)
                q.put(None)

        threading.Thread(target=run, daemon=True).start()
        while (item := q.get()) is not None:
            yield f"data: {json.dumps(item)}\n\n"

    return StreamingResponse(event_source(), media_type="text/event-stream")


class CancelRequest(BaseModel):
    conversation_id: str
    # Phase 8.3, optional: the server-generated id from the turn's
    # request_started frame. Only the shape is checked here; whether it names
    # a running turn of this caller, in this organization and conversation, is
    # decided by the registry, which never trusts the value beyond a lookup.
    request_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9-]{8,64}$")


@router.post("/chat/stream/cancel")
def cancel_stream(payload: CancelRequest, user: dict = Depends(get_current_user)):
    """Signals app.agent.cancellation for an in-flight /chat/stream request on
    this conversation — a no-op (cancelled: false) if nothing is running for
    it, e.g. it already finished before this arrived. Only the caller's own
    turns, in their own organization, are cancelled. With request_id, only that
    turn (and its child agents) is cancelled; without it, every one of the
    caller's turns in the conversation, as before."""
    return {
        "cancelled": cancellation.request_cancel(
            payload.conversation_id, user["sub"], user.get("organizationId"), request_id=payload.request_id
        )
    }
