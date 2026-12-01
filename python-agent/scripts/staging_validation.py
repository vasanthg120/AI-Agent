"""Controlled validation of delegated execution against the real Claude API, on
a staging environment (Phase 2.9).

Three modes, from free to paid:

  --simulate    a fake model client and no database. Checks this harness only.
                Its report is labelled SIMULATED and says nothing about Claude.
  --preflight   reads the platform's Anthropic credential and asks the Models
                API about the two configured models. Real, but not billed.
  (paid)        runs each case twice, delegated and single-agent. Needs BOTH
                HAIVE_STAGING_VALIDATION=1 and --confirm-spend, and a total
                spending cap in --max-total-usd.

--preflight and a paid run only start against a database that is shown to be
staging, in all of these ways:

  HAIVE_ENVIRONMENT=staging              this machine says so
  HAIVE_STAGING_MONGO_HOSTS=host:port    every host in MONGO_URI is listed
  the database says so                   its "agent" database holds
        db.haive_environment.insertOne({ _id: "environment", name: "staging" })
      Whoever owns the staging database adds that once. NEVER add it to
      production. This script only reads it.
  a paid run also needs                  --organization-id listed in
      HAIVE_STAGING_ORGANIZATION_IDS (comma separated) and present in that database

    HAIVE_ENVIRONMENT=staging HAIVE_STAGING_MONGO_HOSTS=<host:port> \\
    HAIVE_STAGING_ORGANIZATION_IDS=<staging org> HAIVE_STAGING_VALIDATION=1 \\
    .venv/Scripts/python.exe scripts/staging_validation.py \\
        --organization-id <staging org> --max-total-usd 1.00 --confirm-spend --out <directory>

What keeps a paid run contained:

* It also refuses when NODE_ENV, APP_ENV or ENVIRONMENT says production, when
  ANTHROPIC_BASE_URL would send the credential somewhere else, and when a
  configured model has no verified price in app.observability.cost.
* Every run is under a spend ledger (app.agent.dynamic.spend_ledger) limited to
  what is left of --max-total-usd (at most MAX_TOTAL_USD), so one invocation
  can't pass its cap at the cost estimator's rates. The cap isn't remembered
  between invocations. SDK retries are off for these calls, so the ledger sees
  every attempt.
* No tools by default, so no business data is read or sent. --tools accepts
  only tools the sub-agent policy classifies as read-only, and a second check
  where tools execute refuses any other, whatever the model asks for.
* No feature flag is read or changed: the engine is called directly, in this
  process only. No wallet is reserved or charged. It sends no trace to Langfuse
  and doesn't change the provider's routing status.
* What it does write: one usage row per model call (and per tool call, with
  --tools) in agent_executions under request ids starting "staging-". They show
  in that staging organization's AI usage and the platform's provider cost
  figures. Each run's rows are checked against the ledger; a mismatch stops it.
* The credential comes from the platform's provider settings, as in the live
  service. It is never printed or written. Replies are saved only with
  --save-replies.
"""

import argparse
import json
import os
import re
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from bson import ObjectId  # noqa: E402

from app.agent import anthropic_client, graph as agent_graph, orchestrator  # noqa: E402
from app.agent.dynamic import master_agent, org_limits, retry_policy, spend_ledger, tool_policy  # noqa: E402
from app.agent.graph import final_text, get_graph  # noqa: E402
from app.config import settings  # noqa: E402
from app.memory.mongo_client import get_db  # noqa: E402
from app.observability.cost import estimate_cost, has_verified_price  # noqa: E402
from app.observability.guardrails import redact_secrets  # noqa: E402

CASES = Path(__file__).with_name("staging_cases.json")
# Below this there isn't room to start another run.
_MIN_RUN_USD = 0.02
# The most --max-total-usd may be, so a mistyped cap can't spend much.
MAX_TOTAL_USD = 5.0
# Failures that would repeat identically for every remaining case.
_FATAL = {"authentication", "permission_denied", "not_found"}
_OBJECT_ID = re.compile(r"^[0-9a-fA-F]{24}$")
_TOKEN_FIELDS = ("inputTokens", "outputTokens", "cacheCreationInputTokens", "cacheReadInputTokens")
_CALL_FIELDS = (
    "phase", "model", *_TOKEN_FIELDS, "costUsd", "outcome", "retries", "unconfirmedAttempts",
    "unconfirmedCostUsd", "costIsUpperBound", "latencyMs",
)


