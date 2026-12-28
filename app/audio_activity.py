"""When the server last sent sound: a restart waits for silence."""
from __future__ import annotations

import time

_open = 0
_last = 0.0


def quiet_for() -> float:
    """Seconds since the last audio byte; 0 while one is being sent."""
    return 0.0 if _open else time.monotonic() - _last


class AudioActivityMiddleware:
    def __init__(self, app):
        self._app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            await self._app(scope, receive, send)
            return
        sound = False

        async def watched(message):
            global _open
            nonlocal sound
            if message["type"] == "http.response.start" and not sound:
                kind = dict(message.get("headers") or []).get(b"content-type", b"")
                if kind.startswith((b"audio/", b"video/")):
                    sound = True
                    _open += 1
            await send(message)

        try:
            await self._app(scope, receive, watched)
        finally:
            if sound:
                _ended()


def _ended() -> None:
    global _open, _last
    _open -= 1
    _last = time.monotonic()
