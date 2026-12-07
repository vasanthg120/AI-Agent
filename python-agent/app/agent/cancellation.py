"""In-memory per-conversation cancellation registry for streaming chat turns
(see app.routes.chat's /chat/stream and the new /chat/stream/cancel).
Deliberately in-process, like app.events.bus — a threading.Event set by a
cancel request, checked inside the streaming loop
(app.agent.anthropic_client.call) and between planner rounds
(app.agent.graph.should_continue). Cancelling stops further generation but
keeps whatever text was produced so far — a user who clicks "stop" wants
the partial answer kept, not thrown away.

Each running turn is registered with its owner, and only that user, in that
organization, can cancel it: a conversation id alone proves nothing. One
conversation can have several turns running, so each is tracked separately.

Phase 8.3: a turn is also registered under its server-generated request id.
A cancel that names a request id stops that turn only (and, through the one
event they all share, its child agents); the other turns of the conversation
keep running. A cancel without one keeps the original behaviour: every turn
of the caller's in that conversation.
"""

import threading

# conversation id -> {event: (user id, organization id, request id or None)}
_events: dict[str, dict[threading.Event, tuple[str, str | None, str | None]]] = {}
_lock = threading.Lock()


def start(
    conversation_id: str, user_id: str, organization_id: str | None, request_id: str | None = None
) -> threading.Event:
    event = threading.Event()
    with _lock:
        _events.setdefault(conversation_id, {})[event] = (user_id, organization_id, request_id or None)
    return event


def request_cancel(
    conversation_id: str, user_id: str, organization_id: str | None, request_id: str | None = None
) -> bool:
    """False both when nothing is running and when the caller owns none of it,
    so the answer doesn't reveal other users' activity.

    With request_id, only the turn registered under that id, in this
    conversation, for this owner, is cancelled. A turn registered without an
    id never matches a request-specific cancel."""
    with _lock:
        owned = [
            event
            for event, (owner_user, owner_org, owner_request) in _events.get(conversation_id, {}).items()
            if owner_user == user_id
            and owner_org == organization_id
            and (request_id is None or owner_request == request_id)
        ]
    for event in owned:
        event.set()
    return bool(owned)


def finish(conversation_id: str, event: threading.Event) -> None:
    """Removes this turn only, never another one running on the conversation."""
    with _lock:
        turns = _events.get(conversation_id)
        if turns is None:
            return
        turns.pop(event, None)
        if not turns:
            del _events[conversation_id]