class ConfigurationError(Exception):
    pass


def check_permission_to_spend(args, environ) -> None:
    for name in ("NODE_ENV", "APP_ENV", "ENVIRONMENT", "HAIVE_ENVIRONMENT"):
        if environ.get(name, "").strip().lower() in ("prod", "production", "live"):
            raise ConfigurationError(f"{name} says production. This harness only runs on staging.")
    if args.simulate or args.preflight:
        return
    if environ.get("HAIVE_STAGING_VALIDATION") != "1" or not args.confirm_spend:
        raise ConfigurationError("A paid run needs HAIVE_STAGING_VALIDATION=1 and --confirm-spend.")
    if args.max_total_usd is None or not args.max_total_usd > 0:
        raise ConfigurationError("A paid run needs --max-total-usd, the most the whole run may spend.")
    if args.max_total_usd > MAX_TOTAL_USD:
        raise ConfigurationError(f"--max-total-usd may be at most {MAX_TOTAL_USD:.2f}.")
    if not args.organization_id:
        raise ConfigurationError("A paid run needs --organization-id, the staging organization to run as.")


def _listed(environ, name: str) -> set[str]:
    return {item.strip().lower() for item in environ.get(name, "").split(",") if item.strip()}


def mongo_hosts(uri: str) -> list[str]:
    """The host[:port] parts of a Mongo URI, never its credentials."""
    netloc = uri.split("://", 1)[-1].split("/", 1)[0].split("?", 1)[0]
    return [h.strip().lower() for h in netloc.rsplit("@", 1)[-1].split(",") if h.strip()]


def check_environment(args, environ, mongo_uri: str) -> None:
    """What must be declared before anything real is touched, checked without
    connecting to anything. A --simulate run touches nothing real."""
    if args.simulate:
        return
    if environ.get("HAIVE_ENVIRONMENT", "").strip().lower() != "staging":
        raise ConfigurationError("Set HAIVE_ENVIRONMENT=staging on a staging machine.")
    if environ.get("ANTHROPIC_BASE_URL", "").strip():
        raise ConfigurationError("Unset ANTHROPIC_BASE_URL: it would send the platform credential somewhere else.")
    hosts, allowed = mongo_hosts(mongo_uri), _listed(environ, "HAIVE_STAGING_MONGO_HOSTS")
    unlisted = [h for h in hosts if h not in allowed]
    if not hosts or unlisted:
        raise ConfigurationError(
            f"MONGO_URI's host(s) must be listed in HAIVE_STAGING_MONGO_HOSTS. Not listed: {', '.join(unlisted) or 'none found'}"
        )
    if args.preflight:
        return
    organization = str(args.organization_id or "")
    if not _OBJECT_ID.match(organization):
        raise ConfigurationError("--organization-id must be an organization's 24-character id.")
    if organization.lower() not in _listed(environ, "HAIVE_STAGING_ORGANIZATION_IDS"):
        raise ConfigurationError("--organization-id is not listed in HAIVE_STAGING_ORGANIZATION_IDS.")


def check_models(models: list[str]) -> None:
    """A spending ceiling is only as good as the prices it is counted at."""
    unpriced = [m for m in models if not has_verified_price(m)]
    if unpriced:
        raise ConfigurationError(
            f"No verified price (or an ANTHROPIC_*_COST_PER_MTOK override replaces it) for: {', '.join(unpriced)}"
        )


