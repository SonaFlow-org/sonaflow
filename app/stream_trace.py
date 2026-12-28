"""Timing trail for the playback stream path.

One switch: SF_DEBUG_STREAM=1. Off by default — several lines per stream
request are too chatty for a normal log.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time
from typing import AsyncIterator

log = logging.getLogger("sonaflow.stream")

_DEBUG = os.getenv("SF_DEBUG_STREAM", "0").lower() in ("1", "true", "yes")
_inflight: dict[str, int] = {}


def enabled() -> bool:
    return _DEBUG


def dlog(msg: str, *args) -> None:
    if _DEBUG:
        log.info("stream: " + msg, *args)


def ms(t0: float) -> float:
    return (time.monotonic() - t0) * 1000.0


def pool_state() -> str:
    """Default thread pool: running threads / limit, jobs still waiting for a thread."""
    try:
        ex = asyncio.get_running_loop()._default_executor
        if ex is None:
            return "pool=idle"
        return f"pool={len(ex._threads)}/{ex._max_workers} queued={ex._work_queue.qsize()}"
    except Exception:
        return "pool=?"


def begin(key: str) -> int:
    """Count a resolve in flight for this key; more than one means duplicated work."""
    n = _inflight.get(key, 0) + 1
    _inflight[key] = n
    return n


def end(key: str) -> None:
    n = _inflight.get(key, 0) - 1
    if n <= 0:
        _inflight.pop(key, None)
    else:
        _inflight[key] = n


async def traced_body(body: AsyncIterator[bytes], key: str, label: str, t0: float) -> AsyncIterator[bytes]:
    """Wrap a response body: first-byte latency, size, and how it ended."""
    started = time.monotonic()
    first = 0.0
    total = 0
    outcome = ""
    try:
        async for chunk in body:
            if not first:
                first = time.monotonic()
                dlog("%s %s first byte at %.0fms (%.0fms after headers)",
                     key, label, (first - t0) * 1000, (first - started) * 1000)
            total += len(chunk)
            yield chunk
        outcome = "done"
        dlog("%s %s done: %d KB in %.1fs", key, label, total // 1024, time.monotonic() - started)
    except Exception as e:
        outcome = "failed"
        dlog("%s %s failed after %d KB, %.1fs: %s", key, label, total // 1024, time.monotonic() - started, e)
        raise
    finally:
        if not outcome:
            dlog("%s %s closed early after %d KB, %.1fs%s", key, label, total // 1024,
                 time.monotonic() - started, "" if first else " (no byte sent)")
        aclose = getattr(body, "aclose", None)
        if aclose is not None:
            try:
                await aclose()
            except Exception:
                pass
