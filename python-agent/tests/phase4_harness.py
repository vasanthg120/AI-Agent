"""Shared harness for the Phase 4 engine tests (not a test module).

The real engine, factory, capability discovery and LangGraph loop run. Faked:
the planner, the reviewer, the sub-agent model call (or the whole leaf graph),
tool execution, connection checks, the user's access and organization
settings. No LLM, Mongo or network calls.
"""

import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.dynamic import availability, master_agent, tool_policy  # noqa: E402

M = "app.agent.dynamic.master_agent"
CLEAN = {"objective_met": True, "contradictions": [], "missing_evidence": [], "assumptions": [], "retry": []}
BASE = master_agent.org_limits.resolve(None)
ALL_TOOLS = tool_policy.permitted_tools(None)
FULL = availability.UserAccess("full")
ORG = "a" * 24


def message(text):
    return {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]}


def tool_call(number, name="crm_deal", arguments="{}"):
    return {"type": "function_call", "call_id": f"c{number}", "name": name, "arguments": arguments}


def reply(text="ok", tools=()):
    return {"messages": [message(text)], "tools_used": list(tools)}


def task_of(state):
    return state["messages"][-1]["content"][0]["text"]


def briefing_of(state):
    return "\n".join(c["text"] for c in state["messages"][-1]["content"][1:])


def entry(name, specialist=None, tools=("crm_deal",), **extra):
    out = {"id": name, "name": name, "task_description": name, "tools": list(tools), **extra}
    if specialist:
        out.setdefault("selection_confidence", 0.9)
        out["specialist"] = specialist
    return out


def plan(*entries, required=(), complexity="complex"):
    return {
        "decompose": True, "sub_agents": list(entries),
        "task_analysis": {"complexity": complexity, "required_capabilities": list(required)},
    }


def connections(unavailable=()):
    def probe_for(tool):
        if tool in unavailable:
            return lambda o, u: (availability.UNAVAILABLE, f"{tool} isn't connected")
        return lambda o, u: (availability.OK, "")

    return patch.dict(availability.PROBES, {tool: probe_for(tool) for tool in availability.PROBES})


class EngineTest(unittest.TestCase):
    def run_root(
        self, plans, invoke=None, *, llm=None, tool_result="[3 deals]", verdicts=None, limits=None,
        unavailable=(), access=FULL, org_settings=None, specialists=True, **kwargs,
    ):
        """`plans` maps a task to a plan dict (or a list of sub-agent entries).
        Returns (result, leaf states, planner calls by task)."""
        states, planned, lock = [], {}, threading.Lock()

        def planner(task, **call):
            with lock:
                planned[task] = call
            if task in plans:
                value = plans[task]
                return value if isinstance(value, dict) else {"decompose": True, "sub_agents": value}
            return {"decompose": False, "direct_tools": list(call["available_tools"])}

        def record(state):
            with lock:
                states.append(state)
            return (invoke or (lambda s: reply(f"result of {task_of(s)}")))(state)

        run_tool = tool_result if callable(tool_result) else (lambda *a, **k: tool_result)
        patches = [
            connections(unavailable),
            patch("app.agent.dynamic.availability.load_user_access", return_value=access),
            patch(f"{M}.org_limits.settings_for", return_value=org_settings or {}),
            patch(f"{M}.usage_tracker.current_usage", return_value=(0, 0.0)),
            patch(f"{M}.org_limits.resolve", return_value=BASE._replace(**(limits or {}))),
            patch(f"{M}.anthropic_client.plan_dynamic_delegation", side_effect=planner),
            patch(f"{M}.anthropic_client.verify_delegation_results", side_effect=verdicts),
            patch("app.agent.graph.cached_execute_tool", side_effect=run_tool),
            patch(f"{M}.time.sleep"),
        ]
        if llm is None:
            patches.append(patch(f"{M}.get_graph", **{"return_value.invoke.side_effect": record}))
        else:
            def fake_llm(messages, **call):
                return llm(messages, call), "anthropic"

            patches.append(patch("app.agent.graph.call_llm", side_effect=fake_llm))
        for item in patches:
            item.start()
        try:
            kwargs.setdefault("organization_id", ORG)
            kwargs.setdefault("parent_allowed_tools", None)
            result = master_agent.run_task(
                "root", user_id="u1", conversation_id="c1", request_id="r-phase4",
                specialists=specialists, **kwargs,
            )
        finally:
            for item in reversed(patches):
                item.stop()
        return result, states, planned

    @staticmethod
    def agent(result, name):
        return next(a for a in result["agents"] if a.name == name)

    @staticmethod
    def record(result, name):
        return next(r for r in result["plan"] if r["assigned_agent"] == name)

    @staticmethod
    def state_for(states, task):
        return next(s for s in states if task_of(s) == task)