def check_database(args, database) -> None:
    """Proof from the database itself, which an environment variable can't
    give. Reads only. Anything it can't confirm refuses the run."""
    try:
        marker = database.haive_environment.find_one({"_id": "environment"})
        if not marker or marker.get("name") != "staging":
            raise ConfigurationError(
                'The database does not say it is staging: haive_environment has no {_id: "environment", name: "staging"}.'
            )
        if not args.preflight and not database.organizations.find_one(
            {"_id": ObjectId(args.organization_id)}, {"_id": 1}
        ):
            raise ConfigurationError("--organization-id doesn't exist in this database.")
    except ConfigurationError:
        raise
    except Exception as exc:  # the type only: a driver message can quote the connection string
        raise ConfigurationError(f"The staging database could not be checked ({type(exc).__name__}).") from None


@contextmanager
def contained(tools: list[str]):
    """Side effects a validation run must not have. Yields the names of the
    tools that ran and of those refused."""
    used: dict[str, list[str]] = {"executed": [], "blocked": []}
    real_execute = agent_graph.cached_execute_tool

    def execute(name, tool_input, context, allowed_tools=None):
        # Whatever the model asked for and whatever scope the graph passed.
        if name not in tools:
            used["blocked"].append(name)
            return f"Tool '{name}' is not permitted in this validation run."
        used["executed"].append(name)
        return real_execute(name, tool_input, context, allowed_tools=list(tools))

    with patch.object(agent_graph, "cached_execute_tool", execute), patch(
        "app.observability.tracing.langfuse_config.record_llm_generation", return_value=(None, None)
    ), patch("app.observability.tracing.langfuse_config.record_tool_span"), patch(
        "app.observability.tracing.provider_account_status.mark_exhausted"
    ):
        yield used


def reconcile(request_id: str, records: list[dict], database) -> str | None:
    """None when the stored usage rows say what the ledger says, call for call,
    by model and tokens. Otherwise what differs."""
    try:
        rows = list(database.agent_executions.find({"requestId": request_id, "kind": "llm"}))
    except Exception as exc:
        return f"the usage rows could not be read ({type(exc).__name__})"

    def totals(entries):
        out: dict = {}
        for entry in entries:
            counted = out.setdefault(entry.get("model"), [0] * (len(_TOKEN_FIELDS) + 1))
            counted[0] += 1
            for index, key in enumerate(_TOKEN_FIELDS, start=1):
                counted[index] += entry.get(key) or 0
        return out

    stored, metered = totals(rows), totals(records)
    if stored == metered:
        return None
    return f"stored rows {stored} do not match the ledger {metered} (calls, then {', '.join(_TOKEN_FIELDS)})"


def read_only_tools(requested: str) -> list[str]:
    names = [n.strip() for n in requested.split(",") if n.strip()]
    refused = [n for n in names if tool_policy.TOOL_CLASSIFICATION.get(n) != tool_policy.READ_ONLY]
    if refused:
        raise ConfigurationError(f"Only read-only tools may be used here. Refused: {', '.join(refused)}")
    return names


def _safe_error(exc: BaseException) -> dict:
    return {"category": retry_policy.classify(exc).category, "type": type(exc).__name__,
            "detail": redact_secrets(str(exc))[:200]}


def preflight() -> dict:
    """Credential and model availability. Never reports the key."""
    try:
        key = anthropic_client._resolve_api_key()
    except Exception as exc:
        return {"credential": "unavailable", "error": _safe_error(exc), "models": {}}
    models = {}
    for model in dict.fromkeys((settings.anthropic_model, settings.anthropic_routing_model)):
        try:
            anthropic_client._client(key).models.retrieve(model)
            models[model] = "available"
        except Exception as exc:
            error = _safe_error(exc)
            error.pop("detail")  # a provider message about credentials is not worth echoing
            models[model] = error
    ok = all(value == "available" for value in models.values())
    return {"credential": "accepted" if ok else "check failed", "models": models}


def _state(prompt: str, args, request_id: str, tools: list[str]) -> dict:
    return {
        "messages": [{"role": "user", "content": prompt}], "pending_calls": [], "tools_used": [], "rounds": 0,
        "provider": "", "user_id": "staging-validation", "organization_id": args.organization_id,
        "conversation_id": "", "request_id": request_id, "system_prompt": None, "allowed_tools": tools,
        "model_tier": None, "cancel_event": None, "on_event": None,
    }


