"""Hard spending limits for one delegated execution (Phase 2.9).

One SpendLedger exists per delegated request, keyed by its request_id, which is
also its billing reference. Every Anthropic call made for that request goes
through metered() (see app.agent.anthropic_client):

  before the call   the call's WORST CASE (an upper bound on input tokens plus
                    its max_tokens of output) is held against every limit, under
                    one lock. If it can't fit, the call is never made.
  after the call    the hold is replaced by the usage the provider reported, and
                    the rest is freed.

Because spent + held never exceeds a limit and a call can't use more than its
hold, parallel sub-agents can't take the request past a limit between them.

A request with no ledger (normal chat, the feature switched off) is not
affected: metered() then does nothing at all.

What the guarantee rests on:

* Cost is app.observability.cost's estimate. It is only as accurate as those
  rates; the provider's invoice is not consulted.
* Input is bounded by the request's size in bytes: every token covers at least
  one byte. This over-holds several times over, which only matters while a call
  is in flight.
* The SDK's own transport retries are switched off for a metered call, so every
  attempt is one this ledger allowed and counted. A request that failed with an
  HTTP error status isn't billed by the provider; one that timed out or lost its
  connection may have been, so its whole hold stays counted, also when a later
  attempt succeeds.
* A call made before the ledger exists (request classification) can't be refused
  in advance. It is added afterwards (adopt_prior_call) and uses up the limits.
* One process. A request's agents are threads of the process that serves it.

Part of each limit is held back for the final answer (synthesis, reflection and
suggestions), so sub-agents can't spend the money needed to report their own
results.

Deadline and cancellation stop NEW planner, sub-agent and reviewer calls. They
don't interrupt a call already in flight.
"""

import json
import logging
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass

import anthropic

from app.agent.dynamic.usage_limiter import BudgetExhaustedError, DeadlineExceededError
from app.observability.cost import estimate_cost

logger = logging.getLogger(__name__)

CLASSIFIER, PLANNER, AGENT, REVIEWER, FINAL = "classifier", "planner", "agent", "reviewer", "final"
PHASES = (CLASSIFIER, PLANNER, AGENT, REVIEWER, FINAL)

# Added to the byte bound for what the provider adds itself: the tool-use
# preamble and per-message framing.
_PROMPT_OVERHEAD_TOKENS = 1024
_PER_MESSAGE_OVERHEAD_TOKENS = 8
_USAGE_KEYS = ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
_EPSILON = 1e-9
_WAIT_SLICE_SECONDS = 0.2


def input_token_bound(system: object, tools: object, messages: object) -> int:
    """No fewer tokens than the request can contain."""
    payload = json.dumps([system, tools, messages], ensure_ascii=False, default=str)
    count = len(messages) if isinstance(messages, list) else 1
    return len(payload.encode("utf-8", "replace")) + _PROMPT_OVERHEAD_TOKENS + _PER_MESSAGE_OVERHEAD_TOKENS * count


def worst_case_cost(model: str, input_bound: int, max_output_tokens: int) -> float:
    """The most this call can cost at the estimator's rates: every input token
    at the dearer of the plain and the cache-write rate."""
    plain = estimate_cost(input_bound, max_output_tokens, "anthropic", model) or 0.0
    cached = estimate_cost(0, max_output_tokens, "anthropic", model, cache_creation_input_tokens=input_bound) or 0.0
    return max(plain, cached)


def phase_for(agent_instance_id: str | None) -> str:
    """The phase of a planner-loop call (app.agent.anthropic_client.call).
    Synthesis has no agent id, and reflection's corrective round has its own
    "dyn-review-" one: both write the final answer."""
    if agent_instance_id and not agent_instance_id.startswith("dyn-review-"):
        return AGENT
    return FINAL


@dataclass
class Hold:
    phase: str
    agent_id: str | None
    model: str
    tokens: int
    cost: float
    started_at: float  # time.time()
    retries: int = 0
    # Earlier attempts the provider may have billed. Each stays held in full.
    unconfirmed: int = 0


