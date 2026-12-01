"""Checks agent monitoring's Langfuse tracing against a REAL Langfuse project.

Use a project made only for staging validation. Every value sent is made up. No
AI model is called: model and tool calls are recorded with invented figures
through the application's own tracing code, and the results are read back from
Langfuse's public API.

Environment (nothing here is printed):
  LANGFUSE_STAGING_PUBLIC_KEY, LANGFUSE_STAGING_SECRET_KEY
  LANGFUSE_STAGING_BASE_URL   for example https://cloud.langfuse.com
  LANGFUSE_VALIDATION_MONGO_URI
      a THROWAWAY MongoDB; its database name must contain "validation"

Run from python-agent/:  python -m scripts.langfuse_staging_validation

Exit code: 0 every check passed, 1 a check failed, 2 BLOCKED (not configured).
The application's langfuse_config collection is never read or written.
"""

import json
import os
import sys
import time
import uuid
from urllib.parse import urlsplit

REQUIRED = (
    "LANGFUSE_STAGING_PUBLIC_KEY", "LANGFUSE_STAGING_SECRET_KEY", "LANGFUSE_STAGING_BASE_URL",
    "LANGFUSE_VALIDATION_MONGO_URI",
)

# Invented values shaped like credentials. None of them is real.
CANARIES = (
    "sk-ant-api03-CANARYcanaryCANARYcanary123456",
    "CanaryPassw0rd!",
    "1000.canary0123456789abcdef",
    "canary.person@example.test",
)
ERROR_TEXT = (
    f'401 invalid x-api-key {CANARIES[0]}; {{"access_token": "{CANARIES[2]}"}} at '
    f"mongodb://bot:{CANARIES[1]}@db.example.test/app for {CANARIES[3]}"
)

CHECKS = (
    "1 connection", "2 authentication failure", "3 trace creation", "4 parent-child relationships",
    "5 LLM observations", "6 tool observations", "7 error observations", "8 trace id linked to the execution",
    "9 whole-execution sampling", "10 Langfuse downtime", "11 recovery", "12 no duplicate traces",
    "13 organization isolation", "14 sensitive data redaction",
)


def blocked(reason: str) -> int:
    print(f"BLOCKED: {reason}")
    for name in CHECKS:
        print(f"  BLOCKED  {name}")
    print("Real-server validation has NOT been performed.")
    return 2