def run_delegated(prompt: str, args, request_id: str, tools: list[str], resolved) -> tuple[dict | None, str]:
    """The real engine and the real final-answer path."""
    state = _state(prompt, args, request_id, tools)
    result = master_agent.run_task(
        prompt, organization_id=args.organization_id, user_id="staging-validation", conversation_id="",
        request_id=request_id, base_messages=state["messages"], parent_allowed_tools=tools, verify=True,
    )
    reply = orchestrator._finish_dynamic(state, result, lambda event: None, None, None)
    return result, final_text(reply)


def run_single(prompt: str, args, request_id: str, tools: list[str]) -> str:
    """What normal chat does for a request it doesn't delegate. With no tools it
    runs as a policy-scoped agent, because normal chat reads an empty tool list
    as "all tools"."""
    state = _state(prompt, args, request_id, tools)
    corrective: tuple = ()
    if not tools:
        # Passed to reflection too: on its own it reads an empty list as "no
        # limit" and would give its corrective round every tool.
        scope = {**orchestrator._dynamic_review_scope(state), "allowed_tools": []}
        state.update(scope)
        corrective = (scope,)
    answer = get_graph().invoke(state)
    reply = orchestrator._reflect(state, answer["messages"], answer.get("tools_used", []), *corrective)
    reply = orchestrator._attach_suggestions(state, reply)
    return final_text({"messages": reply["messages"]})


def measure(kind: str, case: dict, args, tools: list[str], resolved, cost_limit: float) -> dict:
    request_id = f"staging-{uuid.uuid4()}"
    ledger = spend_ledger.for_limits(request_id, resolved, max_cost_usd=cost_limit)
    # Nothing was spent on this request before it.
    ledger._prior_usage, ledger._seeded = None, True
    outcome = {"kind": kind, "requestId": request_id, "error": None}
    result, reply = None, ""
    started = time.monotonic()
    with contained(tools) as used:
        try:
            with spend_ledger.execution(request_id, lambda: ledger):
                if kind == "delegated":
                    result, reply = run_delegated(case["prompt"], args, request_id, tools, resolved)
                else:
                    reply = run_single(case["prompt"], args, request_id, tools)
        except Exception as exc:
            outcome["error"] = _safe_error(exc)
    snapshot = ledger.snapshot()
    outcome.update(
        calls=[{key: record[key] for key in _CALL_FIELDS} for record in ledger.records],
        toolsExecuted=used["executed"],
        toolCallsBlocked=used["blocked"],
        reconciliation=(
            "not checked" if not args.verify_records
            else reconcile(request_id, ledger.records, get_db()) or "matched"
        ),
        unconfirmedCostUsd=round(sum(r["unconfirmedCostUsd"] for r in ledger.records), 6),
        durationSeconds=round(time.monotonic() - started, 2),
        answered=bool(reply.strip()) and outcome["error"] is None,
        modelCalls=snapshot["modelCalls"],
        refusedCalls=snapshot["deniedCalls"],
        exceededLimits=snapshot["exceededLimits"],
        inputTokens=sum(p["inputTokens"] for p in snapshot["byPhase"].values()),
        outputTokens=sum(p["outputTokens"] for p in snapshot["byPhase"].values()),
        cacheTokens=sum(p["cacheCreationInputTokens"] + p["cacheReadInputTokens"] for p in snapshot["byPhase"].values()),
        estimatedCostUsd=round(snapshot["spentCostUsd"], 6),
        costUpperBoundCalls=snapshot["costUpperBoundCalls"],
        byPhase=snapshot["byPhase"],
        callOutcomes=sorted({r["outcome"] for r in ledger.records}),
    )
    if result is not None:
        children = [t for t in result["plan"] if t["parent_task_id"]]
        report = result.get("verification")
        outcome.update(
            decomposed=bool(children),
            childAgents=len(children),
            tasksDone=sum(t["status"] == "done" for t in children),
            tasksPartial=sum(t["status"] == "partial" for t in children),
            tasksFailed=sum(t["status"] == "failed" for t in children),
            reviewPerformed=bool(report and report["performed"]),
            objectiveMet=None if not report else report["objective_met"],
        )
    if args.save_replies:
        outcome["reply"] = redact_secrets(reply)
    return outcome


