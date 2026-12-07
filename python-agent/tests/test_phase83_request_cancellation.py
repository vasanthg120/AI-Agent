"""Phase 8.3: request-specific Stop.

A turn is registered for cancellation under its server-generated request id
before /chat/stream sends anything, and that id is the stream's first frame.
A cancel naming the id stops that turn and its child agents only; other turns
in the same conversation keep running. A cancel without an id keeps the
original behaviour (every turn of the caller's in the conversation).

The real registry, routes, orchestrator entry and master agent. Billing,
monitoring, governance, memory, the planner and the model are faked. No
database, no network, no model calls."""

import asyncio
import contextlib
import json
import threading
import time
import unittest
from unittest.mock import patch

from pydantic import ValidationError

from app.agent import cancellation
from app.agent.personas import Persona
from app.models.schemas import ChatRequest
from app.routes import chat

USER = "c" * 24
OTHER_USER = "d" * 24
ORG = "a" * 24
OTHER_ORG = "b" * 24
CONV = "e" * 24
REQ_A = "11111111-1111-4111-8111-111111111111"
REQ_B = "22222222-2222-4222-8222-222222222222"


def _clear_registry():
    with cancellation._lock:
        cancellation._events.clear()


class RegistryTests(unittest.TestCase):
    def setUp(self):
        _clear_registry()
        self.addCleanup(_clear_registry)
        self.a = cancellation.start(CONV, USER, ORG, REQ_A)
        self.b = cancellation.start(CONV, USER, ORG, REQ_B)

    def test_cancelling_request_a_leaves_request_b_running(self):
        self.assertTrue(cancellation.request_cancel(CONV, USER, ORG, request_id=REQ_A))
        self.assertTrue(self.a.is_set())
        self.assertFalse(self.b.is_set())

    def test_another_user_cannot_cancel_by_request_id(self):
        self.assertFalse(cancellation.request_cancel(CONV, OTHER_USER, ORG, request_id=REQ_A))
        self.assertFalse(self.a.is_set())

    def test_another_organization_cannot_cancel_by_request_id(self):
        self.assertFalse(cancellation.request_cancel(CONV, USER, OTHER_ORG, request_id=REQ_A))
        self.assertFalse(cancellation.request_cancel(CONV, USER, None, request_id=REQ_A))
        self.assertFalse(self.a.is_set())

    def test_the_request_must_belong_to_the_named_conversation(self):
        self.assertFalse(cancellation.request_cancel("f" * 24, USER, ORG, request_id=REQ_A))
        self.assertFalse(self.a.is_set())

    def test_an_unknown_request_id_cancels_nothing(self):
        self.assertFalse(cancellation.request_cancel(CONV, USER, ORG, request_id="33333333-3333-4333-8333-333333333333"))
        self.assertFalse(self.a.is_set() or self.b.is_set())

    def test_repeated_stop_is_harmless(self):
        for _ in range(3):
            self.assertTrue(cancellation.request_cancel(CONV, USER, ORG, request_id=REQ_A))
        self.assertFalse(self.b.is_set())

    def test_an_already_completed_request_cannot_be_cancelled(self):
        cancellation.finish(CONV, self.a)
        self.assertFalse(cancellation.request_cancel(CONV, USER, ORG, request_id=REQ_A))
        self.assertFalse(self.b.is_set())

    def test_legacy_cancel_without_id_still_stops_every_turn_of_the_caller(self):
        other = cancellation.start(CONV, OTHER_USER, ORG, "44444444-4444-4444-8444-444444444444")
        self.assertTrue(cancellation.request_cancel(CONV, USER, ORG))
        self.assertTrue(self.a.is_set() and self.b.is_set())
        self.assertFalse(other.is_set())

    def test_a_turn_registered_without_id_never_matches_a_request_specific_cancel(self):
        legacy = cancellation.start(CONV, USER, ORG)
        self.assertTrue(cancellation.request_cancel(CONV, USER, ORG, request_id=REQ_A))
        self.assertFalse(legacy.is_set())
        self.assertTrue(cancellation.request_cancel(CONV, USER, ORG))
        self.assertTrue(legacy.is_set())


