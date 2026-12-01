"""Approximate USD PROVIDER cost from token usage: what Anthropic or Groq
charges this platform. It is not the customer's price. Credits are computed by
the NestJS backend from its ProviderPricing rows plus margin (see
backend/src/billing/reservation.service.ts). Pricing is env-overridable since
list prices change over time — treat these figures as estimates, not the
provider's invoice.

Provider-aware AND model-aware: Claude Opus/Sonnet/Haiku have materially
different per-token prices, so applying one flat Anthropic rate to every
model (the old behavior of this file) silently over- or under-counts cost
whenever more than one Claude model is in use (see
app.config.settings.anthropic_model vs anthropic_routing_model — this app
already calls two different model tiers).

A model listed in _VERIFIED_MODEL_RATES is priced exactly. Any other model
falls back to its family, matched by substring ("opus"/"sonnet"/"haiku"), and
an unrecognised Claude model to the Sonnet rates. That fallback is a guess, and
is logged once per model.

ONE EXCEPTION, on purpose: settlement_fallback_cost() below. The backend also
uses the stored estimate to charge a customer when no ProviderPricing row
matches, so that figure keeps its earlier rate until the business approves
changing it.

Anthropic also prices prompt-cache writes/reads differently from a plain
input token (see anthropic_client.py's `cache_control: {"type": "ephemeral"}`
usage) — a cache write is charged at a documented multiple of the base input
rate, a cache read at a smaller fraction of it. These multipliers are the
stable part of Anthropic's pricing convention even as base rates change
across model generations, so they're modeled as multipliers on each family's
own input rate rather than separate absolute prices to keep in sync.
"""

import logging
import os
import re
from functools import lru_cache

logger = logging.getLogger(__name__)


def _rate(env_var: str, default: float) -> float:
    return float(os.environ.get(env_var, default))


# (input $/MTok, output $/MTok) by exact model id, without its -YYYYMMDD
# snapshot suffix. Checked against
# https://platform.claude.com/docs/en/about-claude/pricing on 2026-11-30:
# standard global API pricing, not batch and not US-only inference (1.1x).
_VERIFIED_MODEL_RATES: dict[str, tuple[float, float]] = {
    "claude-sonnet-4-6": (3.0, 15.0),
    "claude-haiku-4-5": (1.0, 5.0),
}

# For any other model, by family substring. Sonnet last: it is also the default
# for an unrecognised Claude model, matching this file's earlier behaviour.
_FAMILY_DEFAULT_RATES: dict[str, tuple[float, float]] = {
    "opus": (15.0, 75.0),
    "haiku": (1.0, 5.0),
    "sonnet": (3.0, 15.0),
}

# NOT a provider price. The rate the customer-charge fallback has always used
# where it differs from the real one. Changing it changes what customers pay
# wherever no ProviderPricing row matches, which needs business approval; once
# approved, delete the entry.
_UNAPPROVED_CHARGE_RATES: dict[str, tuple[float, float]] = {"haiku": (0.80, 4.0)}

_SNAPSHOT_SUFFIX = re.compile(r"-\d{8}$")

# Documented Anthropic prompt-caching multipliers, applied to the resolved
# model family's own input rate (NOT a separate absolute price table).
_CACHE_WRITE_MULTIPLIER = _rate("ANTHROPIC_CACHE_WRITE_MULTIPLIER", 1.25)
_CACHE_READ_MULTIPLIER = _rate("ANTHROPIC_CACHE_READ_MULTIPLIER", 0.10)

# Groq's Llama-3.3-70B list pricing as of this app's default groq_model (see
# app.config.settings.groq_model) — override if a different model is
# configured, since Groq's per-model rates vary more than a single constant.
_GROQ_RATES = (
    _rate("GROQ_INPUT_COST_PER_MTOK", 0.59),
    _rate("GROQ_OUTPUT_COST_PER_MTOK", 0.79),
)