class SpendLedger:
    """Shared by every thread working on one request. Thread-safe."""

    def __init__(
        self,
        request_id: str,
        *,
        max_cost_usd: float,
        max_tokens: int,
        max_model_calls: int,
        max_cost_per_agent_usd: float | None = None,
        final_reserve_fraction: float = 0.0,
        deadline: float | None = None,  # a time.monotonic() value
        cancel_event=None,
        prior_usage=None,  # () -> (tokens, cost_usd) already recorded for this request
    ):
        self.request_id = request_id
        self.max_cost_usd = max(float(max_cost_usd), 0.0)
        self.max_tokens = max(int(max_tokens), 0)
        self.max_model_calls = max(int(max_model_calls), 0)
        self.max_cost_per_agent_usd = max_cost_per_agent_usd
        self.final_reserve_fraction = min(max(final_reserve_fraction, 0.0), 0.9)
        # One call is kept for synthesis, unless there are too few to spare it.
        self.final_reserve_calls = 1 if self.final_reserve_fraction > 0 and self.max_model_calls >= 3 else 0
        self.deadline = deadline
        self.cancel_event = cancel_event
        self.on_change = None  # () -> None, called after a call is recorded
        self.started_at = time.time()
        self._started_monotonic = time.monotonic()
        self._prior_usage = prior_usage
        self._seeded = prior_usage is None
        self._condition = threading.Condition()
        self._notify_lock = threading.Lock()
        self.spent_cost = 0.0
        self.spent_tokens = 0
        self.prior_cost = 0.0
        self.prior_tokens = 0
        self.model_calls = 0
        self._held_cost = 0.0
        self._held_tokens = 0
        self._agent_spent: dict[str, float] = {}
        self._agent_held: dict[str, float] = {}
        self._uncapped_agents: set[str] = set()
        self.records: list[dict] = []
        self.denials: list[dict] = []

    # --- limits -----------------------------------------------------------

    def exempt_from_agent_cap(self, agent_id: str) -> None:
        """The request's root is the parent execution, not a child agent."""
        with self._condition:
            self._uncapped_agents.add(agent_id)

    def _ceilings(self, phase: str) -> tuple[float, int, int]:
        if phase == FINAL:
            return self.max_cost_usd, self.max_tokens, self.max_model_calls
        share = 1.0 - self.final_reserve_fraction
        return self.max_cost_usd * share, int(self.max_tokens * share), self.max_model_calls - self.final_reserve_calls

    def _agent_cap(self, phase: str, agent_id: str | None) -> float | None:
        if phase == FINAL or not agent_id or agent_id in self._uncapped_agents:
            return None
        return self.max_cost_per_agent_usd

    def _blocker(self, phase: str, agent_id: str | None, tokens: int, cost: float, *, with_holds: bool) -> str | None:
        max_cost, max_tokens, _ = self._ceilings(phase)
        held_cost, held_tokens = (self._held_cost, self._held_tokens) if with_holds else (0.0, 0)
        if self.spent_cost + held_cost + cost > max_cost + _EPSILON:
            return "cost"
        if self.spent_tokens + held_tokens + tokens > max_tokens:
            return "tokens"
        cap = self._agent_cap(phase, agent_id)
        if cap is not None:
            held = self._agent_held.get(agent_id, 0.0) if with_holds else 0.0
            if self._agent_spent.get(agent_id, 0.0) + held + cost > cap + _EPSILON:
                return "agent_cost"
        return None

    def _check_time(self, phase: str) -> None:
        if phase != FINAL and self.deadline is not None and time.monotonic() > self.deadline:
            raise DeadlineExceededError("request-wide execution deadline reached")

    def _take_call(self, phase: str, agent_id: str | None) -> None:
        if self.model_calls >= self._ceilings(phase)[2]:
            self._deny(phase, agent_id, "model_calls")
        self.model_calls += 1

    def _deny(self, phase: str, agent_id: str | None, limit: str):
        self.denials.append({"phase": phase, "agentId": agent_id, "limit": limit, "at": time.time()})
        logger.warning(
            "Spending limit refused a model call: request_id=%s phase=%s agent_id=%s limit=%s",
            self.request_id, phase, agent_id, limit,
        )
        raise BudgetExhaustedError(f"request-wide spending limit reached ({limit})")

    def _seed(self) -> None:
        """Counts what the request spent before delegation (classification)."""
        if self._seeded:
            return
        self._seeded = True
        tokens, cost = self._prior_usage()
        self.prior_tokens, self.prior_cost = tokens, cost
        self.spent_tokens += tokens
        self.spent_cost += cost

    def adopt_prior_call(self, model: str, usage: dict, *, started_at: float, completed_at: float) -> None:
        """Adds the request's classification call, made before this ledger
        existed, from the usage the provider reported for it. It is already
        spent, so it is counted even if it passes a limit. Call before the
        first authorize(); it replaces the look-up of recorded usage."""
        reported = {key: int(usage.get(key) or 0) for key in _USAGE_KEYS}
        tokens = sum(reported.values())
        cost = estimate_cost(
            reported["input_tokens"], reported["output_tokens"], "anthropic", model,
            reported["cache_creation_input_tokens"], reported["cache_read_input_tokens"],
        ) or 0.0
        with self._condition:
            self._seeded = True
            self.model_calls += 1
            self.spent_cost += cost
            self.spent_tokens += tokens
            self.records.append(self._record(
                phase=CLASSIFIER, agent_id=None, model=model, reported=reported, tokens=tokens, cost=cost,
                outcome="reported", retries=0, unconfirmed=0, unconfirmed_cost=0.0,
                started_at=started_at, completed_at=completed_at,
            ))

    def delegated_records(self) -> list[dict]:
        """The calls made under the limits, without the classification every
        chat turn makes. Whether a run delegated at all is judged on these."""
        with self._condition:
            return [r for r in self.records if r["phase"] != CLASSIFIER]

    def _record(
        self, *, phase, agent_id, model, reported, tokens, cost, outcome, retries, unconfirmed, unconfirmed_cost,
        started_at, completed_at,
    ) -> dict:
        """One row of `records`. Called with the lock held, after the totals."""
        return {
            "phase": phase,
            "agentId": agent_id,
            "provider": "anthropic",
            "model": model,
            "inputTokens": reported["input_tokens"],
            "outputTokens": reported["output_tokens"],
            "cacheCreationInputTokens": reported["cache_creation_input_tokens"],
            "cacheReadInputTokens": reported["cache_read_input_tokens"],
            "countedTokens": tokens,
            "costUsd": cost,
            # True: some of the figure is a hold, not something the provider said.
            "costIsUpperBound": outcome == "unknown" or unconfirmed > 0,
            "outcome": outcome,
            "retries": retries,
            "unconfirmedAttempts": unconfirmed,
            "unconfirmedCostUsd": unconfirmed_cost,
            "startedAt": started_at,
            "completedAt": completed_at,
            "latencyMs": round((completed_at - started_at) * 1000),
            "budgetRemainingUsd": max(self.max_cost_usd - self.spent_cost, 0.0),
        }

    # --- the call lifecycle -----------------------------------------------

    def authorize(self, phase: str, agent_id: str | None, model: str, input_bound: int, max_output_tokens: int) -> Hold:
        """Holds one call's worst case, or raises before the call is made. When
        only other in-flight calls stand in the way, waits for them to free what
        they held (a finished call almost always uses far less)."""
        try:
            return self._authorize(phase, agent_id, model, input_bound, max_output_tokens)
        except BudgetExhaustedError:
            self._notify()  # outside the lock: the refusal is progress worth showing
            raise

    def _authorize(self, phase: str, agent_id: str | None, model: str, input_bound: int, max_output_tokens: int) -> Hold:
        tokens = input_bound + max_output_tokens
        cost = worst_case_cost(model, input_bound, max_output_tokens)
        with self._condition:
            self._seed()
            while True:
                self._check_time(phase)
                limit = self._blocker(phase, agent_id, tokens, cost, with_holds=False)
                if limit is not None:
                    self._deny(phase, agent_id, limit)
                limit = self._blocker(phase, agent_id, tokens, cost, with_holds=True)
                if limit is None:
                    break
                if self.cancel_event is not None and self.cancel_event.is_set():
                    self._deny(phase, agent_id, limit)
                # A thread waits holding nothing, so waiters can't deadlock.
                self._condition.wait(_WAIT_SLICE_SECONDS)
            self._take_call(phase, agent_id)
            self._add_held(agent_id, tokens, cost)
            return Hold(phase, agent_id, model, tokens, cost, time.time())

    def authorize_retry(self, hold: Hold, *, may_have_been_billed: bool = False) -> None:
        """Before repeating a call whose hold is still in place. When the failed
        attempt may have been billed, its hold stays counted and the new attempt
        needs room for a second one."""
        try:
            with self._condition:
                self._check_time(hold.phase)
                if may_have_been_billed:
                    self._check_room_for_another(hold)
                self._take_call(hold.phase, hold.agent_id)
                if may_have_been_billed:
                    self._add_held(hold.agent_id, hold.tokens, hold.cost)
                    hold.unconfirmed += 1
                hold.retries += 1
        except BudgetExhaustedError:
            self._notify()
            raise

    def _check_room_for_another(self, hold: Hold) -> None:
        # Doesn't wait: two callers waiting while holding could block each other.
        if self._blocker(hold.phase, hold.agent_id, hold.tokens, hold.cost, with_holds=True) is None:
            return
        # What this call already holds stays counted. If another attempt doesn't
        # fit beside that even with nothing else in flight, the limit is reached.
        attempts = hold.unconfirmed + 2
        limit = self._blocker(
            hold.phase, hold.agent_id, hold.tokens * attempts, hold.cost * attempts, with_holds=False
        )
        if limit is not None:
            self._deny(hold.phase, hold.agent_id, limit)
        # Only other calls in flight are in the way, so the request isn't marked
        # as out of budget.
        raise BudgetExhaustedError("no room for a retry while other calls are in flight")

    def _add_held(self, agent_id: str | None, tokens: int, cost: float) -> None:
        """Adds to what is held, or frees it when negative. Lock held."""
        self._held_cost = max(self._held_cost + cost, 0.0)
        self._held_tokens = max(self._held_tokens + tokens, 0)
        if agent_id:
            self._agent_held[agent_id] = max(self._agent_held.get(agent_id, 0.0) + cost, 0.0)

    def commit(self, hold: Hold, usage: dict | None, *, outcome: str) -> None:
        """Replaces a hold with what the call used. `outcome`:
        "reported"  `usage` is the provider's own figure
        "rejected"  the provider refused the request, so nothing was used
        "unknown"   it may have used anything up to the hold, which is counted
        """
        usage = usage or {}
        reported = {key: int(usage.get(key) or 0) for key in _USAGE_KEYS}
        if outcome == "reported":
            tokens = sum(reported.values())
            cost = estimate_cost(
                reported["input_tokens"], reported["output_tokens"], "anthropic", hold.model,
                reported["cache_creation_input_tokens"], reported["cache_read_input_tokens"],
            ) or 0.0
        elif outcome == "rejected":
            tokens, cost = 0, 0.0
        else:
            tokens, cost = hold.tokens, hold.cost
        completed_at = time.time()
        with self._condition:
            attempts = 1 + hold.unconfirmed
            self._add_held(hold.agent_id, -hold.tokens * attempts, -hold.cost * attempts)
            unconfirmed_cost = hold.cost * hold.unconfirmed
            tokens += hold.tokens * hold.unconfirmed
            cost += unconfirmed_cost
            if hold.agent_id:
                self._agent_spent[hold.agent_id] = self._agent_spent.get(hold.agent_id, 0.0) + cost
            self.spent_cost += cost
            self.spent_tokens += tokens
            self.records.append(self._record(
                phase=hold.phase, agent_id=hold.agent_id, model=hold.model, reported=reported, tokens=tokens,
                cost=cost, outcome=outcome, retries=hold.retries, unconfirmed=hold.unconfirmed,
                unconfirmed_cost=unconfirmed_cost, started_at=hold.started_at, completed_at=completed_at,
            ))
            self._condition.notify_all()
        self._notify()

    def _notify(self) -> None:
        if self.on_change is None:
            return
        try:
            # One at a time: each report is built and sent before the next, so
            # an older figure can't arrive after a newer one.
            with self._notify_lock:
                self.on_change()
        except Exception:  # reporting progress must never break a model call
            logger.exception("Budget progress callback failed: request_id=%s", self.request_id)

    # --- reading ----------------------------------------------------------

    def exhausted(self) -> bool:
        """True once planner, sub-agent and reviewer work has nothing left, or a
        shared limit already refused one of their calls."""
        with self._condition:
            max_cost, max_tokens, max_calls = self._ceilings(AGENT)
            if any(d["phase"] != FINAL and d["limit"] != "agent_cost" for d in self.denials):
                return True
            if self.model_calls >= max_calls:
                return True
            return bool(self.records or self.prior_tokens) and (
                self.spent_cost >= max_cost or self.spent_tokens >= max_tokens
            )

    def agent_usage(self, agent_id: str) -> dict:
        with self._condition:
            rows = [r for r in self.records if r["agentId"] == agent_id]
        return {
            "modelCalls": len(rows),
            "inputTokens": sum(r["inputTokens"] for r in rows),
            "outputTokens": sum(r["outputTokens"] for r in rows),
            "costUsd": sum(r["costUsd"] for r in rows),
        }

    def snapshot(self) -> dict:
        """Internal figures, provider cost included. Never sent to a browser."""
        with self._condition:
            by_phase = {}
            for phase in PHASES:
                rows = [r for r in self.records if r["phase"] == phase]
                by_phase[phase] = {
                    "modelCalls": len(rows),
                    "retries": sum(r["retries"] for r in rows),
                    "inputTokens": sum(r["inputTokens"] for r in rows),
                    "outputTokens": sum(r["outputTokens"] for r in rows),
                    "cacheCreationInputTokens": sum(r["cacheCreationInputTokens"] for r in rows),
                    "cacheReadInputTokens": sum(r["cacheReadInputTokens"] for r in rows),
                    "costUsd": sum(r["costUsd"] for r in rows),
                    "latencyMs": sum(r["latencyMs"] for r in rows),
                }
            return {
                "limits": {
                    "maxCostUsd": self.max_cost_usd,
                    "maxTokens": self.max_tokens,
                    "maxModelCalls": self.max_model_calls,
                    "maxCostPerAgentUsd": self.max_cost_per_agent_usd,
                    "finalAnswerReserveFraction": self.final_reserve_fraction,
                },
                "spentCostUsd": self.spent_cost,
                "spentTokens": self.spent_tokens,
                "priorCostUsd": self.prior_cost,
                "priorTokens": self.prior_tokens,
                "remainingCostUsd": max(self.max_cost_usd - self.spent_cost, 0.0),
                "remainingTokens": max(self.max_tokens - self.spent_tokens, 0),
                "heldCostUsd": self._held_cost,
                "modelCalls": self.model_calls,
                "costUpperBoundCalls": sum(r["costIsUpperBound"] for r in self.records),
                "byPhase": by_phase,
                "deniedCalls": len(self.denials),
                "exceededLimits": sorted({d["limit"] for d in self.denials}),
                "durationMs": round((time.monotonic() - self._started_monotonic) * 1000),
            }

    def public_progress(self) -> dict:
        """What the user may see. No money: provider cost and margin are
        admin-only in this platform (see backend/src/billing), so the budget is
        shown only as a share of the nearest limit, with token and call counts."""
        snap = self.snapshot()
        limits = snap["limits"]
        ratios = [
            used / ceiling if ceiling else 1.0
            for used, ceiling in (
                (snap["spentCostUsd"], limits["maxCostUsd"]),
                (snap["spentTokens"], limits["maxTokens"]),
                (snap["modelCalls"], limits["maxModelCalls"]),
            )
        ]
        return {
            "percent_used": min(int(round(max(ratios) * 100)), 100),
            "tokens_used": snap["spentTokens"],
            "token_limit": limits["maxTokens"],
            "model_calls": snap["modelCalls"],
            "model_call_limit": limits["maxModelCalls"],
            # Cache reads and writes are input too, so in + out matches what the
            # provider reported. priorTokens is only set for a ledger opened
            # without the classification call's own usage.
            "input_tokens": snap["priorTokens"] + sum(
                p["inputTokens"] + p["cacheCreationInputTokens"] + p["cacheReadInputTokens"]
                for p in snap["byPhase"].values()
            ),
            "output_tokens": sum(p["outputTokens"] for p in snap["byPhase"].values()),
            "elapsed_ms": snap["durationMs"],
            "exceeded": snap["deniedCalls"] > 0,
        }