class CancelRequestValidationTests(unittest.TestCase):
    def test_request_id_is_optional(self):
        self.assertIsNone(chat.CancelRequest(conversation_id=CONV).request_id)

    def test_malformed_request_ids_are_refused(self):
        for bad in ['{"$ne": null}', "short", "x" * 65, "has space-1234", "../../etc"]:
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                chat.CancelRequest(conversation_id=CONV, request_id=bad)

    def test_an_object_is_refused(self):
        with self.assertRaises(ValidationError):
            chat.CancelRequest.model_validate({"conversation_id": CONV, "request_id": {"$ne": None}})


class StreamRouteTests(unittest.TestCase):
    """The real /chat/stream and /chat/stream/cancel route functions."""

    def setUp(self):
        _clear_registry()
        self.addCleanup(_clear_registry)
        self.behaviour = lambda state: {"messages": [], "tools_used": [], "suggestions": []}
        patches = [
            patch("app.routes.chat._agent_refusal", return_value=None),
            patch("app.routes.chat._budget_context", return_value={}),
            patch("app.routes.chat._governed_turn", side_effect=lambda *a, **kw: contextlib.nullcontext()),
            patch("app.routes.chat._delegation_state", return_value={}),
            patch("app.routes.chat._close_failed_turn"),
            patch("app.routes.chat.billing_client.reserve"),
            patch("app.routes.chat.billing_client.settle"),
            patch("app.routes.chat.billing_client.release"),
            patch("app.routes.chat.monitoring"),
            patch("app.routes.chat.run_agent", side_effect=lambda state: self.behaviour(state)),
            patch("app.routes.chat.resolve_persona", return_value=Persona(None, None, None)),
            patch("app.routes.chat._build_messages", return_value=[]),
            patch("app.routes.chat._system_prompt_with_memory", return_value=None),
            patch("app.routes.chat._with_attachments", return_value=None),
            patch("app.routes.chat._extract_memory_in_background"),
            patch("app.routes.chat.final_text", return_value="partial reply"),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    @staticmethod
    def user(sub=USER, org=ORG):
        return {"sub": sub, "organizationId": org}

    @staticmethod
    def frames(response) -> list[dict]:
        async def read():
            return "".join([part async for part in response.body_iterator])

        text = asyncio.run(read())
        return [json.loads(f[len("data: "):]) for f in text.split("\n\n") if f.startswith("data: ")]

    def stream(self, sub=USER, org=ORG):
        payload = ChatRequest(user_id=sub, conversation_id=CONV, message="hello")
        return self.frames(chat.chat_stream(payload, self.user(sub, org)))

    def cancel(self, request_id=None, sub=USER, org=ORG, conversation_id=CONV):
        return chat.cancel_stream(chat.CancelRequest(conversation_id=conversation_id, request_id=request_id), self.user(sub, org))

    def test_the_first_frame_names_the_request_before_anything_else(self):
        frames = self.stream()
        self.assertEqual(frames[0]["type"], "request_started")
        self.assertEqual(frames[0]["request_id"], frames[-1]["request_id"])
        self.assertEqual(frames[-1]["type"], "done")
        self.assertNotIn("cancelled", frames[-1])  # unchanged for a turn nobody stopped

    def test_the_turn_is_registered_under_its_id_while_it_runs_and_removed_after(self):
        seen = {}

        def behaviour(state):
            seen["event"] = state["cancel_event"]
            seen["registered"] = cancellation._events[CONV][state["cancel_event"]]
            return {"messages": [], "tools_used": []}

        self.behaviour = behaviour
        frames = self.stream()
        self.assertEqual(seen["registered"], (USER, ORG, frames[0]["request_id"]))
        self.assertNotIn(CONV, cancellation._events)  # finished: nothing left behind
        self.assertEqual(self.cancel(frames[0]["request_id"]), {"cancelled": False})  # already completed

    def test_stopping_a_turn_by_id_is_reported_and_marked_on_its_done_frame(self):
        def behaviour(state):
            self.assertEqual(self.cancel(state["request_id"]), {"cancelled": True})
            self.assertEqual(self.cancel(state["request_id"]), {"cancelled": True})  # repeated Stop
            self.assertTrue(state["cancel_event"].is_set())
            return {"messages": [], "tools_used": []}

        self.behaviour = behaviour
        done = self.stream()[-1]
        self.assertEqual(done["type"], "done")
        self.assertIs(done["cancelled"], True)
        self.assertEqual(done["reply"], "partial reply")  # the partial answer is kept

    def test_cancelling_request_a_while_request_b_continues(self):
        """Two overlapping turns in one conversation: B starts while A runs and
        stops A by its id; B is untouched and finishes normally."""
        results: dict[str, dict] = {}

        def behaviour(state):
            if "a" not in results:
                results["a"] = {"id": state["request_id"], "event": state["cancel_event"]}
                # While A is running, B starts in the same conversation.
                results["b_frames"] = self.stream()
                self.assertTrue(state["cancel_event"].is_set())
                return {"messages": [], "tools_used": []}
            results["b"] = {"id": state["request_id"], "event": state["cancel_event"]}
            self.assertEqual(self.cancel(results["a"]["id"]), {"cancelled": True})
            self.assertFalse(state["cancel_event"].is_set())
            return {"messages": [], "tools_used": []}

        self.behaviour = behaviour
        a_frames = self.stream()
        b_frames = results["b_frames"]
        self.assertNotEqual(results["a"]["id"], results["b"]["id"])
        self.assertIs(a_frames[-1].get("cancelled"), True)
        self.assertNotIn("cancelled", b_frames[-1])
        self.assertFalse(results["b"]["event"].is_set())

    def test_another_user_or_organization_cannot_stop_the_turn(self):
        def behaviour(state):
            rid = state["request_id"]
            self.assertEqual(self.cancel(rid, sub=OTHER_USER), {"cancelled": False})
            self.assertEqual(self.cancel(rid, org=OTHER_ORG), {"cancelled": False})
            self.assertEqual(self.cancel(rid, conversation_id="f" * 24), {"cancelled": False})
            self.assertFalse(state["cancel_event"].is_set())
            return {"messages": [], "tools_used": []}

        self.behaviour = behaviour
        self.assertNotIn("cancelled", self.stream()[-1])

    def test_a_failed_turn_still_names_its_request_and_cleans_up(self):
        def behaviour(state):
            raise RuntimeError("boom")

        self.behaviour = behaviour
        frames = self.stream()
        self.assertEqual(frames[0]["type"], "request_started")
        self.assertEqual(frames[-1]["type"], "error")
        self.assertEqual(frames[-1]["request_id"], frames[0]["request_id"])
        self.assertNotIn(CONV, cancellation._events)

    def test_legacy_conversation_wide_cancel_still_works(self):
        def behaviour(state):
            self.assertEqual(self.cancel(), {"cancelled": True})
            return {"messages": [], "tools_used": []}

        self.behaviour = behaviour
        self.assertIs(self.stream()[-1]["cancelled"], True)


class OrchestratorRegistrationTests(unittest.TestCase):
    """orchestrator.run uses the route's event when given one, and otherwise
    registers its own (now under the request id) exactly as before."""

    def setUp(self):
        _clear_registry()
        self.addCleanup(_clear_registry)

    def run_orchestrator(self, state, invoke):
        from app.agent import orchestrator

        with patch.object(orchestrator.trivial_router, "trivial_plan", return_value={"mode": "simple", "assignments": []}), patch.object(
            orchestrator, "get_graph"
        ) as graph, patch.object(orchestrator, "_reflect", side_effect=lambda s, m, t: {"messages": m, "tools_used": t}), patch.object(
            orchestrator, "_attach_suggestions", side_effect=lambda s, r: {**r, "suggestions": []}
        ), patch.object(orchestrator, "monitoring"):
            graph.return_value.invoke.side_effect = invoke
            return orchestrator.run(state)

    @staticmethod
    def state(**extra):
        return {
            "messages": [{"role": "user", "content": "hi"}], "pending_calls": [], "tools_used": [], "rounds": 0,
            "provider": "", "user_id": USER, "organization_id": ORG, "conversation_id": CONV, "request_id": REQ_A,
            **extra,
        }

    def test_a_provided_event_is_used_and_left_for_its_owner_to_remove(self):
        event = cancellation.start(CONV, USER, ORG, REQ_A)
        seen = {}

        def invoke(inner):
            seen["event"] = inner.get("cancel_event")
            return {"messages": [], "tools_used": []}

        self.run_orchestrator(self.state(cancel_event=event), invoke)
        self.assertIs(seen["event"], event)
        self.assertEqual(len(cancellation._events[CONV]), 1)  # not removed by the orchestrator
        cancellation.finish(CONV, event)

    def test_without_one_it_registers_under_the_request_id_and_cleans_up(self):
        seen = {}

        def invoke(inner):
            seen["cancelled_b"] = cancellation.request_cancel(CONV, USER, ORG, request_id=REQ_B)
            seen["cancelled_a"] = cancellation.request_cancel(CONV, USER, ORG, request_id=REQ_A)
            return {"messages": [], "tools_used": []}

        self.run_orchestrator(self.state(), invoke)
        self.assertFalse(seen["cancelled_b"])
        self.assertTrue(seen["cancelled_a"])
        self.assertNotIn(CONV, cancellation._events)


_usage_patch = patch("app.agent.dynamic.master_agent.usage_tracker.current_usage", return_value=(0, 0.0))


class ParentAndChildCancellationTests(unittest.TestCase):
    """Stopping a request stops its parent agent and every child agent, because
    they all share the request's one event. Another request's tree keeps going."""

    def setUp(self):
        _clear_registry()
        self.addCleanup(_clear_registry)
        _usage_patch.start()
        self.addCleanup(_usage_patch.stop)

    def run_tree(self, request_id, cancel_event, on_planned=None):
        from app.agent.dynamic import master_agent

        top = {
            "decompose": True, "direct_tools": [],
            "sub_agents": [
                {"name": "crm-lookup", "task_description": "find the deal", "tools": []},
                {"name": "mail-lookup", "task_description": "find the email", "tools": []},
            ],
        }
        leaf = {"decompose": False, "direct_tools": [], "sub_agents": []}
        invoked: list[str] = []

        def plan(task_description, **kwargs):
            if task_description == "complex task":
                if on_planned:
                    on_planned()
                return top
            return leaf

        def invoke(state):
            invoked.append(state["messages"][-1]["content"][0]["text"])
            return {"messages": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]}]}

        with patch("app.agent.dynamic.master_agent.anthropic_client.plan_dynamic_delegation", side_effect=plan), patch(
            "app.agent.dynamic.master_agent.get_graph"
        ) as graph:
            graph.return_value.invoke.side_effect = invoke
            result = master_agent.run_task(
                "complex task", organization_id=ORG, user_id=USER, conversation_id=CONV, request_id=request_id,
                cancel_event=cancel_event,
            )
        return result, invoked

    def test_cancelling_the_parent_stops_its_children_and_not_the_other_request(self):
        event_a = cancellation.start(CONV, USER, ORG, REQ_A)
        event_b = cancellation.start(CONV, USER, ORG, REQ_B)

        # Stop arrives for A after its parent has planned, before any child ran.
        result_a, invoked_a = self.run_tree(
            REQ_A, event_a, on_planned=lambda: cancellation.request_cancel(CONV, USER, ORG, request_id=REQ_A)
        )
        result_b, invoked_b = self.run_tree(REQ_B, event_b)

        self.assertEqual(invoked_a, [])  # no child of A did any model/tool work
        self.assertTrue(result_a["agents"])
        self.assertTrue(all(a.status == "failed" and "cancelled" in (a.error or "") for a in result_a["agents"]))
        self.assertFalse(event_b.is_set())
        self.assertEqual(len(invoked_b), 2)
        self.assertTrue(all(a.status == "done" for a in result_b["agents"]))


if __name__ == "__main__":
    unittest.main()