def main() -> int:
    missing = [name for name in REQUIRED if not os.environ.get(name, "").strip()]
    if missing:
        return blocked("set " + ", ".join(missing))
    mongo_uri = os.environ["LANGFUSE_VALIDATION_MONGO_URI"]
    database = urlsplit(mongo_uri).path.strip("/")
    if "validation" not in database.lower():
        return blocked('LANGFUSE_VALIDATION_MONGO_URI must name a throwaway database containing "validation"')

    # Set before the application is imported, so nothing reaches another database.
    os.environ["MONGO_URI"] = mongo_uri
    os.environ["AGENT_MONITORING_ENABLED"] = "true"

    import requests

    # The application always uses the database "agent". This run must not, so it
    # is pointed at the throwaway one before any module takes its own reference.
    from app.memory import mongo_client

    def get_db():
        return mongo_client.get_client().get_database(database)

    mongo_client.get_db = get_db

    from app.core import langfuse_config
    from app.observability import execution_store, monitoring, tracing
    from app.observability.monitoring import config as monitoring_config
    from app.observability.monitoring import recorder, traces

    strays = [m.__name__ for m in (langfuse_config, execution_store, recorder) if m.get_db is not get_db]
    if strays:
        return blocked("these modules would use the application's own database: " + ", ".join(strays))

    public = os.environ["LANGFUSE_STAGING_PUBLIC_KEY"].strip()
    secret = os.environ["LANGFUSE_STAGING_SECRET_KEY"].strip()
    base = os.environ["LANGFUSE_STAGING_BASE_URL"].strip().rstrip("/")
    wait = float(os.environ.get("LANGFUSE_VALIDATION_WAIT_SECONDS", "90"))
    real = langfuse_config.LangfuseSettings(public, secret, base, 100, True)
    active = {"settings": real}
    langfuse_config._load_settings = lambda: active["settings"]

    def use(settings_) -> None:
        active["settings"] = settings_
        langfuse_config.invalidate_cache()
        traces.reset()

    def safe(text: object) -> str:
        return str(text).replace(secret, "[secret]").replace(public, "[public key]")[:300]

    results: dict[str, tuple[bool, str]] = {}

    def check(name: str, passed: bool, detail: str = "") -> None:
        results[name] = (bool(passed), safe(detail))
        print(f"  {'PASS ' if passed else 'FAIL '}    {name}" + (f"  ({safe(detail)})" if detail else ""), flush=True)

    def api(path: str, auth=(public, secret)):
        return requests.get(f"{base}{path}", auth=auth, timeout=20)

    def fetch(trace_id: str, ready=lambda trace: True, patience: float | None = None) -> dict | None:
        """Ingestion is asynchronous, so this waits for the trace to be complete."""
        deadline = time.monotonic() + (wait if patience is None else patience)
        found = None
        while True:
            response = api(f"/api/public/traces/{trace_id}")
            if response.status_code == 200:
                found = response.json()
                if ready(found):
                    return found
            if time.monotonic() >= deadline:
                return found
            time.sleep(min(3.0, max(deadline - time.monotonic(), 0.1)))

    run_id = uuid.uuid4().hex[:8]
    org_a, org_b = f"validation-org-a-{run_id}", f"validation-org-b-{run_id}"

    def execute(organization_id: str, execution_id: str, *, with_error: bool = True) -> tuple[float, bool]:
        """One execution with a sub-agent, through the application's own code."""
        started = time.monotonic()
        monitoring.start(execution_id, organization_id, user_id="validation-user", agent_id="default")
        monitoring.agent_event(execution_id, organization_id, {
            "type": "agent_created", "agent_id": "dyn-validation", "agent": "Validation analyst", "depth": 1,
        })
        common = dict(organization_id=organization_id, user_id="validation-user", request_id=execution_id,
                      provider="anthropic", model="validation-model")
        with tracing.traced_llm_call("validation_root_call", **common) as usage:
            usage.update(input_tokens=11, output_tokens=7, input=f"validation prompt {CANARIES[0]} {CANARIES[3]}",
                         output=f"validation reply password={CANARIES[1]}")
        with tracing.traced_llm_call("validation_agent_call", agent_instance_id="dyn-validation", **common) as usage:
            usage.update(input_tokens=5, output_tokens=3)
        with tracing.traced_tool_call(
            "validation_tool", organization_id=organization_id, request_id=execution_id,
            agent_instance_id="dyn-validation",
        ) as outcome:
            outcome["success"] = True
        raised_unchanged = not with_error
        if with_error:
            try:
                with tracing.traced_llm_call("validation_failing_call", **common) as usage:
                    raise RuntimeError(ERROR_TEXT)
            except RuntimeError as exc:
                raised_unchanged = str(exc) == ERROR_TEXT
        monitoring.finish(execution_id, organization_id)
        monitoring.flush(20)
        return time.monotonic() - started, raised_unchanged

    def flush_langfuse() -> None:
        client, _ = langfuse_config._get_client_and_settings()
        if client is not None:
            client.flush()

    def expected_trace(organization_id: str, execution_id: str) -> str:
        from langfuse import Langfuse

        return Langfuse.create_trace_id(seed=f"{organization_id}:{execution_id}")

    names = lambda trace: [o.get("name") for o in (trace or {}).get("observations") or []]  # noqa: E731
    wanted = {"agent.execution", "agent:Validation analyst", "validation_root_call", "validation_agent_call",
              "validation_tool", "validation_failing_call"}
    complete = lambda trace: wanted <= set(names(trace))  # noqa: E731

    assert monitoring_config.ENABLED
    get_db().client.drop_database(database)

    try:
        response = api("/api/public/projects")
        check(CHECKS[0], response.status_code == 200, f"HTTP {response.status_code}")
        if response.status_code != 200:
            return 1
        wrong = api("/api/public/projects", auth=(public, "sk-lf-wrong-" + uuid.uuid4().hex))
        check(CHECKS[1], wrong.status_code in (401, 403), f"HTTP {wrong.status_code}")

        execution = f"validation-exec-{run_id}"
        use(real)
        execute(org_a, execution)
        flush_langfuse()
        trace_id = expected_trace(org_a, execution)
        trace = fetch(trace_id, complete)
        check(CHECKS[2], complete(trace), f"observations: {sorted(set(names(trace)))}")
        observations = {o.get("name"): o for o in (trace or {}).get("observations") or []}
        parent_of = lambda child: observations.get(child, {}).get("parentObservationId")  # noqa: E731
        identity = lambda name: observations.get(name, {}).get("id", "missing")  # noqa: E731
        check(CHECKS[3], all((
            parent_of("agent:Validation analyst") == identity("agent.execution"),
            parent_of("validation_agent_call") == identity("agent:Validation analyst"),
            parent_of("validation_tool") == identity("agent:Validation analyst"),
            parent_of("validation_root_call") == identity("agent.execution"),
        )))
        generation = observations.get("validation_root_call", {})
        check(CHECKS[4], generation.get("type") == "GENERATION" and generation.get("model") == "validation-model",
              f"type {generation.get('type')}")
        tool = observations.get("validation_tool", {})
        check(CHECKS[5], tool.get("type") in ("TOOL", "SPAN"), f"type {tool.get('type')}")
        failed = observations.get("validation_failing_call", {})
        check(CHECKS[6], failed.get("level") == "ERROR" and "401 invalid" in str(failed.get("statusMessage")))

        record = get_db()[monitoring_config.RUNS].find_one({"organizationId": org_a, "executionId": execution}) or {}
        row = get_db().agent_executions.find_one({"requestId": execution, "name": "validation_root_call"}) or {}
        check(CHECKS[7], record.get("langfuseTraceId") == trace_id == row.get("langfuseTraceId")
              and execution in json.dumps(trace or {}))

        use(langfuse_config.LangfuseSettings(public, secret, base, 50, True))
        sampled: dict[str, bool] = {}
        for index in range(12):
            name = f"validation-sample-{run_id}-{index}"
            sampled[name] = traces.sampled_in(expected_trace(org_a, name), 50)
            execute(org_a, name, with_error=True)
        flush_langfuse()
        problems = []
        # The kept ones first: once they have all arrived, a dropped one would have too.
        for name, kept in sorted(sampled.items(), key=lambda item: not item[1]):
            got = fetch(expected_trace(org_a, name), complete if kept else lambda t: True,
                        patience=None if kept else 5)
            if kept and not complete(got):
                problems.append(f"{name} was kept but is incomplete")
            if not kept and names(got):
                problems.append(f"{name} was dropped but has observations")
        check(CHECKS[8], not problems and len(set(sampled.values())) == 2,
              "; ".join(problems) or f"{sum(sampled.values())} of {len(sampled)} kept")

        # A closed local port stands in for an outage; its keys are placeholders.
        use(langfuse_config.LangfuseSettings(f"pk-lf-down-{run_id}", "sk-lf-down", "http://127.0.0.1:9", 100, True))
        seconds, unchanged = execute(org_a, f"validation-down-{run_id}")
        stored = get_db().agent_executions.count_documents({"requestId": f"validation-down-{run_id}", "kind": "llm"})
        check(CHECKS[9], unchanged and stored == 3 and seconds < 30,
              f"{seconds:.1f}s, {stored} usage rows stored, errors unchanged: {unchanged}")

        use(real)
        recovered = f"validation-recovered-{run_id}"
        execute(org_a, recovered)
        flush_langfuse()
        check(CHECKS[10], complete(fetch(expected_trace(org_a, recovered), complete)),
              "traces made during the outage are not sent again")

        # The same execution reported again must stay one trace with one root.
        monitoring.start(execution, org_a, user_id="validation-user")
        monitoring.finish(execution, org_a)
        monitoring.flush(20)
        flush_langfuse()
        again = fetch(trace_id, complete)
        listed = api(f"/api/public/traces?userId=validation-user&limit=100")
        check(CHECKS[11], names(again).count("agent.execution") == 1 and listed.status_code == 200
              and sum(t.get("id") == trace_id for t in listed.json().get("data", [])) <= 1,
              f"{names(again).count('agent.execution')} root observation(s)")

        shared = f"validation-shared-{run_id}"
        use(real)
        execute(org_a, shared)
        execute(org_b, shared)
        flush_langfuse()
        first = fetch(expected_trace(org_a, shared), complete)
        second = fetch(expected_trace(org_b, shared), complete)
        check(CHECKS[12], complete(first) and complete(second)
              and expected_trace(org_a, shared) != expected_trace(org_b, shared)
              and org_b not in json.dumps(first) and org_a not in json.dumps(second))

        everything = json.dumps([trace, again, first, second])
        local = json.dumps(
            list(get_db().agent_executions.find({}, {"_id": 0}))
            + list(get_db()[monitoring_config.FAILURES].find({}, {"_id": 0})),
            default=str,
        )
        leaked = [f"#{i + 1} in {where}" for where, text in (("Langfuse", everything), ("MongoDB", local))
                  for i, canary in enumerate(CANARIES) if canary in text]
        check(CHECKS[13], trace is not None and not leaked, "leaked canaries: " + ", ".join(leaked) if leaked else "")
    except Exception as exc:  # the type and a redacted message only
        print(f"The validation stopped: {type(exc).__name__}: {safe(exc)}")
    finally:
        try:
            get_db().client.drop_database(database)
        except Exception:
            print("The throwaway database couldn't be dropped.")

    failed_checks = [name for name in CHECKS if not results.get(name, (False, ""))[0]]
    print(f"{len(CHECKS) - len(failed_checks)} of {len(CHECKS)} checks passed against {urlsplit(base).hostname}.")
    for name in failed_checks:
        if name not in results:
            print(f"  NOT RUN  {name}")
    return 1 if failed_checks else 0


if __name__ == "__main__":
    sys.exit(main())
