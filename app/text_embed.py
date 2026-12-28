"""Local text-embedding runtime (GGUF via llama-cpp-python).

Mirrors audio_clap.py but for text: a small registry of Qwen3-Embedding GGUF
presets that are downloaded to disk and run in-process through llama.cpp. This
lets the server produce text embeddings without an external LM Studio / Ollama.

Init order / shared resources:
- Runtime (llama-cpp-python) is an OPTIONAL pip dependency, installed on demand
  via the "LM runtime" button (separate from ai_core, which is onnxruntime
  for CLAP audio). Nothing here imports llama_cpp at module load.
- Each preset has its own on-disk model dir and its own download state.
- Embedders are cached per (key, device) and lazily created.
"""

from __future__ import annotations

import asyncio
import logging
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from config import settings, RUNTIME_LIBS_DIR
from model_idle import UsageTracker

log = logging.getLogger(__name__)


# --- Preset registry -------------------------------------------------------
# Qwen3-Embedding line, Q8_0 GGUF. `filename` is a hint; the real file is
# resolved from the repo by a case-insensitive *q8_0*.gguf pattern so minor
# naming/casing changes upstream don't break downloads.
_PRESETS: dict[str, dict[str, Any]] = {
    "qwen3-0.6b": {
        "label": "Qwen3-Embedding 0.6B",
        "repo_id": "Qwen/Qwen3-Embedding-0.6B-GGUF",
        "filename": "Qwen3-Embedding-0.6B-Q8_0.gguf",
        "dim": 1024,
        "ram_mb": 1024,
    },
    "qwen3-4b": {
        "label": "Qwen3-Embedding 4B",
        "repo_id": "Qwen/Qwen3-Embedding-4B-GGUF",
        "filename": "Qwen3-Embedding-4B-Q8_0.gguf",
        "dim": 2560,
        "ram_mb": 5120,
    },
    "qwen3-8b": {
        "label": "Qwen3-Embedding 8B",
        "repo_id": "Qwen/Qwen3-Embedding-8B-GGUF",
        "filename": "Qwen3-Embedding-8B-Q8_0.gguf",
        "dim": 4096,
        "ram_mb": 9216,
    },
}

_MODEL_ID_PREFIX = "local-text"


def preset_keys() -> list[str]:
    return list(_PRESETS.keys())


def is_valid_key(key: str) -> bool:
    return key in _PRESETS


def preset(key: str) -> dict[str, Any]:
    return _PRESETS[key]


def model_id_for(key: str) -> str:
    return f"{_MODEL_ID_PREFIX}:{key}:v1"


# --- Per-preset download state --------------------------------------------
def _new_dl_state() -> dict[str, Any]:
    return {
        "downloading": False,
        "ready": False,
        "error": "",
        "downloaded_bytes": 0,
        "total_bytes": 0,
        "speed_bps": 0.0,
        "progress_pct": 0.0,
    }


_dl_states: dict[str, dict[str, Any]] = {k: _new_dl_state() for k in _PRESETS}
_embedders: dict[str, "TextEmbedder"] = {}
usage = UsageTracker()


def model_dir(key: str) -> Path:
    d = settings.cache_dir / "models" / f"text-embed-{key}"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _model_file(key: str) -> Path | None:
    d = model_dir(key)
    if not d.exists():
        return None
    ggufs = sorted(d.glob("*.gguf"))
    return ggufs[0] if ggufs else None


def is_ready(key: str) -> bool:
    f = _model_file(key)
    return bool(f and f.stat().st_size > 0)


