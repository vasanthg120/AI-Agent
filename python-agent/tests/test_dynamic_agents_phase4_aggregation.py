"""Phase 4.5: aggregation, evidence and the stream contract.
See tests/phase4_harness.py for what is faked.

    .venv/Scripts/python.exe -m unittest tests.test_dynamic_agents_phase4_aggregation
"""

import json
import unittest

from tests.phase4_harness import (  # noqa: I001 - adds the project to sys.path
    EngineTest, entry, message, task_of, tool_call,
)

from app.agent import orchestrator
from app.agent.dynamic import aggregation, execution_report, spend_ledger, stream_events, verification
from app.agent.dynamic.dynamic_agent import DynamicAgent
from app.agent.graph import TOOL_NOT_RUN


def finding(value, *, subject="Acme", metric="quoted total", period="October", tool="crm_quote", as_of="", kind="fact"):
    return {"subject": subject, "metric": metric, "value": value, "period": period, "tool": tool,
            "as_of": as_of, "kind": kind}


def block(*findings):
    return f"<findings>{json.dumps(list(findings))}</findings>"


def source(text, tool="crm_quote", label="", outcome="data"):
    return {"tool": tool, "source": label, "outcome": outcome, "retrieved_at": 1.0,
            "text": text if outcome == "data" else ""}


def agent(name, findings, sources=(), status="done"):
    return DynamicAgent(
        name=name, task_description=name, allowed_tools=[], depth=1, status=status,
        findings=list(findings), sources=list(sources),
    )


def combine(*agents):
    root = DynamicAgent(name="root", task_description="r", allowed_tools=[], depth=0, children=list(agents))
    return aggregation.aggregate(root, [])


class ExtractionTests(unittest.TestCase):
    def test_the_block_is_removed_and_parsed(self):
        text, found = aggregation.extract_findings(f"Total is 1,200.\n{block(finding('1,200'))}")
        self.assertEqual(text, "Total is 1,200.")
        self.assertEqual(found[0]["value"], "1,200")

    def test_unreadable_or_cut_off_blocks_are_never_shown(self):
        for reply_text in ("a <findings>not json</findings>", 'a <findings>[{"subject": "x"'):
            with self.subTest(reply_text):
                self.assertEqual(aggregation.extract_findings(reply_text), ("a", []))

    def test_a_cut_off_block_keeps_the_coordinator_report(self):
        text, _ = aggregation.extract_findings(
            'a <findings>[{"su <coordinator_report>{"status":"partial"}</coordinator_report>'
        )
        self.assertIn("<coordinator_report>", text)

    def test_incomplete_entries_are_dropped_and_secrets_redacted(self):
        secret = "sk-ant-api03-" + "a" * 40
        _, found = aggregation.extract_findings(block(
            {"subject": "x", "metric": "m"}, "junk", finding(12), finding(f"key {secret}"),
        ))
        self.assertEqual(found[0]["value"], "12")
        self.assertNotIn(secret, str(found))
        _, many = aggregation.extract_findings(block(*[finding(str(i)) for i in range(50)]))
        self.assertEqual(len(many), 20)


class EvidenceTests(unittest.TestCase):
    def test_tool_replies_are_classified_by_what_they_did(self):
        cases = {
            '{"deals": [1]}': "data",
            "No matching deals found.": "data",
            TOOL_NOT_RUN: "not_run",
            "Zapier isn't connected. An administrator can connect it.": "unavailable",
            "No CRM is connected yet. Ask the user to connect one via the Integrations page.": "unavailable",
            "Web search is not configured. Cannot search for: 'x'.": "unavailable",
            "Tool 'crm_deal' failed: boom": "failed",
            "Tool 'send_email' is not permitted for an autonomous sub-agent: no": "blocked",
            "PREVIEW — not created yet. Show this to the user": "preview",
        }
        for output, expected in cases.items():
            with self.subTest(output):
                self.assertEqual(aggregation.classify_output(output), expected)

    def test_data_that_merely_mentions_a_connection_is_still_data(self):
        record = "note: the customer says the router is not connected. " + "x" * 700
        self.assertEqual(aggregation.classify_output(record), "data")
        self.assertEqual(aggregation.classify_output("Zapier isn't connected.", "integration_capabilities"), "data")

    def test_source_references_come_from_the_call_and_never_hold_search_text(self):
        messages = [
            tool_call(1, "crm_source_records", '{"action":"records","source":"hoops","module":"deals","search":"Jane"}'),
            {"type": "function_call_output", "call_id": "c1", "output": "3 deals"},
        ]
        found = aggregation.sources_from(messages, 5.0)[0]
        self.assertEqual((found["tool"], found["source"], found["retrieved_at"]), ("crm_source_records", "hoops/deals", 5.0))
        self.assertNotIn("Jane", found["source"])