def _ratio(part: int, whole: int) -> float | None:
    return None if not whole else round(part / whole, 3)


def summarize(cases: list[dict]) -> dict:
    delegated = [c["delegated"] for c in cases if c.get("delegated")]
    planned = [c for c in cases if c.get("delegated") and "decomposed" in c["delegated"]]
    children = sum(d.get("childAgents", 0) for d in delegated)
    reviewed = [d for d in delegated if d.get("reviewPerformed")]

    def totals(kind):
        runs = [c[kind] for c in cases if c.get(kind)]
        return {
            "runs": len(runs),
            "answered": sum(r["answered"] for r in runs),
            "errors": sum(r["error"] is not None for r in runs),
            "modelCalls": sum(r["modelCalls"] for r in runs),
            "inputTokens": sum(r["inputTokens"] for r in runs),
            "outputTokens": sum(r["outputTokens"] for r in runs),
            "cacheTokens": sum(r["cacheTokens"] for r in runs),
            "estimatedCostUsd": round(sum(r["estimatedCostUsd"] for r in runs), 6),
            "unconfirmedCostUsd": round(sum(r["unconfirmedCostUsd"] for r in runs), 6),
            "toolsExecuted": sum(len(r["toolsExecuted"]) for r in runs),
            "toolCallsBlocked": sum(len(r["toolCallsBlocked"]) for r in runs),
            "durationSeconds": round(sum(r["durationSeconds"] for r in runs), 2),
        }

    by_model: dict = {}
    for case in cases:
        for run in (case.get(kind) for kind in ("delegated", "single")):
            for call in (run or {}).get("calls", []):
                entry = by_model.setdefault(call["model"], {"calls": 0, **{k: 0 for k in _TOKEN_FIELDS}, "costUsd": 0.0})
                entry["calls"] += 1
                for key in _TOKEN_FIELDS:
                    entry[key] += call[key]
                entry["costUsd"] = round(entry["costUsd"] + call["costUsd"], 6)

    return {
        "planningAccuracy": _ratio(
            sum(c["delegated"]["decomposed"] == c["expectDecompose"] for c in planned), len(planned)
        ),
        "taskCompletionRate": _ratio(sum(d.get("tasksDone", 0) for d in delegated), children),
        "failedTaskRate": _ratio(sum(d.get("tasksFailed", 0) for d in delegated), children),
        # Reviewed runs the reviewer did not judge as meeting the objective.
        "verificationFailureRate": _ratio(sum(d["objectiveMet"] is not True for d in reviewed), len(reviewed)),
        "childAgentsCreated": children,
        "delegated": totals("delegated"),
        "singleAgent": totals("single"),
        "byModel": by_model,
    }


