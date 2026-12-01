"""Shared harness for the Phase 5 tests (not a test module).

Faked: every model call (planner, reviser, payload preparation, sub-agent,
final answer), tool backends, connection checks, the user's access,
organization settings and billing. The real planner validation, executor,
engine, spend ledger, tool policy, billing sequence and action rules run.

Storage is an in-memory collection by default. Set PHASE5_TEST_MONGO_URI to a
THROWAWAY MongoDB to run the same tests against a real server; the harness
only touches the database `haive_phase5_test` there, and drops it.
"""

import copy
import os
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.autonomy import service  # noqa: E402
from app.agent.dynamic import availability, org_limits, spend_ledger  # noqa: E402
from app.agent.personas import Persona  # noqa: E402
from tests.fake_mongo import FakeDatabase  # noqa: E402

ORG = "a" * 24
OTHER_ORG = "b" * 24
USER = "c" * 24
OTHER_USER = "d" * 24
BASE = org_limits.resolve(None)
FULL = availability.UserAccess("full")
USAGE = {"input_tokens": 1000, "output_tokens": 200}


def database():
    uri = os.environ.get("PHASE5_TEST_MONGO_URI")
    if not uri:
        return FakeDatabase()
    from pymongo import MongoClient

    db = MongoClient(uri, serverSelectionTimeoutMS=3000).get_database("haive_phase5_test")
    for name in db.list_collection_names():
        db.drop_collection(name)
    return db


def read_step(step_id, task=None, *, tools=("crm_deal",), depends_on=(), **extra):
    return {
        "id": step_id, "title": step_id, "task": task or f"task {step_id}", "kind": "read",
        "tools": list(tools), "depends_on": list(depends_on), **extra,
    }


def action_step(step_id, tool="send_email", payload=None, *, depends_on=(), task=None):
    return {
        "id": step_id, "title": step_id, "task": task or f"task {step_id}", "kind": "action",
        "action": {"tool": tool, "input": payload or {}}, "depends_on": list(depends_on),
    }


def raw_plan(*steps, missing=(), **extra):
    return {
        "objectives": ["objective"], "complexity": "complex", "missing_information": list(missing),
        "steps": list(steps), **extra,
    }


def message(text):
    return {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]}


def reply(text="ok", *, lookups=("[3 deals]",), tool="crm_deal"):
    """A finished sub-agent tool loop whose lookups returned `lookups`."""
    items = []
    for number, output in enumerate(lookups):
        items.append({"type": "function_call", "call_id": f"c{number}", "name": tool, "arguments": "{}"})
        items.append({"type": "function_call_output", "call_id": f"c{number}", "output": output})
    return {"messages": items + [message(text)], "tools_used": [tool] * len(lookups)}


def task_of(state):
    return state["messages"][-1]["content"][0]["text"]


def briefing_of(state):
    return "\n".join(c["text"] for c in state["messages"][-1]["content"][1:])


def spend(request_id, phase, usage=USAGE, agent_id=None):
    """A fake model call that goes through the real spend ledger."""
    with spend_ledger.metered(
        request_id, phase=phase, model="claude-sonnet-4-6", max_output_tokens=500, system="s", messages=[],
        agent_id=agent_id,
    ) as meter:
        meter.record(dict(usage))


