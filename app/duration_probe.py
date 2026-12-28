"""Duration for files the tag reader cannot open.

The tag binary answers from the container's own metadata, which is fast and right
for audio formats — but it declines a video container outright ("No format could
be determined"), and those are in the library too: bonus material shipped inside
album folders plays as audio and belongs on the list with a length like anything
else.

ffprobe reads the same file happily. It costs one process per file, so it is a
fallback and never the first question: only files whose tags carried no duration
ever reach it.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
from pathlib import Path

from config import settings

log = logging.getLogger("sonaflow.duration")

_DEBUG = os.getenv("SF_DEBUG_DURATION", "0").lower() in ("1", "true", "yes")
_TIMEOUT_SECONDS = 20


def dlog(msg: str, *args) -> None:
    """Single switch for this module's debug trail (SF_DEBUG_DURATION=1)."""
    if _DEBUG:
        log.info("duration: " + msg, *args)


def probe_seconds(path: str | Path) -> int | None:
    """Whole seconds, or None when ffprobe cannot say either."""
    try:
        proc = subprocess.run(
            [
                settings.ffprobe_path,
                "-v", "error",
                "-show_entries", "format=duration",
                "-of", "json",
                str(path),
            ],
            capture_output=True,
            timeout=_TIMEOUT_SECONDS,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except FileNotFoundError:
        dlog("ffprobe not found at %s", settings.ffprobe_path)
        return None
    except subprocess.TimeoutExpired:
        log.warning("ffprobe timed out on %s", path)
        return None
    except Exception as e:  # a broken file must never take the scan down
        dlog("ffprobe failed on %s: %s", path, e)
        return None

    try:
        raw = json.loads(proc.stdout.decode("utf-8", "replace") or "{}")
        value = float(raw.get("format", {}).get("duration") or 0)
    except Exception:
        dlog("ffprobe gave nothing usable for %s", path)
        return None

    seconds = int(value)
    if seconds <= 0:
        dlog("ffprobe reports no duration for %s", path)
        return None
    dlog("ffprobe: %ss for %s", seconds, path)
    return seconds
