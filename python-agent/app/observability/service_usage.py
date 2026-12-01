"""Usage of AI services that aren't billed by the token: speech to text and
text to speech (Sarvam, ElevenLabs).

Kept in its own collection, `ai_service_usage`, so nothing that reads
agent_executions (settlement, usage dashboards, entitlement rollups) changes.
Nothing here is charged to a customer, and no budget applies to it.

Only sizes that are actually known are recorded: bytes of audio and characters
of text. No token counts, and no cost: this app holds no price for these
services, so both cost fields stay empty. Never the audio or the text.
"""

import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

from app.memory.mongo_client import get_db

logger = logging.getLogger(__name__)

COLLECTION = "ai_service_usage"
# Writes waiting beyond this are dropped, so a slow database can't pile them up.
_MAX_PENDING = 1000

_writer = ThreadPoolExecutor(max_workers=1, thread_name_prefix="service-usage")
_pending = threading.BoundedSemaphore(_MAX_PENDING)
_indexed = False


def record(
    *,
    organization_id: str | None,
    user_id: str,
    provider: str,
    service: str,
    model: str,
    input_unit: str,
    input_quantity: int,
    success: bool,
    output_unit: str | None = None,
    output_quantity: int | None = None,
    execution_ref: str = "",
) -> None:
    """Queues one record. Never raises and never delays the caller."""
    row = {
        "organizationId": organization_id,
        "userId": user_id,
        "executionRef": execution_ref,
        "provider": provider,
        "service": service,
        "model": model,
        "inputUnit": input_unit,
        "inputQuantity": input_quantity,
        "outputUnit": output_unit,
        "outputQuantity": output_quantity,
        "tokenCount": None,
        "estimatedCostUsd": None,
        "actualCostUsd": None,
        "creditsCharged": 0,
        "metered": False,
        "governanceBudgetApplies": False,
        "success": success,
        "occurredAt": datetime.now(timezone.utc),
    }
    if not _pending.acquire(blocking=False):
        return
    try:
        _writer.submit(_write, row)
    except RuntimeError:  # the interpreter is shutting down
        _pending.release()


def _write(row: dict) -> None:
    global _indexed
    try:
        collection = get_db()[COLLECTION]
        if not _indexed:
            collection.create_index([("organizationId", 1), ("occurredAt", -1)])
            _indexed = True
        collection.insert_one(row)
    except Exception as exc:  # noqa: BLE001 - a lost record must never break speech
        logger.warning("Could not record %s usage: %s", row.get("service"), type(exc).__name__)
    finally:
        _pending.release()


def flush() -> None:
    """Waits for queued writes (tests)."""
    _writer.submit(lambda: None).result(timeout=30)