class DuplicateAndConflictTests(unittest.TestCase):
    def test_the_same_finding_from_two_tasks_is_one_duplicate(self):
        result = combine(
            agent("a", [finding("USD 1,200")], [source("1200")]),
            agent("b", [finding("1200.00", subject="ACME ")], [source("1200")]),
        )
        self.assertEqual(result["conflicts"], [])
        self.assertEqual(result["duplicates"][0]["reported_by"], ["a", "b"])

    def test_different_currencies_or_periods_are_handled_apart(self):
        currencies = combine(agent("a", [finding("USD 500")]), agent("b", [finding("EUR 500")]))
        self.assertEqual(len(currencies["conflicts"]), 1)
        periods = combine(agent("a", [finding("500")]), agent("b", [finding("900", period="November")]))
        self.assertEqual((periods["conflicts"], periods["duplicates"]), ([], []))

    def test_a_conflict_is_decided_by_the_only_value_the_data_holds(self):
        result = combine(
            agent("a", [finding("1,200")], [source('{"total": 1200}')]),
            agent("b", [finding("1,500")], [source('{"total": 999}')]),
        )
        conflict = result["conflicts"][0]
        self.assertEqual((conflict["resolved"], conflict["chosen"]), (True, "1,200"))
        self.assertEqual([v["grade"] for v in conflict["values"]], ["confirmed_in_source", "tool_backed"])

    def test_two_sources_that_both_hold_their_value_stay_unresolved(self):
        result = combine(
            agent("a", [finding("1200")], [source("1200", label="hoops")]),
            agent("b", [finding("1500", as_of="2026-11-02")], [source("1500 2026-11-02", label="crm")]),
        )
        self.assertFalse(result["conflicts"][0]["resolved"])
        shown = aggregation.disclosure(result)[0]
        self.assertIn("Sources disagree", shown)
        self.assertIn("1200 (crm_quote [hoops])", shown)
        self.assertIn("1500 (crm_quote [crm])", shown)
        self.assertIn("don't pick one", aggregation.for_synthesis(result))

    def test_the_newer_record_of_one_source_wins_only_with_dates_from_the_data(self):
        def pair(second_date_in_data):
            return combine(
                agent("a", [finding("1200", as_of="2026-10-01")], [source("1200 2026-10-01", label="hoops")]),
                agent("b", [finding("1500", as_of="2026-11-01")],
                      [source("1500 " + ("2026-11-01" if second_date_in_data else ""), label="hoops")]),
            )["conflicts"][0]

        self.assertEqual((pair(True)["chosen"], pair(True)["basis"]), ("1500", "the newer dated record from the same source"))
        self.assertFalse(pair(False)["resolved"])  # a date only the model claims decides nothing

    def test_unbacked_values_never_win(self):
        result = combine(agent("a", [finding("1200", tool="")]), agent("b", [finding("1500", kind="assumption")]))
        self.assertFalse(result["conflicts"][0]["resolved"])

    def test_grades(self):
        subject = agent("a", [
            finding("2500"), finding("999999", metric="m2"), finding("7", metric="m3"),
            finding("2500", metric="m4", tool="crm_deal"), finding("2500", metric="m5", kind="assumption"),
        ], [source("amount: 2,500 count 7")])
        self.assertEqual(
            [f["grade"] for f in combine(subject)["findings"]],
            ["confirmed_in_source", "tool_backed", "tool_backed", "unsupported", "assumption"],
        )

    def test_a_calculation_over_prerequisites_is_tool_backed_not_confirmed(self):
        subject = agent("calc", [finding("3700", tool="")])
        subject.inputs = [("a", "done", "x")]
        self.assertEqual(combine(subject)["findings"][0]["grade"], "tool_backed")

    def test_a_failed_tasks_claims_are_not_findings(self):
        result = combine(agent("a", [finding("1")], status="failed"), agent("b", [finding("2")]))
        self.assertEqual([f["value"] for f in result["findings"]], ["2"])


