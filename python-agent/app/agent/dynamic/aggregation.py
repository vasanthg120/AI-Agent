"""Result aggregation (Phase 4.5), in code and with no model call.

Two inputs, per agent:

sources    what each lookup actually did, read from the tool loop. This is the
           evidence: the model can't change it.
findings   an optional block a sub-agent ends its reply with, one entry per
           figure or fact. This is model output, so each entry is graded against
           the sources:

  confirmed_in_source  the value appears in data that the named lookup returned
  tool_backed          that lookup returned data, but the value isn't in it
                       word for word (a calculation, for instance)
  unsupported          no lookup of the agent's returned data for it
  assumption           the agent called it one

"confirmed_in_source" shows the value was in the data. It does NOT show that the
value belongs to that subject; it is not a fact check.

Two findings about the same subject, metric and period are one duplicate when
they agree and a conflict when they don't. A conflict is only resolved when the
sources decide it (see _resolve). Otherwise both values are reported.
"""

import json
import re
from datetime import datetime

from app.agent.dynamic.dynamic_agent import DynamicAgent
from app.agent.graph import TOOL_NOT_RUN
from app.observability.guardrails import redact_secrets

DATA, UNAVAILABLE, FAILED, BLOCKED, PREVIEW, NOT_RUN = "data", "unavailable", "failed", "blocked", "preview", "not_run"

CONFIRMED, TOOL_BACKED, UNSUPPORTED, ASSUMPTION = "confirmed_in_source", "tool_backed", "unsupported", "assumption"
_RANK = {CONFIRMED: 2, TOOL_BACKED: 1, UNSUPPORTED: 0, ASSUMPTION: 0}

FINDINGS_ADDENDUM = """

If your reply states figures or facts, also add one findings block at the end (before any coordinator report):
<findings>[{"subject": "who or what", "metric": "what was measured", "value": "exactly as the lookup returned it", \
"period": "the period, or empty", "as_of": "the record's own date, or empty", "tool": "the lookup it came from, or \
empty", "kind": "fact"}]</findings>
Use "kind": "assumption" for anything you inferred. Never put a value in it that you don't have. At most 20 entries."""

_BLOCK = re.compile(r"\s*<findings>(.*?)</findings>", re.DOTALL)
_UNCLOSED = re.compile(r"\s*<findings>\s*\[(?:(?!<coordinator_report>).)*", re.DOTALL)
_MAX_FINDINGS = 20
_MAX_FIELD = 200
_MAX_SOURCE_TEXT = 50_000
_MAX_LISTED = 40
_MAX_SHOWN = 5

# How the tools say they had nothing to read. Only applied to a short reply, so
# a record that merely mentions these words isn't mistaken for an error.
_MAX_NOTICE_CHARS = 600
_UNAVAILABLE_NOTICE = re.compile(
    r"isn't connected|is not connected|hasn't connected|no crm is connected|is not configured|isn't configured"
    r"|needs to be reconnected|may need to be reconnected|no data source matches|no crm data sources exist"
    r"|no organization context|api request failed|graph request failed|crm request failed|^request failed"
    r"|integration_execute failed|rejected the saved|connection has a problem|actions haven't been loaded",
    re.IGNORECASE,
)
# How app.tools.registry reports a call that returned no data.
_FAILURE_PREFIXES = ("Tool '", "Unknown tool:", "Invalid input for '")
# Arguments that say which data source or app a lookup read. Never search text.
_SOURCE_KEYS = ("source", "provider", "app", "resource", "module")
_NUMBER = re.compile(r"-?\d[\d,]*(?:\.\d+)?")
_VALUE_NUMBER = re.compile(r"^([^\d-]*)(-?\d[\d,]*(?:\.\d+)?)(\D*)$")


# Its answer IS which things are or aren't connected.
_DESCRIBES_CONNECTIONS = ("integration_capabilities",)


def classify_output(output: str, tool: str = "") -> str:
    if output == TOOL_NOT_RUN:
        return NOT_RUN
    if output.startswith(_FAILURE_PREFIXES):
        return BLOCKED if "not permitted" in output[:200] else FAILED
    if output.startswith("PREVIEW"):
        return PREVIEW
    if tool not in _DESCRIBES_CONNECTIONS and len(output) <= _MAX_NOTICE_CHARS and _UNAVAILABLE_NOTICE.search(output):
        return UNAVAILABLE
    return DATA