def for_limits(
    request_id: str, resolved, *, deadline: float | None = None, cancel_event=None, max_cost_usd: float | None = None,
) -> SpendLedger:
    """A ledger for one request under its organization's resolved limits
    (app.agent.dynamic.org_limits). `max_cost_usd` can only lower the cost
    limit: it is what the wallet reservation covers."""
    from app.agent.dynamic import limits, usage_tracker

    cost_limit = resolved.max_cost_usd if max_cost_usd is None else min(resolved.max_cost_usd, max_cost_usd)
    return SpendLedger(
        request_id,
        max_cost_usd=cost_limit,
        max_tokens=resolved.max_tokens,
        max_model_calls=resolved.max_model_calls,
        max_cost_per_agent_usd=resolved.max_cost_per_agent_usd,
        final_reserve_fraction=limits.FINAL_ANSWER_RESERVE_PCT / 100,
        deadline=deadline if deadline is not None else time.monotonic() + resolved.max_execution_seconds,
        cancel_event=cancel_event,
        prior_usage=lambda: usage_tracker.current_usage(request_id),
    )


# --- the registry ---------------------------------------------------------

_ledgers: dict[str, SpendLedger] = {}
_registry_lock = threading.Lock()
_scope = threading.local()


def get(request_id: str) -> SpendLedger | None:
    if not request_id:
        return None
    with _registry_lock:
        return _ledgers.get(request_id)