class EngineAggregationTests(EngineTest):
    def llm_for(self, replies):
        """`replies` maps a task to (tool calls, final text)."""
        def llm(messages, call):
            task = next(
                m["content"][0]["text"] for m in reversed(messages)
                if isinstance(m.get("content"), list) and m.get("role") == "user"
            )
            calls, final = replies[task]
            if calls and not any(m.get("type") == "function_call_output" for m in messages):
                return calls
            return [message(final)]

        return llm

    PLANS = {"root": [entry("a", "finance", tools=("crm_quote",)), entry("b", "sales", tools=("crm_quote",))]}

    def test_findings_are_stripped_graded_and_keep_their_source(self):
        llm = self.llm_for({
            "a": ([tool_call(1, "crm_quote")], f"A total.\n{block(finding('1200'))}"),
            "b": ([tool_call(2, "crm_quote")], f"B total.\n{block(finding('1200'))}"),
        })
        events = []
        result, _, _ = self.run_root(self.PLANS, llm=llm, tool_result='{"quoteAmount": 1200}', on_event=events.append)
        self.assertNotIn("<findings>", result["final_text"])
        self.assertEqual([f["grade"] for f in result["aggregation"]["findings"]], ["confirmed_in_source"] * 2)
        self.assertEqual(len(result["aggregation"]["duplicates"]), 1)
        self.assertEqual({s["tool"] for s in result["aggregation"]["sources"]}, {"crm_quote"})
        self.assertNotIn("<findings>", str([e for e in events if e["type"] == "agent_completed"]))

    def test_a_not_connected_reply_is_no_longer_counted_as_data(self):
        llm = self.llm_for({"a": ([tool_call(1, "crm_quote")], "Done."), "b": ([], "Done.")})
        result, _, _ = self.run_root(self.PLANS, llm=llm, tool_result="No CRM is connected yet.")
        a = self.agent(result, "a")
        self.assertEqual((a.status, a.successful_tool_calls), ("partial", 0))
        task = next(t for t in result["verification"]["tasks"] if t["name"] == "a")
        self.assertEqual(task["evidence"], "unsupported")

    def test_a_preview_is_never_reported_as_done(self):
        plans = {"root": [entry("a", "crm", tools=("crm_create_task",)), entry("b")]}
        llm = self.llm_for({"a": ([tool_call(1, "crm_create_task")], "I created the task."), "b": ([], "ok")})
        result, _, _ = self.run_root(plans, llm=llm, tool_result="PREVIEW — not created yet. Confirm?")
        self.assertEqual(self.agent(result, "a").status, "partial")
        self.assertEqual(result["aggregation"]["approvals_pending"][0]["tool"], "crm_create_task")
        shown = orchestrator._note(result["verification"], result["aggregation"])
        self.assertIn("nothing was changed", shown)
        self.assertIn("Only partly completed", shown)

    def test_a_reviewer_still_asks_for_one_rerun_within_limits(self):
        verdicts = iter([
            {"objective_met": False, "contradictions": [], "missing_evidence": [], "assumptions": [],
             "retry": "TASK"},
        ])

        def reviewer(objective, results, **kwargs):
            first = next(verdicts, None)
            if first is None:
                return {"objective_met": True, "contradictions": [], "missing_evidence": [], "assumptions": [], "retry": []}
            return {**first, "retry": [{"task_id": results[0]["task_id"], "reason": "check again"}]}

        runs = []
        result, _, _ = self.run_root(
            self.PLANS, lambda s: runs.append(task_of(s)) or {"messages": [message("ok")], "tools_used": []},
            verdicts=reviewer, verify=True,
        )
        self.assertEqual(sorted(runs), ["a", "a", "b"])

    def test_a_broken_aggregator_never_loses_results(self):
        from unittest.mock import patch

        with patch("app.agent.dynamic.master_agent.aggregation.aggregate", side_effect=RuntimeError("x")):
            result, _, _ = self.run_root(self.PLANS)
        self.assertIsNone(result["aggregation"])
        self.assertIn("result of a", result["final_text"])

    def test_the_trace_holds_ids_outcomes_and_counts_but_no_values_or_arguments(self):
        llm = self.llm_for({
            "a": ([tool_call(1, "crm_quote", '{"search":"SECRETCUSTOMER"}')], block(finding("987654")) + " x"),
            "b": ([], "y"),
        })
        result, _, _ = self.run_root(self.PLANS, llm=llm, tool_result="987654 SECRETRECORD")
        ledger = spend_ledger.SpendLedger("r", max_cost_usd=1, max_tokens=10, max_model_calls=3)
        document = execution_report.build(
            request_id="r", organization_id="o", user_id="u", conversation_id="c", ledger=ledger,
            result=result, status="completed",
        )
        for hidden in ("987654", "SECRETRECORD", "SECRETCUSTOMER"):
            self.assertNotIn(hidden, str(document))
        task = next(t for t in document["tasks"] if t["agentRole"] == "a")
        self.assertEqual([(l["tool"], l["outcome"]) for l in task["lookups"]], [("crm_quote", "data")])
        self.assertEqual(task["selection"]["specialist"], "finance")
        self.assertEqual(document["aggregation"]["findings"], 1)

    def test_without_phase_4_the_trace_and_verification_are_as_before(self):
        result, _, _ = self.run_root(self.PLANS, specialists=False)
        ledger = spend_ledger.SpendLedger("r", max_cost_usd=1, max_tokens=10, max_model_calls=3)
        document = execution_report.build(
            request_id="r", organization_id="o", user_id="u", conversation_id="c", ledger=ledger,
            result=result, status="completed",
        )
        self.assertNotIn("aggregation", document)
        self.assertNotIn("selection", document)
        self.assertNotIn("lookups", document["tasks"][1])
        self.assertEqual(
            orchestrator._note(result["verification"], result.get("aggregation")),
            verification.disclosure(result["verification"]),
        )