def _clean(value: object, limit: int = _MAX_FIELD) -> str:
    return redact_secrets(" ".join(str(value).split()))[:limit]


def _source_label(arguments: object) -> str:
    try:
        parsed = json.loads(arguments or "{}")
    except (TypeError, json.JSONDecodeError):
        return ""
    if not isinstance(parsed, dict):
        return ""
    return _clean("/".join(str(parsed[k]) for k in _SOURCE_KEYS if isinstance(parsed.get(k), str)), 60)


def sources_from(messages: list, retrieved_at: float) -> list[dict]:
    """One entry per lookup in a finished tool loop. "text" stays in memory for
    grading findings and is never stored or sent anywhere."""
    calls = {m.get("call_id"): m for m in messages if m.get("type") == "function_call"}
    sources = []
    for message in messages:
        if message.get("type") != "function_call_output":
            continue
        call = calls.get(message.get("call_id"), {})
        output = str(message.get("output", ""))
        tool = str(call.get("name") or "")
        outcome = classify_output(output, tool)
        sources.append({
            "tool": tool,
            "source": _source_label(call.get("arguments")),
            "outcome": outcome,
            "retrieved_at": retrieved_at,
            "text": output[:_MAX_SOURCE_TEXT] if outcome == DATA else "",
        })
    return sources


def extract_findings(reply: str) -> tuple[str, list[dict]]:
    """(the reply without any findings block, the usable entries)."""
    reply = reply or ""
    entries: list = []
    for match in _BLOCK.finditer(reply):
        try:
            data = json.loads(match.group(1).strip())
        except json.JSONDecodeError:
            continue
        if isinstance(data, list):
            entries.extend(data)
    clean = _BLOCK.sub("", reply)
    clean = _UNCLOSED.sub("", clean).strip()  # cut off mid-block: never shown
    findings = []
    for raw in entries:
        if not isinstance(raw, dict):
            continue
        value = raw.get("value")
        if type(value) in (int, float):
            value = str(value)
        required = (raw.get("subject"), raw.get("metric"), value)
        if not all(isinstance(v, str) and v.strip() for v in required):
            continue
        findings.append({
            "subject": _clean(raw["subject"]), "metric": _clean(raw["metric"]), "value": _clean(value),
            **{k: _clean(raw[k]) if isinstance(raw.get(k), str) else "" for k in ("period", "as_of", "tool")},
            "kind": "assumption" if raw.get("kind") == "assumption" else "fact",
        })
    return clean, findings[:_MAX_FINDINGS]


def _number(text: str) -> float:
    return float(text.replace(",", ""))


def _value_key(value: str) -> tuple[str, object]:
    """(unit, number) for "USD 1,200.00" and the like; ("", text) otherwise."""
    match = _VALUE_NUMBER.match(value.strip())
    if match:
        unit = "".join((match.group(1) + match.group(3)).split()).casefold()
        return unit, _number(match.group(2))
    return "", " ".join(value.split()).casefold()


def _appears_in(value: str, text: str) -> bool:
    _, key = _value_key(value)
    if isinstance(key, float):
        # A one or two digit number would be found in almost any data.
        if len(re.sub(r"\D", "", value)) < 3:
            return False
        return any(_number(n) == key for n in _NUMBER.findall(text))
    return len(key) >= 4 and key in text.casefold()


def _grade(finding: dict, agent: DynamicAgent) -> dict:
    """The finding with its grade and the source that supports it."""
    matching = [s for s in agent.sources if s["outcome"] == DATA and s["tool"] == finding["tool"]]
    supporting = next((s for s in matching if _appears_in(finding["value"], s["text"])), None)
    if finding["kind"] == "assumption":
        grade = ASSUMPTION
    elif supporting is not None:
        grade = CONFIRMED
    elif matching:
        grade = TOOL_BACKED
    elif not finding["tool"] and any(status != "failed" for _, status, _ in agent.inputs):
        grade = TOOL_BACKED  # worked out from the tasks it waited for
    else:
        grade = UNSUPPORTED
    source = supporting or (matching[0] if matching else None)
    dated = bool(supporting and finding["as_of"] and finding["as_of"] in supporting["text"])
    return {
        **finding,
        "grade": grade,
        "source": source["source"] if source else "",
        "retrieved_at": source["retrieved_at"] if source else None,
        "date_in_source": dated,
        "task_id": agent.id,
        "agent": _clean(agent.name, 80),
    }