@contextmanager
def execution(request_id: str, factory):
    """The request's ledger for the duration of the block: the one already open,
    else factory()'s, which is closed on leaving. None without a request_id."""
    if not request_id:
        yield None
        return
    with _registry_lock:
        ledger = _ledgers.get(request_id)
        owner = ledger is None
        if owner:
            ledger = _ledgers[request_id] = factory()
    try:
        yield ledger
    finally:
        if owner:
            with _registry_lock:
                _ledgers.pop(request_id, None)


@contextmanager
def agent_scope(agent_id: str):
    """Names the agent a planning call on this thread is made for."""
    previous = getattr(_scope, "agent_id", None)
    _scope.agent_id = agent_id
    try:
        yield
    finally:
        _scope.agent_id = previous


class Meter:
    """What a metered call site reports to. Inert when there is no ledger."""

    def __init__(self, ledger: SpendLedger | None = None, hold: Hold | None = None):
        self._ledger, self._hold = ledger, hold
        self.usage: dict | None = None
        self._unknown = False
        self._refused_after_rejection = False

    @property
    def active(self) -> bool:
        return self._ledger is not None

    @staticmethod
    def _refused_by_provider(error: BaseException | None) -> bool:
        # An HTTP error status means the request was refused. An error inside a
        # successful stream, a timeout or a dropped connection may have been billed.
        return isinstance(error, anthropic.APIStatusError) and error.status_code >= 400

    def retry(self, failed_with: BaseException | None = None) -> None:
        """Before another attempt, given what the last one raised. Raises when
        the limits don't allow it."""
        if self._ledger is None:
            return
        maybe_billed = failed_with is not None and not self._refused_by_provider(failed_with)
        try:
            self._ledger.authorize_retry(self._hold, may_have_been_billed=maybe_billed)
        except (BudgetExhaustedError, DeadlineExceededError):
            self._refused_after_rejection = failed_with is not None and not maybe_billed
            raise

    def record(self, usage: dict) -> None:
        self.usage = usage

    def cut_short(self) -> None:
        """The call was abandoned mid-reply, so its full usage will never be known."""
        self._unknown = True

    def outcome(self, error: BaseException | None) -> str:
        if self._unknown:
            return "unknown"
        if self.usage and "input_tokens" in self.usage:
            return "reported"
        if self._refused_after_rejection or self._refused_by_provider(error):
            return "rejected"
        return "unknown"


@contextmanager
def metered(
    request_id: str,
    *,
    phase: str,
    model: str,
    max_output_tokens: int,
    system: object = None,
    tools: object = None,
    messages: object = None,
    agent_id: str | None = None,
):
    """Wraps one model call. Raises BudgetExhaustedError or
    DeadlineExceededError, before anything is sent, if it isn't allowed."""
    ledger = get(request_id)
    if ledger is None:
        yield Meter()
        return
    agent_id = agent_id or getattr(_scope, "agent_id", None)
    hold = ledger.authorize(phase, agent_id, model, input_token_bound(system, tools, messages), max_output_tokens)
    meter = Meter(ledger, hold)
    error: BaseException | None = None
    try:
        yield meter
    except BaseException as exc:
        error = exc
        raise
    finally:
        ledger.commit(hold, meter.usage, outcome=meter.outcome(error))
