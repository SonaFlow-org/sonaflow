from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path
from typing import Any

from config import settings, RUNTIME_LIBS_DIR

_CORE_TASK: asyncio.Task | None = None
_CORE_STOP_EVENT: asyncio.Event | None = None
_MAX_LOG_LINES = 120


def _deps_ready() -> bool:
    import importlib.util
    return all(
        importlib.util.find_spec(pkg) is not None
        for pkg in ("onnxruntime", "numpy")
    )


def _requirements_ml_path() -> Path:
    here = Path(__file__).resolve().parent
    p = here / "requirements-ml.txt"
    return p


def _build_install_cmd() -> list[str]:
    # Install into the persisted cache-volume dir so packages survive container
    # recreation (see config.RUNTIME_LIBS_DIR).
    target = ["--target", str(RUNTIME_LIBS_DIR), "--upgrade"]
    req = _requirements_ml_path()
    if req.exists():
        return [sys.executable, "-m", "pip", "install", *target, "-r", str(req)]
    return [sys.executable, "-m", "pip", "install", *target, "onnxruntime"]


_ready_at_startup = _deps_ready()
_CORE_STATE: dict[str, Any] = {
    "state": "core_ready" if _ready_at_startup else "core_missing",
    "error": "",
    "progress_pct": 100.0 if _ready_at_startup else 0.0,
    "logs": [],
}


def _push_log(line: str) -> None:
    line = (line or "").strip()
    if not line:
        return
    logs = _CORE_STATE.setdefault("logs", [])
    logs.append(line)
    if len(logs) > _MAX_LOG_LINES:
        del logs[: len(logs) - _MAX_LOG_LINES]


def status() -> dict[str, Any]:
    if _CORE_STATE.get("state") not in {"core_installing", "core_ready"}:
        if _deps_ready():
            _CORE_STATE["state"] = "core_ready"
            _CORE_STATE["error"] = ""
            _CORE_STATE["progress_pct"] = 100.0
        elif _CORE_STATE.get("state") not in {"core_failed"}:
            _CORE_STATE["state"] = "core_missing"
            _CORE_STATE["progress_pct"] = 0.0
    return {
        "ok": True,
        "state": str(_CORE_STATE.get("state", "core_missing")),
        "error": str(_CORE_STATE.get("error", "")),
        "progress_pct": float(_CORE_STATE.get("progress_pct", 0.0) or 0.0),
        "logs": list(_CORE_STATE.get("logs", [])),
        "ai_on_demand": bool(settings.ai_on_demand),
        "cache_dir": str(settings.cache_dir),
    }


async def _install_runner() -> None:
    global _CORE_TASK
    stop_event = _CORE_STOP_EVENT
    env = os.environ.copy()
    env.setdefault("PIP_DISABLE_PIP_VERSION_CHECK", "1")
    env.setdefault("PIP_NO_INPUT", "1")
    env.setdefault("HF_HOME", str(settings.cache_dir / "hf_hub"))
    cmd = _build_install_cmd()
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
        env=env,
    )
    _push_log("$ " + " ".join(cmd))
    try:
        while True:
            if stop_event and stop_event.is_set():
                proc.terminate()
            line = await proc.stdout.readline()
            if not line:
                break
            _push_log(line.decode("utf-8", errors="replace"))
        code = await proc.wait()
    except Exception as e:
        _CORE_STATE["state"] = "core_failed"
        _CORE_STATE["error"] = str(e)
        _push_log(f"install failed: {e}")
        _CORE_TASK = None
        return

    import importlib
    importlib.invalidate_caches()

    if stop_event and stop_event.is_set():
        _CORE_STATE["state"] = "core_missing"
        _CORE_STATE["error"] = "Install stopped by user"
        _CORE_STATE["progress_pct"] = 0.0
        _push_log("install stopped by user")
    elif code == 0 and _deps_ready():
        _CORE_STATE["state"] = "core_ready"
        _CORE_STATE["error"] = ""
        _CORE_STATE["progress_pct"] = 100.0
        _push_log("core install completed")
        from config import prune_shadowing_runtime_libs
        for p in prune_shadowing_runtime_libs():
            _push_log(f"removed duplicate of an image package: {p}")
    else:
        _CORE_STATE["state"] = "core_failed"
        _CORE_STATE["error"] = f"Install exited with code {code}"
        _CORE_STATE["progress_pct"] = 0.0
        _push_log(_CORE_STATE["error"])
    _CORE_TASK = None


def start_install(force: bool = False) -> dict[str, Any]:
    global _CORE_TASK, _CORE_STOP_EVENT
    st = status()
    if st["state"] == "core_ready" and not force:
        return {"ok": True, "started": False, "state": "core_ready"}
    if _CORE_TASK and not _CORE_TASK.done():
        return {"ok": True, "started": False, "state": "core_installing"}
    _CORE_STOP_EVENT = asyncio.Event()
    _CORE_STATE["state"] = "core_installing"
    _CORE_STATE["error"] = ""
    _CORE_STATE["progress_pct"] = 5.0
    _CORE_STATE["logs"] = []
    _CORE_TASK = asyncio.create_task(_install_runner())
    return {"ok": True, "started": True, "state": "core_installing"}


def stop_install() -> dict[str, Any]:
    if _CORE_STOP_EVENT:
        _CORE_STOP_EVENT.set()
    installing = bool(_CORE_TASK and not _CORE_TASK.done())
    return {"ok": True, "stopping": installing}