def _group_key(finding: dict) -> tuple:
    return tuple(" ".join(finding[k].split()).casefold() for k in ("subject", "metric", "period"))


def _distinct_values(group: list[dict]) -> list[list[dict]]:
    """Findings grouped by value. Units only separate two equal numbers when both
    state one and they differ."""
    values: list[tuple[str, object, list[dict]]] = []
    for finding in sorted(group, key=lambda f: not _value_key(f["value"])[0]):  # stated units first
        unit, key = _value_key(finding["value"])
        for index, (held_unit, held_key, members) in enumerate(values):
            if held_key == key and (not unit or not held_unit or unit == held_unit):
                members.append(finding)
                break
        else:
            values.append((unit, key, [finding]))
    return [members for _, _, members in values]


def _when(text: str) -> datetime | None:
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).replace(tzinfo=None)
    except ValueError:
        return None


def _resolve(values: list[list[dict]]) -> tuple[str | None, str]:
    """(the value to use, why), or (None, "") when the sources don't decide."""
    ranks = [max(_RANK[f["grade"]] for f in members) for members in values]
    if max(ranks) < _RANK[CONFIRMED]:
        return None, ""
    best = [members for members, rank in zip(values, ranks) if rank == _RANK[CONFIRMED]]
    if len(best) == 1:
        return best[0][0]["value"], "only this value appears in data a lookup returned"
    # Two values both in the data: only two dated records of ONE source can be ordered.
    confirmed = [[f for f in members if f["grade"] == CONFIRMED] for members in best]
    flat = [f for members in confirmed for f in members]
    if len({(f["tool"], f["source"]) for f in flat}) != 1 or not all(f["date_in_source"] and _when(f["as_of"]) for f in flat):
        return None, ""
    newest = [max(_when(f["as_of"]) for f in members) for members in confirmed]
    if newest.count(max(newest)) != 1:
        return None, ""
    return confirmed[newest.index(max(newest))][0]["value"], "the newer dated record from the same source"


def _compare(findings: list[dict]) -> tuple[list[dict], list[dict]]:
    groups: dict[tuple, list[dict]] = {}
    for finding in findings:
        groups.setdefault(_group_key(finding), []).append(finding)
    duplicates, conflicts = [], []
    for group in groups.values():
        values = _distinct_values(group)
        head = {k: group[0][k] for k in ("subject", "metric", "period")}
        if len(values) == 1:
            if len({f["task_id"] for f in group}) > 1:
                duplicates.append({**head, "value": values[0][0]["value"],
                                   "reported_by": list(dict.fromkeys(f["agent"] for f in group))})
            continue
        chosen, basis = _resolve(values)
        conflicts.append({
            **head, "resolved": chosen is not None, "chosen": chosen, "basis": basis,
            "values": [
                {k: f[k] for k in ("value", "agent", "grade", "tool", "source", "as_of")}
                for members in values for f in members
            ],
        })
    return duplicates, conflicts


def _walk(agent: DynamicAgent):
    yield agent
    for child in agent.children:
        yield from _walk(child)


def aggregate(root: DynamicAgent, unmet: list[dict]) -> dict:
    agents = list(_walk(root))
    # A failed task's claims are not findings.
    findings = [_grade(f, a) for a in agents if a.status in ("done", "partial") for f in a.findings]
    duplicates, conflicts = _compare(findings)
    return {
        "findings": findings,
        "duplicates": duplicates,
        "conflicts": conflicts,
        "sources": [
            {**{k: s[k] for k in ("tool", "source", "outcome", "retrieved_at")},
             "task_id": a.id, "agent": _clean(a.name, 80)}
            for a in agents for s in a.sources
        ],
        "approvals_pending": [
            {"task_id": a.id, "agent": _clean(a.name, 80), "tool": tool} for a in agents for tool in a.approvals_pending
        ],
        "unmet": unmet,
        # Why a specialist task was not run at all (from the registry and checks).
        "not_run": [
            {"agent": _clean(a.name, 80), "reason": _clean(a.error or "")}
            for a in agents if a.error_category == "specialist_unavailable"
        ],
    }


