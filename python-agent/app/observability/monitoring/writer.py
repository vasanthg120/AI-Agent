"""One background thread that does all monitoring writes, in the order they
were queued, so a model or tool call never waits for them.

The queue is bounded. When MongoDB can't keep up, events are dropped and
counted: monitoring data may be incomplete, requests are never slowed down.
"""

import atexit
import logging
import queue
import threading
import time

logger = logging.getLogger(__name__)

MAX_QUEUE = 5000
_LOG_EVERY_SECONDS = 60

_queue: "queue.Queue" = queue.Queue(maxsize=MAX_QUEUE)
_lock = threading.Lock()
_thread: threading.Thread | None = None
_last_log = 0.0
dropped = 0


def _warn(message: str, *args) -> None:
    global _last_log
    if time.monotonic() - _last_log >= _LOG_EVERY_SECONDS:
        _last_log = time.monotonic()
        logger.warning(message, *args)


def _work() -> None:
    while True:
        operation = _queue.get()
        try:
            operation()
        except Exception as exc:
            # The type only: a driver message can carry the address.
            _warn("A monitoring write failed: %s", type(exc).__name__)
        finally:
            _queue.task_done()


def submit(operation) -> None:
    global _thread, dropped
    with _lock:
        if _thread is None or not _thread.is_alive():
            _thread = threading.Thread(target=_work, name="agent-monitor-writer", daemon=True)
            _thread.start()
    try:
        _queue.put_nowait(operation)
    except queue.Full:
        dropped += 1
        _warn("The monitoring queue is full; %d events dropped so far", dropped)


def flush(timeout: float = 5.0) -> bool:
    """Waits until everything queued so far is written."""
    if _thread is None:
        return True
    done = threading.Event()
    try:
        _queue.put(done.set, timeout=timeout)
    except queue.Full:
        return False
    return done.wait(timeout)


atexit.register(flush, 2.0)