class Phase5Test(unittest.TestCase):
    """`self.db` is the storage, `self.unavailable` the disconnected tools,
    `self.access` the user's access and `self.settings` the organization's
    dynamicAgentsSettings. Change them at any point in a test."""

    def setUp(self):
        self.db = database()
        self.unavailable: set[str] = set()
        self.access = FULL
        self.settings = {"enabled": True, "workflow": {"actionsEnabled": True}}
        self.limits = {}

        def probe_for(tool):
            def probe(organization_id, user_id):
                if tool in self.unavailable:
                    return availability.UNAVAILABLE, f"{tool} isn't connected"
                return availability.OK, ""

            return probe

        patches = [
            patch.dict(availability.PROBES, {tool: probe_for(tool) for tool in availability.PROBES}),
            patch("app.agent.dynamic.availability.load_user_access", side_effect=lambda u, o: self.access),
            patch("app.agent.dynamic.org_limits.settings_for", side_effect=lambda o: self.settings),
            patch(
                "app.agent.dynamic.org_limits.is_org_enabled",
                side_effect=lambda o: self.settings.get("enabled") is True,
            ),
            patch("app.agent.dynamic.org_limits.resolve", side_effect=lambda o: BASE._replace(**self.limits)),
            patch("app.agent.dynamic.usage_tracker.current_usage", return_value=(0, 0.0)),
            patch("app.config.settings.smtp_host", "smtp.test.invalid"),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    @staticmethod
    def step(workflow, title):
        return next(s for s in workflow["steps"] if s["title"] == title and s["status"] != "superseded")


class FakeBilling:
    def __init__(self):
        self.calls: list[tuple[str, str]] = []
        self.budget_contexts: list[dict] = []
        self.affordable = 100.0
        self.reserve_error = None
        self.authorize_error = None

    def reserve(self, organization_id, user_id, request_id, conversation_id, **budget_context):
        self.budget_contexts.append(budget_context)
        if self.reserve_error:
            raise self.reserve_error
        self.calls.append(("reserve", request_id))
        return {}

    def reserve_execution_budget(self, organization_id, user_id, request_id, max_cost_usd):
        if self.authorize_error:
            raise self.authorize_error
        self.calls.append(("authorize", request_id))
        return min(self.affordable, max_cost_usd)

    def settle(self, organization_id, user_id, request_id):
        self.calls.append(("settle", request_id))

    def release(self, organization_id, user_id, request_id):
        self.calls.append(("release", request_id))

    def of(self, kind):
        return [r for k, r in self.calls if k == kind]


class WorkflowTest(Phase5Test):
    """Drives app.agent.autonomy.service. Runs happen inline.

    Script the models with:
      self.plan      the raw plan, or a list used one per planning call
      self.prepare   (content) -> the prepare_action tool input
      self.revise    the raw revision, or a list used one per call
      self.leaf      (state) -> a tool-loop result, or raises
      self.tool      (name, input, context) -> the action tool's reply
    """

    def setUp(self):
        super().setUp()
        self.plan = raw_plan(read_step("a"))
        self.prepare = lambda content: {"input": {"to": "boss@example.com", "subject": "S", "body": "B"}}
        self.revise = {"steps": [], "questions": []}
        self.leaf = lambda state: reply(f"result of {task_of(state)}")
        self.tool = lambda name, payload, context: (
            f"Email sent to {payload['to']}." if name == "send_email" else 'Task created in Zoho (id 1): "x".'
        )
        self.synthesis = "combined answer"
        self.billing = FakeBilling()
        self.leaf_states: list[dict] = []
        self.model_requests: list[tuple[str, str]] = []  # (purpose, content)
        self.tool_calls: list[tuple[str, dict]] = []
        self.synthesis_requests: list = []
        self.lock = threading.Lock()
        self.user = {"roles": ["owner"], "organizationId": ORG, "active": True, "aiAccessEnabled": True}

        def forced(tool, system, content, *, purpose, request_id, **kwargs):
            with self.lock:
                self.model_requests.append((purpose, content))
            spend(request_id, spend_ledger.PLANNER)
            if purpose == "workflow_prepare_action":
                value = self.prepare(content)
            else:
                value = self.plan if purpose == "workflow_plan" else self.revise
                if isinstance(value, list):
                    value = value.pop(0)
            if isinstance(value, Exception):
                raise value
            return copy.deepcopy(value)

        def invoke(state):
            with self.lock:
                self.leaf_states.append(state)
            # The real graph is refused by the spend ledger before it calls.
            spend(state["request_id"], spend_ledger.AGENT, agent_id=state["agent_instance_id"])
            return self.leaf(state)

        def tool(name, payload, context, allowed_tools=None):
            assert allowed_tools == [name], allowed_tools
            with self.lock:
                self.tool_calls.append((name, dict(payload)))
            return self.tool(name, payload, context)

        def synthesis(items, **kwargs):
            self.synthesis_requests.append((items, kwargs))
            spend(kwargs["request_id"], spend_ledger.FINAL)
            if isinstance(self.synthesis, Exception):
                raise self.synthesis
            return [message(self.synthesis)]

        patches = [
            patch("app.agent.autonomy.store.get_db", return_value=self.db),
            patch("app.agent.autonomy.actions.get_db", return_value=self.db),
            patch("app.agent.autonomy.history.get_db", return_value=self.db),
            patch("app.agent.autonomy.service.get_db", return_value=self.db),
            patch("app.agent.dynamic.execution_report.get_db", return_value=self.db),
            patch("app.agent.dynamic.runner.ENABLED", True),
            patch("app.agent.dynamic.runner.SPECIALISTS_ENABLED", True),
            patch("app.agent.autonomy.config.AUTONOMY_ENABLED", True),
            patch("app.agent.autonomy.config.HEARTBEAT_SECONDS", 0.02),
            patch("app.agent.autonomy.service.load_user", side_effect=lambda user_id: dict(self.user)),
            patch("app.agent.autonomy.service._spawn", side_effect=lambda target: target()),
            patch("app.agent.autonomy.service.rate_limiter.allow", return_value=True),
            patch("app.agent.personas.resolve_persona", return_value=Persona(None, None, None)),
            patch("app.billing.client.reserve", side_effect=self.billing.reserve),
            patch("app.billing.client.reserve_execution_budget", side_effect=self.billing.reserve_execution_budget),
            patch("app.billing.client.settle", side_effect=self.billing.settle),
            patch("app.billing.client.release", side_effect=self.billing.release),
            patch("app.agent.autonomy.planner.forced_tool_call", side_effect=forced),
            patch("app.agent.dynamic.master_agent.get_graph", **{"return_value.invoke.side_effect": invoke}),
            patch("app.agent.anthropic_client.call", side_effect=synthesis),
            patch("app.agent.autonomy.actions.execute_tool", side_effect=tool),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    # --- helpers

    @property
    def actor(self):
        return service.Actor(ORG, USER, ("owner",))

    def create(self, goal="Do the work and email boss@example.com", **kwargs):
        return service.create(self.actor, goal, **kwargs)

    def run_workflow(self, plan=None, **kwargs):
        if plan is not None:
            self.plan = plan
        workflow = self.create(**kwargs)
        return service.start(self.actor, workflow["_id"]) if workflow["status"] == "planned" else workflow

    def reload(self, workflow):
        return service.load(self.actor, workflow["_id"])

    def approve(self, workflow, title, **kwargs):
        step = self.step(workflow, title)
        return service.decide(
            self.actor, workflow["_id"], step["id"], kwargs.pop("decision", "approve"),
            step["action"]["payloadHash"], **kwargs,
        )

    def leaf_tasks(self):
        return [task_of(s) for s in self.leaf_states]
