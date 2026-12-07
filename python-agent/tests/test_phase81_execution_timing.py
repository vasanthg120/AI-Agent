"""Phase 8.1: every agent that runs has real, persisted start and end times in the
delegated execution record, and one that never ran has none.

The model is faked at the Anthropic SDK client (same harness as Phase 2.9), so the
real orchestrator, engine and execution_report run. Nothing here shows how a real
model behaves.

    PYTHONPATH="tests;." .venv/Scripts/python.exe -m pytest tests/test_phase81_execution_timing.py
"""

import sys
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_dynamic_agents_phase29 import _entry, _FakeAnthropic, _Live  # noqa: E402


class _NestedFake(_FakeAnthropic):
    """Root splits into alpha and beta; alpha splits again into alpha-1, which is a leaf."""

    def create(self, **kwargs):
        if kwargs["tool_choice"]["name"] == "plan_dynamic_delegation":
            first = kwargs["messages"][0]["content"]
            if first.startswith("Task:\nalpha\n"):
                data = {"decompose": True, "sub_agents": [_entry("alpha-1")]}
                return self._response("plan_dynamic_delegation", SimpleNamespace(type="tool_use", input=data))
        return super().create(**kwargs)


def _task(record: dict, role: str) -> dict:
    return next(t for t in record["tasks"] if t["agentRole"] == role)


class PersistedTimingTests(_Live):
    def test_a_leaf_agent_has_a_start_and_an_end_in_order(self):
        self.run_live(_FakeAnthropic(children=("alpha",)))
        task = _task(self.saved[0], "alpha")
        self.assertIsInstance(task["startedAt"], datetime)
        self.assertIsInstance(task["completedAt"], datetime)
        self.assertLessEqual(task["startedAt"], task["completedAt"])

    def test_an_agent_that_only_coordinates_children_gets_real_times_that_cover_them(self):
        self.run_live(_NestedFake(children=("alpha", "beta")))
        record = self.saved[0]
        parent, child = _task(record, "alpha"), _task(record, "alpha-1")
        self.assertIsInstance(parent["startedAt"], datetime)
        self.assertIsInstance(parent["completedAt"], datetime)
        self.assertLessEqual(parent["startedAt"], child["startedAt"])
        self.assertGreaterEqual(parent["completedAt"], child["completedAt"])
        self.assertEqual(child["parentTaskId"], parent["taskId"])

    def test_the_request_has_its_own_start_end_and_a_duration_from_them(self):
        self.run_live(_FakeAnthropic(children=("alpha",)))
        record = self.saved[0]
        self.assertLessEqual(record["startedAt"], record["completedAt"])
        self.assertGreaterEqual(record["durationMs"], 0)


class UnfinishedWorkKeepsNoInventedTimesTests(_Live):
    """A run stopped by its request-wide model-call limit leaves agents that never ran."""

    limits = {"max_model_calls": 6}

    def test_no_agent_has_an_end_without_a_start_and_no_end_precedes_its_start(self):
        self.run_live(_FakeAnthropic())
        for task in self.saved[0]["tasks"]:
            if task["startedAt"] is None:
                self.assertIsNone(task["completedAt"], task["agentRole"])
            elif task["completedAt"] is not None:
                self.assertLessEqual(task["startedAt"], task["completedAt"], task["agentRole"])


if __name__ == "__main__":
    unittest.main()
