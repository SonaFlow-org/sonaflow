"""Paced audio delivery.

A media element downloads as fast as the link allows. On a narrow mobile link
that fills the network queues with seconds of data, and a track switch, seek or
API call then waits behind the cancelled tail. After a start burst, the body is
sent at a small multiple of the audio bitrate, so nothing queues up.
"""
import asyncio
import logging
import os

from fastapi.responses import FileResponse, Response

log = logging.getLogger(__name__)

PACE_FACTOR = 2.0
BURST_SECONDS = 20.0
MIN_RATE = 24_000  # bytes/s
# Chrome reads about 1 MB of an Ogg file before it starts to play it
OGG_BURST = 1_500_000


class PacedResponse(Response):
    """Wraps any Starlette response; only the body sends are delayed."""

    def __init__(self, inner, bps: float):
        # Response.__init__ is skipped: the inner response owns body and headers
        self.inner = inner
        self.background = None
        self.rate = max(MIN_RATE, bps * PACE_FACTOR)
        self.burst = bps * BURST_SECONDS
        if "ogg" in inner.headers.get("content-type", ""):
            self.burst = max(self.burst, OGG_BURST)

    def __getattr__(self, name):
        return getattr(self.inner, name)

    async def __call__(self, scope, receive, send):
        gone = asyncio.Event()

        async def watch():
            while True:
                if (await receive())["type"] == "http.disconnect":
                    gone.set()
                    return

        loop = asyncio.get_running_loop()
        start = None
        sent = 0

        async def paced_send(message):
            nonlocal start, sent
            # After a disconnect the rest is dropped, not delayed: the inner
            # response drains at disk speed and releases its resources.
            if gone.is_set():
                return
            if message["type"] == "http.response.body":
                if start is None:
                    start = loop.time()
                sent += len(message.get("body", b""))
                delay = (sent - self.burst) / self.rate - (loop.time() - start)
                if delay > 0:
                    try:
                        await asyncio.wait_for(gone.wait(), timeout=delay)
                        return
                    except asyncio.TimeoutError:
                        pass
            await send(message)

        watcher = asyncio.create_task(watch())
        try:
            await self.inner(scope, receive, paced_send)
        finally:
            watcher.cancel()
            if gone.is_set():
                log.debug("paced audio: client gone after %d bytes", sent)
        if self.background is not None:
            await self.background()


def bytes_per_second(response, duration: float | None, stream_bps: float | None = None) -> float | None:
    if isinstance(response, FileResponse):
        if not duration or duration <= 0:
            return None
        try:
            return os.stat(response.path).st_size / duration
        except OSError:
            return None
    return stream_bps


def pace(response, *, duration: float | None, headers, stream_bps: float | None = None):
    """Return the response paced, or unchanged when the rate is unknown or the
    request is an explicit cache download (it wants the full link)."""
    if headers.get("x-sf-cache-bypass"):
        return response
    bps = bytes_per_second(response, duration, stream_bps)
    if not bps:
        return response
    log.debug("paced audio: %.0f B/s x%.1f burst %.0fs", bps, PACE_FACTOR, BURST_SECONDS)
    return PacedResponse(response, bps)