def counts(aggregation: dict) -> dict:
    return {
        "findings": len(aggregation["findings"]),
        "duplicates": len(aggregation["duplicates"]),
        "conflicts": len(aggregation["conflicts"]),
        "unresolved_conflicts": sum(not c["resolved"] for c in aggregation["conflicts"]),
        "approvals_pending": len(aggregation["approvals_pending"]),
        "unavailable": len(aggregation["unmet"]),
    }


def _label(finding: dict) -> str:
    return " ".join(p for p in (finding["subject"], finding["metric"], f"({finding['period']})" if finding["period"] else "") if p)


def _origin(item: dict) -> str:
    if not item["tool"]:
        return "no lookup"
    return f"{item['tool']} [{item['source']}]" if item["source"] else item["tool"]


def for_synthesis(aggregation: dict) -> str:
    """The structured part of what the synthesis model is given. Empty when
    there is nothing to add."""
    lines: list[str] = []
    if aggregation["findings"]:
        lines.append(
            "Findings, graded by the coordinator against what the lookups returned (confirmed_in_source: the value "
            "is in that data, which doesn't prove it belongs to that subject). Name the source of key figures."
        )
        for finding in aggregation["findings"][:_MAX_LISTED]:
            dated = f", dated {finding['as_of']}" if finding["as_of"] else ""
            lines.append(
                f"- {_label(finding)}: {finding['value']} [{finding['grade']}; source: {_origin(finding)}{dated}]"
            )
    if aggregation["duplicates"]:
        lines.append("Reported by several tasks; state each once and don't add them together:")
        lines.extend(f"- {_label(d)}: {d['value']}" for d in aggregation["duplicates"][:_MAX_LISTED])
    for conflict in aggregation["conflicts"][:_MAX_LISTED]:
        if conflict["resolved"]:
            lines.append(f"Conflict on {_label(conflict)}: use {conflict['chosen']} ({conflict['basis']}), and say they differed.")
        else:
            options = "; ".join(f"{v['value']} from {_origin(v)}" for v in conflict["values"])
            lines.append(f"Unresolved conflict on {_label(conflict)}: {options}. Give both with their sources; don't pick one.")
    if aggregation["approvals_pending"]:
        names = ", ".join(sorted({p["tool"] for p in aggregation["approvals_pending"]}))
        lines.append(f"Only previewed with {names}: NOTHING was created, changed or sent. It needs the user's approval.")
    if aggregation["unmet"]:
        lines.append("Not available, so say so plainly and don't estimate:")
        lines.extend(f"- {u['name']}: {u['reason']}" for u in aggregation["unmet"])
    return "\n".join(lines)


def disclosure(aggregation: dict | None) -> list[str]:
    """Lines added to the reply by code, whatever the synthesis model wrote."""
    if not aggregation:
        return []
    lines = []
    if aggregation["unmet"]:
        lines.append(
            "**Not available:** "
            + "; ".join(f"{u['name']} ({u['reason']})" for u in aggregation["unmet"][:_MAX_SHOWN])
        )
    for item in aggregation["not_run"][:_MAX_SHOWN]:
        lines.append(f"**Not run:** {item['reason']}")
    if aggregation["approvals_pending"]:
        who = ", ".join(dict.fromkeys(p["agent"] for p in aggregation["approvals_pending"]))
        lines.append(f"**Needs your approval, nothing was changed:** only a preview was prepared ({who})")
    unresolved = [c for c in aggregation["conflicts"] if not c["resolved"]]
    for conflict in unresolved[:_MAX_SHOWN]:
        options = " vs ".join(dict.fromkeys(f"{v['value']} ({_origin(v)})" for v in conflict["values"]))
        lines.append(f"**Sources disagree** on {_label(conflict)}: {options}")
    if len(unresolved) > _MAX_SHOWN:
        lines.append(f"**Sources disagree** on {len(unresolved) - _MAX_SHOWN} more figures")
    return lines