# --- System RAM (for the "will it fit" hint) -------------------------------
def _cgroup_mem_mb() -> tuple[int, int]:
    """Container memory (limit_mb, used_mb) from cgroup, or (0, 0) if none/unlimited.

    psutil/virtual_memory report the HOST memory even inside a container, so a
    `limits.memory` cap is invisible to them. Read the cgroup so the "will it
    fit" check reflects the container's real ceiling when one is set.
    """
    def _read_int(path: str) -> int:
        try:
            with open(path, "r", encoding="utf-8") as f:
                v = f.read().strip()
            if v in ("", "max"):
                return 0
            return int(v)
        except Exception:
            return 0

    # cgroup v2
    limit = _read_int("/sys/fs/cgroup/memory.max")
    used = _read_int("/sys/fs/cgroup/memory.current")
    if not limit:
        # cgroup v1
        limit = _read_int("/sys/fs/cgroup/memory/memory.limit_in_bytes")
        used = _read_int("/sys/fs/cgroup/memory/memory.usage_in_bytes")
    # A very large limit means "unlimited" (kernel reports a huge sentinel).
    if limit and limit < (1 << 62):
        return int(limit // (1024 * 1024)), int(used // (1024 * 1024))
    return 0, 0


def system_ram_mb() -> tuple[int, int]:
    """Return (total_mb, available_mb), capped by the container cgroup limit if set."""
    total = avail = 0
    # psutil is the cleanest path if present (not a hard dependency here).
    try:
        import psutil  # type: ignore
        vm = psutil.virtual_memory()
        total, avail = int(vm.total // (1024 * 1024)), int(vm.available // (1024 * 1024))
    except Exception:
        total, avail = _system_ram_mb_fallback()

    limit_mb, used_mb = _cgroup_mem_mb()
    if limit_mb:
        total = min(total, limit_mb) if total else limit_mb
        cg_avail = max(0, limit_mb - used_mb)
        avail = min(avail, cg_avail) if avail else cg_avail
    return total, avail


def _system_ram_mb_fallback() -> tuple[int, int]:
    try:
        if sys.platform.startswith("win"):
            import ctypes

            class _MEMSTATUS(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            st = _MEMSTATUS()
            st.dwLength = ctypes.sizeof(_MEMSTATUS)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st))
            return int(st.ullTotalPhys // (1024 * 1024)), int(st.ullAvailPhys // (1024 * 1024))
        # POSIX
        total = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
        avail = total
        try:
            with open("/proc/meminfo", "r", encoding="utf-8") as f:
                for line in f:
                    if line.startswith("MemAvailable:"):
                        avail = int(line.split()[1]) * 1024
                        break
        except Exception:
            pass
        return int(total // (1024 * 1024)), int(avail // (1024 * 1024))
    except Exception:
        return 0, 0


# --- Runtime (llama-cpp-python) install state ------------------------------
def runtime_ready() -> bool:
    import importlib.util
    return importlib.util.find_spec("llama_cpp") is not None


_RUNTIME_STATE: dict[str, Any] = {"state": "unknown", "error": "", "log": []}
_RUNTIME_TASK: asyncio.Task | None = None
_RUNTIME_STOP: asyncio.Event | None = None


def _push_runtime_log(line: str) -> None:
    logs = _RUNTIME_STATE.setdefault("log", [])
    logs.append(line.rstrip("\n"))
    if len(logs) > 200:
        del logs[: len(logs) - 200]


def runtime_status() -> dict[str, Any]:
    ready = runtime_ready()
    state = _RUNTIME_STATE.get("state", "unknown")
    if ready and state not in {"installing"}:
        state = "ready"
    elif not ready and state not in {"installing", "failed"}:
        state = "missing"
    return {
        "ready": ready,
        "state": state,
        "error": str(_RUNTIME_STATE.get("error", "")),
        "log": list(_RUNTIME_STATE.get("log", []))[-40:],
    }


async def _runtime_install_runner() -> None:
    global _RUNTIME_TASK
    stop_event = _RUNTIME_STOP
    env = os.environ.copy()
    env.setdefault("PIP_DISABLE_PIP_VERSION_CHECK", "1")
    env.setdefault("PIP_NO_INPUT", "1")
    # Install into the persisted cache-volume dir so the runtime survives
    # container recreation (see config.RUNTIME_LIBS_DIR). --only-binary forces a
    # prebuilt wheel (no compiler in the slim image), so pip never falls back
    # to building llama.cpp from source.
    target = ["--target", str(RUNTIME_LIBS_DIR), "--upgrade", "--only-binary=:all:"]
    req = Path(__file__).resolve().parent / "requirements-llm.txt"
    if req.exists():
        cmd = [sys.executable, "-m", "pip", "install", *target, "-r", str(req)]
    else:
        cmd = [sys.executable, "-m", "pip", "install", *target, "llama-cpp-python"]
    _RUNTIME_STATE["state"] = "installing"
    _RUNTIME_STATE["error"] = ""
    _push_runtime_log("$ " + " ".join(cmd))
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env=env,
        )
        while True:
            if stop_event and stop_event.is_set():
                proc.terminate()
            line = await proc.stdout.readline()
            if not line:
                break
            _push_runtime_log(line.decode("utf-8", errors="replace"))
        code = await proc.wait()
    except Exception as e:
        _RUNTIME_STATE["state"] = "failed"
        _RUNTIME_STATE["error"] = str(e)
        _push_runtime_log(f"install failed: {e}")
        _RUNTIME_TASK = None
        return

    import importlib
    importlib.invalidate_caches()

    if stop_event and stop_event.is_set():
        _RUNTIME_STATE["state"] = "missing"
        _RUNTIME_STATE["error"] = "Install stopped by user"
        _push_runtime_log("install stopped by user")
    elif code == 0 and runtime_ready():
        _RUNTIME_STATE["state"] = "ready"
        _RUNTIME_STATE["error"] = ""
        _push_runtime_log("LM runtime install completed")
        from config import prune_shadowing_runtime_libs
        for p in prune_shadowing_runtime_libs():
            _push_runtime_log(f"removed duplicate of an image package: {p}")
    else:
        _RUNTIME_STATE["state"] = "failed"
        _RUNTIME_STATE["error"] = f"Install exited with code {code}"
        _push_runtime_log(_RUNTIME_STATE["error"])
    _RUNTIME_TASK = None


def start_runtime_install(force: bool = False) -> dict[str, Any]:
    global _RUNTIME_TASK, _RUNTIME_STOP
    if runtime_ready() and not force:
        _RUNTIME_STATE["state"] = "ready"
        return {"ok": True, "started": False, "ready": True}
    if _RUNTIME_TASK is not None and not _RUNTIME_TASK.done():
        return {"ok": True, "started": False, "installing": True}
    _RUNTIME_STOP = asyncio.Event()
    _RUNTIME_STATE["log"] = []
    _RUNTIME_TASK = asyncio.create_task(_runtime_install_runner())
    return {"ok": True, "started": True}


def stop_runtime_install() -> dict[str, Any]:
    if _RUNTIME_STOP is not None:
        _RUNTIME_STOP.set()
    return {"ok": True}


# --- Model download --------------------------------------------------------
async def _watch(key: str, total_bytes: int) -> None:
    st = _dl_states[key]
    prev_bytes = float(st.get("downloaded_bytes", 0) or 0)
    prev_ts = asyncio.get_running_loop().time()
    ema_speed = float(st.get("speed_bps", 0.0) or 0.0)
    alpha = 0.30
    while st.get("downloading"):
        await asyncio.sleep(0.25)
        now_ts = asyncio.get_running_loop().time()
        cur = float(st.get("downloaded_bytes", 0) or 0)
        dt = max(now_ts - prev_ts, 1e-6)
        inst = max(0.0, (cur - prev_bytes) / dt)
        ema_speed = (alpha * inst) + ((1.0 - alpha) * ema_speed)
        st["speed_bps"] = float(ema_speed if inst > 0 else ema_speed * 0.95)
        st["total_bytes"] = int(total_bytes or 0)
        if total_bytes > 0:
            pct = max(0.0, min(100.0, (cur / total_bytes) * 100.0))
            st["progress_pct"] = max(float(st.get("progress_pct", 0.0) or 0.0), pct)
        prev_bytes = cur
        prev_ts = now_ts


def _resolve_filename(repo_id: str, fallback: str) -> tuple[str, int]:
    """Pick the Q8_0 gguf file (name, size) from a repo; fall back to a hint name."""
    try:
        from huggingface_hub import HfApi
        info = HfApi().model_info(repo_id, files_metadata=True)
        siblings = getattr(info, "siblings", []) or []
        cands = [s for s in siblings if str(getattr(s, "rfilename", "")).lower().endswith(".gguf")]
        q8 = [s for s in cands if "q8_0" in str(getattr(s, "rfilename", "")).lower()]
        pick = (q8 or cands)
        if pick:
            s = pick[0]
            return str(getattr(s, "rfilename", fallback)), int(getattr(s, "size", 0) or 0)
    except Exception as e:
        log.debug("resolve filename failed for %s: %s", repo_id, e)
    return fallback, 0


async def download_background(key: str) -> None:
    st = _dl_states[key]
    p = _PRESETS[key]
    st["downloading"] = True
    st["error"] = ""
    st["speed_bps"] = 0.0
    try:
        from huggingface_hub import snapshot_download
        from tqdm.auto import tqdm as base_tqdm

        filename, total_bytes = await asyncio.to_thread(_resolve_filename, p["repo_id"], p["filename"])
        st["total_bytes"] = int(total_bytes)
        if not st.get("downloaded_bytes"):
            st["downloaded_bytes"] = 0

        class _StateTqdm(base_tqdm):
            def update(self, n=1):
                super().update(n)
                if n and n > 0:
                    st["downloaded_bytes"] = int(st.get("downloaded_bytes", 0) or 0) + int(n)
                return n

        hf_cache_dir = settings.cache_dir / "hf_hub"
        hf_cache_dir.mkdir(parents=True, exist_ok=True)
        watcher = asyncio.create_task(_watch(key, total_bytes))
        await asyncio.to_thread(
            snapshot_download,
            repo_id=p["repo_id"],
            local_dir=str(model_dir(key)),
            cache_dir=str(hf_cache_dir),
            allow_patterns=[filename],
            resume_download=True,
            tqdm_class=_StateTqdm,
        )
        if st["total_bytes"] > 0:
            st["downloaded_bytes"] = int(st["total_bytes"])
        st["progress_pct"] = 100.0
        watcher.cancel()
        st["ready"] = is_ready(key)
        if not st["ready"]:
            st["error"] = "Downloaded, but model file was not detected"
    except Exception as e:
        st["error"] = str(e)
        st["ready"] = is_ready(key)
    finally:
        st["downloading"] = False


def ensure_download_started(key: str) -> dict[str, Any]:
    if not is_valid_key(key):
        return {"ok": False, "error": "unknown model"}
    st = _dl_states[key]
    if is_ready(key):
        st["ready"] = True
        st["progress_pct"] = 100.0
        return {"ok": True, "started": False, "ready": True}
    if st.get("downloading"):
        return {"ok": True, "started": False, "downloading": True}
    asyncio.create_task(download_background(key))
    return {"ok": True, "started": True}


def delete_model(key: str) -> dict[str, Any]:
    import shutil
    if not is_valid_key(key):
        return {"ok": False, "error": "unknown model"}
    # Close the llama context first — a live mmap keeps the .gguf locked on
    # Windows and rmtree would fail (file in use).
    unload_text_embedder(key)
    d = model_dir(key)
    if d.exists() and d.is_dir():
        try:
            shutil.rmtree(d)
        except Exception as e:
            log.error("Failed to delete %s: %s", d, e)
    _dl_states[key] = _new_dl_state()
    return {"ok": True}


def status(key: str) -> dict[str, Any]:
    p = _PRESETS.get(key, {})
    st = _dl_states.get(key, _new_dl_state())
    ready = is_ready(key)
    st["ready"] = ready
    if ready and not st.get("downloading"):
        st["progress_pct"] = 100.0
    total_mb, avail_mb = system_ram_mb()
    required_mb = int(p.get("ram_mb", 0))
    return {
        "ok": True,
        "key": key,
        "label": p.get("label", key),
        "repo_id": p.get("repo_id", ""),
        "dim": int(p.get("dim", 0)),
        "ready": ready,
        "downloading": bool(st.get("downloading")),
        "error": str(st.get("error", "")),
        "downloaded_bytes": int(st.get("downloaded_bytes", 0) or 0),
        "total_bytes": int(st.get("total_bytes", 0) or 0),
        "speed_bps": float(st.get("speed_bps", 0.0) or 0.0),
        "progress_pct": float(st.get("progress_pct", 0.0) or 0.0),
        "ram_required_mb": required_mb,
        "ram_total_mb": total_mb,
        "ram_available_mb": avail_mb,
        "ram_fits": bool(total_mb == 0 or avail_mb >= required_mb),
    }


def status_all() -> dict[str, Any]:
    return {
        "ok": True,
        "runtime": runtime_status(),
        "models": [status(k) for k in _PRESETS],
    }


# --- Embedder --------------------------------------------------------------
@dataclass
class TextEmbedder:
    llm: Any
    dim: int

    def embed_text(self, text: str) -> "Any":
        import numpy as np
        with usage.use():
            out = self.llm.embed(text or "")
        arr = np.asarray(out, dtype=np.float32)
        if arr.ndim == 2:
            # token-level output that wasn't pooled — mean pool
            arr = arr.mean(axis=0)
        arr = arr.reshape(-1).astype(np.float32)
        norm = float(np.linalg.norm(arr))
        if norm > 1e-8:
            arr = arr / norm
        return arr


def unload_text_embedder(key: str | None = None) -> None:
    """Free a loaded model from RAM. Called when a generation run finishes so the
    GGUF weights are not kept resident between runs."""
    import model_idle
    keys = [key] if key else list(_embedders.keys())
    dropped = False
    for k in keys:
        emb = _embedders.pop(k, None)
        if emb is None:
            continue
        dropped = True
        try:
            close = getattr(emb.llm, "close", None)
            if callable(close):
                close()
        except Exception:
            pass
        del emb
    if dropped:
        model_idle.release_freed_memory()
        model_idle.mark_unloaded()


def get_text_embedder(key: str, device_pref: str = "auto") -> TextEmbedder:
    if not is_valid_key(key):
        raise RuntimeError(f"unknown text model: {key}")
    usage.touch()
    cached = _embedders.get(key)
    if cached is not None:
        return cached
    if not runtime_ready():
        raise RuntimeError("LM runtime (llama-cpp-python) is not installed")
    if not is_ready(key):
        raise RuntimeError("Text model is not installed")
    try:
        from llama_cpp import Llama
    except Exception as e:
        raise RuntimeError(f"Missing LM runtime dependency: {e}") from e

    pref = (device_pref or "auto").strip().lower()
    n_gpu_layers = 0 if pref == "cpu" else -1
    # Leave CPU headroom for serving (covers, playback, event loop). Without a
    # cap llama.cpp grabs every core and the server goes unresponsive (502s).
    n_threads = max(1, (os.cpu_count() or 4) - 2)
    f = _model_file(key)
    llm = Llama(
        model_path=str(f),
        embedding=True,
        n_ctx=512,
        n_gpu_layers=n_gpu_layers,
        n_threads=n_threads,
        verbose=False,
    )
    emb = TextEmbedder(llm=llm, dim=int(_PRESETS[key]["dim"]))
    _embedders[key] = emb
    return emb