def render(report: dict) -> str:
    summary = report["summary"]
    lines = ["# Delegated execution staging report", ""]
    if report["mode"] == "simulated":
        lines += ["> **SIMULATED.** A fake model client was used. These numbers say nothing about Claude.", ""]
    lines += [
        f"- Mode: {report['mode']}",
        f"- Generated: {report['generatedAt']}",
        f"- Models: {', '.join(report['models'])}",
        f"- Tools: {', '.join(report['tools']) or 'none'}",
        f"- Spending cap: {report['maxTotalUsd']} USD",
        "- Cost is the application's estimate (app/observability/cost.py), not the provider's invoice.",
        "",
        "| Measure | Value |",
        "|---|---|",
        f"| Planning accuracy (against each case's expectation) | {summary['planningAccuracy']} |",
        f"| Task completion rate | {summary['taskCompletionRate']} |",
        f"| Failed task rate | {summary['failedTaskRate']} |",
        f"| Verification failure rate | {summary['verificationFailureRate']} |",
        f"| Child agents created | {summary['childAgentsCreated']} |",
        "",
        "| | Delegated | Single agent |",
        "|---|---|---|",
    ]
    for label, key in (
        ("Runs", "runs"), ("Answered", "answered"), ("Errors", "errors"), ("Model calls", "modelCalls"),
        ("Input tokens", "inputTokens"), ("Output tokens", "outputTokens"), ("Cache tokens", "cacheTokens"),
        ("Estimated cost (USD)", "estimatedCostUsd"), ("Of that, unconfirmed attempts (USD)", "unconfirmedCostUsd"),
        ("Tools executed", "toolsExecuted"), ("Tool calls refused", "toolCallsBlocked"),
        ("Duration (s)", "durationSeconds"),
    ):
        lines.append(f"| {label} | {summary['delegated'][key]} | {summary['singleAgent'][key]} |")
    lines += ["", "| Model | USD per MTok in/out | Calls | In | Out | Cache write | Cache read | USD |",
              "|---|---|---|---|---|---|---|---|"]
    for model, used in summary["byModel"].items():
        rates = report["rates"].get(model, "unknown")
        lines.append(
            f"| {model} | {rates} | {used['calls']} | " + " | ".join(str(used[k]) for k in _TOKEN_FIELDS)
            + f" | {used['costUsd']} |"
        )
    lines += ["", "Answer quality is not measured here: compare the replies by hand (--save-replies).", "",
              "| Case | Expected split | Split | Done/partial/failed | Delegated USD | Single USD | Errors |",
              "|---|---|---|---|---|---|---|"]
    for case in report["cases"]:
        d, s = case.get("delegated") or {}, case.get("single") or {}
        errors = ", ".join(r["error"]["category"] for r in (d, s) if r.get("error")) or "-"
        lines.append(
            f"| {case['id']} | {case['expectDecompose']} | {d.get('decomposed')} | "
            f"{d.get('tasksDone')}/{d.get('tasksPartial')}/{d.get('tasksFailed')} | "
            f"{d.get('estimatedCostUsd')} | {s.get('estimatedCostUsd')} | {errors} |"
        )
    if report["stoppedEarly"]:
        lines += ["", f"**Stopped early:** {report['stoppedEarly']}"]
    return "\n".join(lines) + "\n"


class _SimulatedClient:
    """Enough of the SDK client to drive the harness without any network."""

    def __init__(self):
        self.messages = self
        self._lock = threading.Lock()

    def with_options(self, **_options):
        return self

    @staticmethod
    def _response(block):
        block.model_dump = lambda: {}
        return SimpleNamespace(
            content=[block], usage=SimpleNamespace(input_tokens=500, output_tokens=120), stop_reason="end_turn"
        )

    def create(self, **kwargs):
        name = kwargs["tool_choice"]["name"]
        if name == "plan_dynamic_delegation":
            split = kwargs["messages"][0]["content"].startswith("Task:\nFor a fictional")
            data = {"decompose": split, "sub_agents": [
                {"id": f"t{i}", "name": f"Part {i}", "task_description": f"part {i}", "tools": []} for i in (1, 2)
            ] if split else []}
        elif name == "verify_delegation_results":
            data = {"objective_met": True, "contradictions": [], "missing_evidence": [], "assumptions": [], "retry": []}
        elif name == "critique_response":
            data = {"complete": True}
        else:
            data = {"suggestions": []}
        return self._response(SimpleNamespace(type="tool_use", input=data))

    def stream(self, **kwargs):
        response = self._response(SimpleNamespace(type="text", text="simulated reply"))

        class Stream:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def __iter__(self):
                return iter(())

            def get_final_message(self):
                return response

        return Stream()


