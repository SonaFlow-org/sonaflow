"""Usage bookkeeping for lazily loaded models, so an idle one can be unloaded.

Each model module owns one UsageTracker: get_* calls touch(), every inference
runs inside use(). idle_seconds() is None while a call is in flight.
"""
from __future__ import annotations

import contextlib
import ctypes
import gc
import logging
import sys
import threading
import time

log = logging.getLogger(__name__)

_trim_pending = False


def release_freed_memory() -> None:
    """Hand freed model memory back to the OS. glibc keeps what a worker thread
    freed in that thread's arena: an unloaded 280 MB model stayed as ~500 MB of
    process memory until trimmed."""
    global _trim_pending
    _trim_pending = False
    gc.collect()
    if not sys.platform.startswith("linux"):
        return
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
        log.debug("freed model memory returned to the OS")
    except (OSError, AttributeError) as e:  # musl has no malloc_trim
        log.debug("malloc_trim unavailable: %s", e)


def mark_unloaded() -> None:
    """A model was dropped while a caller may still hold it: trim again once idle."""
    global _trim_pending
    _trim_pending = True


def trim_if_pending() -> bool:
    if not _trim_pending:
        return False
    release_freed_memory()
    return True


class UsageTracker:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._in_use = 0
        self._last = time.monotonic()

    def touch(self) -> None:
        with self._lock:
            self._last = time.monotonic()

    @contextlib.contextmanager
    def use(self):
        with self._lock:
            self._in_use += 1
            self._last = time.monotonic()
        try:
            yield
        finally:
            with self._lock:
                self._in_use -= 1
                self._last = time.monotonic()

    def idle_seconds(self) -> float | None:
        with self._lock:
            if self._in_use:
                return None
            return time.monotonic() - self._last
