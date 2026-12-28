"""Generic on-demand pip installer with live progress/logs.

Generalizes the ai_core install machinery so plugins can install their
declared dependencies the same way. Keyed by a job id (e.g. "ext:<plugin_id>").
Refuses to run in a frozen build (no pip in a PyInstaller bundle).
"""
from __future__ import annotations

import asyncio
import os
import sys
from typing import Any

from config import RUNTIME_LIBS_DIR, settings

_MAX_LOG_LINES = 200


class _Job:
    __slots__ = ("state", "error", "progress", "logs", "task", "stop_event")

    def __init__(self) -> None:
        self.state = "idle"          # idle | installing | done | failed | stopped
        self.error = ""
        self.progress = 0.0
        self.logs: list[str] = []
        self.task: asyncio.Task | None = None
        self.stop_event: asyncio.Event | None = None


_jobs: dict[str, _Job] = {}


def is_frozen() -> bool:
    try:
        import edition
        if edition.EDITION.get("runtime") == "frozen":
            return True
    except Exception:
        pass
    return bool(getattr(sys, "frozen", False))


def _job(job_id: str) -> _Job:
    j = _jobs.get(job_id)
    if j is None:
        j = _jobs[job_id] = _Job()
    return j


def _push_log(j: _Job, line: str) -> None:
    line = (line or "").strip()
    if not line:
        return
    j.logs.append(line)
    if len(j.logs) > _MAX_LOG_LINES:
        del j.logs[: len(j.logs) - _MAX_LOG_LINES]


def status(job_id: str) -> dict[str, Any]:
    j = _job(job_id)
    return {
        "ok": True,
        "state": j.state,
        "error": j.error,
        "progress_pct": float(j.progress),
        "logs": list(j.logs),
        "frozen": is_frozen(),
    }


async def _runner(job_id: str, packages: list[str], on_done=None) -> None:
    j = _job(job_id)
    env = os.environ.copy()
    env.setdefault("PIP_DISABLE_PIP_VERSION_CHECK", "1")
    env.setdefault("PIP_NO_INPUT", "1")
    # --target the cache volume, not the image: site-packages goes away with the
    # container, and a plugin whose dependency vanished looks simply broken.
    cmd = [sys.executable, "-m", "pip", "install", "--upgrade",
           "--target", str(RUNTIME_LIBS_DIR), *packages]
    _push_log(j, "$ " + " ".join(cmd))
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, env=env
        )
        while True:
            if j.stop_event and j.stop_event.is_set():
                proc.terminate()
            line = await proc.stdout.readline()
            if not line:
                break
            _push_log(j, line.decode("utf-8", errors="replace"))
        code = await proc.wait()
    except Exception as e:
        j.state = "failed"
        j.error = str(e)
        _push_log(j, f"install failed: {e}")
        j.task = None
        return

    import importlib
    importlib.invalidate_caches()

    if j.stop_event and j.stop_event.is_set():
        j.state = "stopped"
        j.error = "Install stopped by user"
        j.progress = 0.0
        _push_log(j, "install stopped by user")
    elif code == 0:
        j.state = "done"
        j.error = ""
        j.progress = 100.0
        _push_log(j, "install completed")
        from config import prune_shadowing_runtime_libs
        for p in prune_shadowing_runtime_libs():
            _push_log(j, f"removed duplicate of an image package: {p}")
    else:
        j.state = "failed"
        j.error = f"Install exited with code {code}"
        j.progress = 0.0
        _push_log(j, j.error)
    if j.state == "done" and on_done is not None:
        # A plugin whose imports need these packages could not register its
        # routes at install time; give it that chance now instead of at restart.
        try:
            res = on_done()
            if asyncio.iscoroutine(res):
                await res
        except Exception as e:
            _push_log(j, f"post-install step failed: {e}")
    j.task = None


def start(job_id: str, packages: list[str], on_done=None) -> dict[str, Any]:
    j = _job(job_id)
    if is_frozen():
        j.state = "failed"
        j.error = "Dependency install is unavailable in the packaged (.exe) edition — use the Docker edition."
        return {"ok": False, "started": False, "state": "failed", "error": j.error}
    if not packages:
        j.state = "done"
        j.progress = 100.0
        return {"ok": True, "started": False, "state": "done"}
    if j.task and not j.task.done():
        return {"ok": True, "started": False, "state": "installing"}
    j.stop_event = asyncio.Event()
    j.state = "installing"
    j.error = ""
    j.progress = 5.0
    j.logs = []
    j.task = asyncio.create_task(_runner(job_id, packages, on_done))
    return {"ok": True, "started": True, "state": "installing"}


def stop(job_id: str) -> dict[str, Any]:
    j = _job(job_id)
    if j.stop_event:
        j.stop_event.set()
    return {"ok": True, "stopping": bool(j.task and not j.task.done())}