def _family(model_lower: str) -> str:
    return next((name for name in _FAMILY_DEFAULT_RATES if name in model_lower), "sonnet")


def _env_override(family: str, rates: tuple[float, float]) -> tuple[float, float]:
    """An ANTHROPIC_<FAMILY>_..._COST_PER_MTOK variable covers its whole family."""
    prefix = f"ANTHROPIC_{family.upper()}_"
    return _rate(f"{prefix}INPUT_COST_PER_MTOK", rates[0]), _rate(f"{prefix}OUTPUT_COST_PER_MTOK", rates[1])


def _verified_rates(model_lower: str) -> tuple[float, float] | None:
    return _VERIFIED_MODEL_RATES.get(_SNAPSHOT_SUFFIX.sub("", model_lower))


def has_verified_price(model: str) -> bool:
    """True only for a model priced from its own published rates: no family
    guess, and no environment variable replacing them."""
    lower = model.lower()
    verified = _verified_rates(lower)
    return verified is not None and _env_override(_family(lower), verified) == verified


@lru_cache(maxsize=64)
def _warn_unverified(model: str) -> None:
    logger.warning(
        "No verified price for Anthropic model %r: its cost is estimated from the %s family rates.",
        model, _family(model.lower()),
    )


def _anthropic_rates(model: str) -> tuple[float, float]:
    lower = model.lower()
    family = _family(lower)
    verified = _verified_rates(lower)
    if verified is None and model:
        _warn_unverified(model)
    return _env_override(family, verified or _FAMILY_DEFAULT_RATES[family])


def _anthropic_cost(
    rates: tuple[float, float], input_tokens: int, output_tokens: int, cache_creation: int, cache_read: int
) -> float:
    input_rate, output_rate = rates
    cost = (input_tokens / 1_000_000) * input_rate + (output_tokens / 1_000_000) * output_rate
    if cache_creation:
        cost += (cache_creation / 1_000_000) * (input_rate * _CACHE_WRITE_MULTIPLIER)
    if cache_read:
        cost += (cache_read / 1_000_000) * (input_rate * _CACHE_READ_MULTIPLIER)
    return cost


def settlement_fallback_cost(
    input_tokens: int,
    output_tokens: int,
    provider: str = "anthropic",
    model: str = "",
    cache_creation_input_tokens: int = 0,
    cache_read_input_tokens: int = 0,
) -> float | None:
    """The cost basis the backend charges from when no ProviderPricing row
    matches. None when it is simply the provider cost; see
    _UNAPPROVED_CHARGE_RATES for the exception."""
    if provider != "anthropic":
        return None
    family = _family(model.lower())
    legacy = _UNAPPROVED_CHARGE_RATES.get(family)
    if legacy is None:
        return None
    return _anthropic_cost(
        _env_override(family, legacy), input_tokens, output_tokens, cache_creation_input_tokens,
        cache_read_input_tokens,
    )


def estimate_cost(
    input_tokens: int,
    output_tokens: int,
    provider: str = "anthropic",
    model: str = "",
    cache_creation_input_tokens: int = 0,
    cache_read_input_tokens: int = 0,
) -> float | None:
    """Returns None (shown as "—" in the UI) for an unrecognized provider —
    a fabricated number would be actively misleading, unlike a missing one.

    total cost = input*input_rate + output*output_rate
               + cache_creation*(input_rate * write_multiplier)
               + cache_read*(input_rate * read_multiplier)

    Anthropic's `input_tokens` field on the API response does NOT include
    cache_creation/cache_read tokens (they're reported separately) — so this
    sum never double-counts a token across the four buckets.
    """
    if provider == "anthropic":
        return _anthropic_cost(
            _anthropic_rates(model), input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens
        )
    if provider == "groq":
        input_rate, output_rate = _GROQ_RATES
        return (input_tokens / 1_000_000) * input_rate + (output_tokens / 1_000_000) * output_rate
    return None