def run_cases(args, cases: list[dict], tools: list[str], cap: float, results: list[dict]) -> str | None:
    """Appends each case to `results` as it goes, so an interrupted run still
    has what finished. Returns why it stopped early, if it did."""
    resolved = org_limits.resolve(args.organization_id)
    spent = 0.0
    for case in cases:
        entry = {"id": case["id"], "expectDecompose": case["expect_decompose"]}
        results.append(entry)
        for kind in ("delegated", "single"):
            left = cap - spent
            if left < _MIN_RUN_USD:
                return "the spending cap was reached"
            run = measure(kind, case, args, tools, resolved, min(left, resolved.max_cost_usd))
            entry[kind] = run
            spent += run["estimatedCostUsd"]
            category = run["error"] and run["error"]["category"]
            print(f"{case['id']} {kind}: answered={run['answered']} calls={run['modelCalls']} "
                  f"usd={run['estimatedCostUsd']} total_usd={spent:.4f} error={category}")
            if run["reconciliation"] not in ("matched", "not checked"):
                return f"usage for {run['requestId']} could not be reconciled: {run['reconciliation']}"
            if category in _FATAL:
                return f"a {category} error would repeat for every case"
    return None


def main(argv: list[str] | None = None, environ=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--organization-id")
    parser.add_argument("--max-total-usd", type=float)
    parser.add_argument("--confirm-spend", action="store_true")
    parser.add_argument("--simulate", action="store_true")
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--tools", default="", help="comma-separated read-only tools (default: none)")
    parser.add_argument("--cases", default=str(CASES))
    parser.add_argument("--only", default="", help="comma-separated case ids")
    parser.add_argument("--out", help="directory for the JSON and Markdown reports")
    parser.add_argument("--save-replies", action="store_true")
    args = parser.parse_args(argv)
    environ = os.environ if environ is None else environ
    models = list(dict.fromkeys((settings.anthropic_model, settings.anthropic_routing_model)))
    try:
        check_permission_to_spend(args, environ)
        tools = read_only_tools(args.tools)
        if not args.preflight and not args.out:
            raise ConfigurationError("--out is required for a report.")
        check_environment(args, environ, settings.mongo_uri)
        if not args.simulate:
            if not args.preflight:
                check_models(models)
            # Last, and before the credential is read.
            check_database(args, get_db())
    except ConfigurationError as exc:
        print(f"Not run: {exc}", file=sys.stderr)
        return 2

    if args.preflight:
        result = preflight()
        print(json.dumps(result, indent=2))
        return 0 if result["credential"] == "accepted" else 1

    cases = json.loads(Path(args.cases).read_text(encoding="utf-8"))
    if args.only:
        wanted = {c.strip() for c in args.only.split(",")}
        cases = [c for c in cases if c["id"] in wanted]
    cap = args.max_total_usd if args.max_total_usd is not None else 1.0
    args.verify_records = not args.simulate
    results: list[dict] = []

    def run() -> str | None:
        try:
            return run_cases(args, cases, tools, cap, results)
        except KeyboardInterrupt:
            return "interrupted: the run in progress is missing here; its usage rows are in agent_executions"

    if args.simulate:
        args.organization_id = None  # so no organization is looked up
        with patch.object(anthropic_client, "_resolve_api_key", return_value="simulated"), patch.object(
            anthropic_client, "_client", return_value=_SimulatedClient()
        ), patch("app.observability.execution_store.record_llm_execution"), patch(
            "app.agent.dynamic.usage_tracker.current_usage", return_value=(0, 0.0)
        ):
            stopped = run()
        mode, checks = "simulated", None
    else:
        checks = preflight()
        if checks["credential"] != "accepted":
            print(f"Not run: preflight failed: {json.dumps(checks)}", file=sys.stderr)
            return 1
        stopped = run()
        mode = "real"

    report = {
        "mode": mode,
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "models": models,
        "rates": {
            m: f"{estimate_cost(1_000_000, 0, 'anthropic', m):g} / {estimate_cost(0, 1_000_000, 'anthropic', m):g}"
            for m in models
        },
        "tools": tools,
        "maxTotalUsd": cap,
        "preflight": checks,
        "summary": summarize(results),
        "cases": results,
        "stoppedEarly": stopped,
    }
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    stem = f"staging-{mode}-{datetime.now(timezone.utc):%Y%m%dT%H%M%SZ}"
    (out / f"{stem}.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    (out / f"{stem}.md").write_text(render(report), encoding="utf-8")
    print(f"Report: {out / (stem + '.md')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
