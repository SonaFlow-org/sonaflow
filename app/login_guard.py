"""Slows down password guessing: wrong passwords are counted per address and per account, in memory."""
from __future__ import annotations

import time

# The address comes from a header a client can forge, so the account has its own, looser count.
_ADDRESS = (15, 60.0)
_ACCOUNT = (30, 600.0)
_MAX_KEYS = 5000

_tries: dict[tuple[str, str], list[float]] = {}


def _keys(ip: str, login: str):
    return (("ip", ip), _ADDRESS), (("login", login), _ACCOUNT)


def _prune(now: float) -> None:
    for key in [k for k, v in _tries.items() if now - v[-1] >= _ACCOUNT[1]]:
        del _tries[key]
    while len(_tries) >= _MAX_KEYS:
        del _tries[next(iter(_tries))]


def begin(ip: str, login: str) -> int:
    """Counts an attempt before the password is checked, so parallel guesses count too.
    Returns 0, or the seconds to wait when there were too many; a refused attempt is not counted."""
    now = time.monotonic()
    wait = 0.0
    for key, (limit, window) in _keys(ip, login):
        recent = [t for t in _tries.get(key, ()) if now - t < window]
        if recent:
            _tries[key] = recent
        else:
            _tries.pop(key, None)
        if len(recent) >= limit:
            wait = max(wait, recent[-limit] + window - now)
    if wait > 0:
        return int(wait) + 1
    if len(_tries) >= _MAX_KEYS:
        _prune(now)
    for key, _ in _keys(ip, login):
        _tries.setdefault(key, []).append(now)
    return 0


def passed(ip: str, login: str) -> None:
    """The password was right: this attempt does not count, earlier wrong ones still do."""
    for key, _ in _keys(ip, login):
        times = _tries.get(key)
        if times:
            times.pop()
            if not times:
                del _tries[key]