class StreamTests(unittest.TestCase):
    CREATED = {"type": "agent_created", "agent": "a", "agent_id": "dyn-000000000001", "depth": 1}

    def test_the_catalog_sends_names_only_and_is_bounded(self):
        out = stream_events.to_client_event({"type": "catalog", "specialists": [
            {"name": "Finance Specialist", "capabilities": ["Quotes"], "tools": ["crm_quote"], "id": "finance"},
            "junk", {"name": " "},
        ]})
        self.assertEqual(out, {"type": "agent_catalog",
                               "specialists": [{"name": "Finance Specialist", "capabilities": ["Quotes"]}]})
        many = stream_events.to_client_event({"type": "catalog", "specialists": [{"name": str(i)} for i in range(99)]})
        self.assertEqual(len(many["specialists"]), 30)

    def test_selection_fields_are_optional_and_allow_listed(self):
        self.assertNotIn("specialist", stream_events.to_client_event(self.CREATED))
        out = stream_events.to_client_event({
            **self.CREATED, "specialist": "CRM Specialist", "selection": "planner", "confidence": "high",
            "selection_reason": "PRIVATE",
        })
        self.assertEqual((out["specialist"], out["selection"], out["confidence"]), ("CRM Specialist", "planner", "high"))
        self.assertNotIn("PRIVATE", str(out))
        odd = stream_events.to_client_event({**self.CREATED, "specialist": "X", "selection": "?", "confidence": 0.3})
        self.assertNotIn("selection", odd)
        self.assertNotIn("confidence", odd)

    def test_verification_counts_are_added_only_when_present(self):
        base = {"type": "verification_summary", "completed": 1, "partial": 0, "failed": 0}
        self.assertEqual(set(stream_events.to_client_event(base)), {"type", "completed", "partial", "failed"})
        out = stream_events.to_client_event({**base, "conflicts": 2, "unresolved_conflicts": 1, "findings": 9})
        self.assertEqual((out["conflicts"], out["unresolved_conflicts"]), (2, 1))
        self.assertNotIn("findings", out)


if __name__ == "__main__":
    unittest.main()
