"""CLAP audio embeddings on ONNX Runtime (CPU).

Models are exported from the LAION checkpoints by tools/clap_onnx_export.py and
downloaded on demand into <cache>/models/clap-onnx/<dir>. Front end:
clap_frontend.py. No torch/transformers at runtime.
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from config import settings
from model_idle import UsageTracker
import clap_frontend

log = logging.getLogger(__name__)

MODELS: dict[str, dict[str, Any]] = {
    "fused": {
        "model_id": "clap-audio:tracks:v1",
        "dir": "clap-htsat-fused",
        "repo_id": "laion/clap-htsat-fused",
        "label": "Old: CLAP fused, 117 MB",
    },
    "music": {
        "model_id": "clap-music:tracks:v1",
        "dir": "clap-larger-music",
        "repo_id": "laion/larger_clap_music_and_speech",
        "label": "New: CLAP music, 281 MB",
    },
}
DEFAULT_KEY = "fused"
AUDIO_MODEL_IDS = frozenset(m["model_id"] for m in MODELS.values())
_FILES = ("clap_audio.onnx", "clap_frontend.npz")
# Pinned commit: files never change under a running build
_HF_REPO = "Clap-onnx/sonaflow-clap-onnx"
_HF_REVISION = "3b20c6c9a3a0dd62ba643a4a1d1a35ce9140ce93"
_HF_BASE = f"https://huggingface.co/{_HF_REPO}/resolve/{_HF_REVISION}"

_dl_lock = threading.Lock()
_dl_state: dict[str, dict[str, Any]] = {}

_embedder: "ClapEmbedder | None" = None
_embedder_key: str | None = None
usage = UsageTracker()


def valid_key(key: str | None) -> str:
    return key if key in MODELS else DEFAULT_KEY


def key_for_model_id(model_id: str) -> str | None:
    for k, m in MODELS.items():
        if m["model_id"] == model_id:
            return k
    return None


def model_id_for(key: str | None) -> str:
    return MODELS[valid_key(key)]["model_id"]


def _cache_dir(key: str) -> Path:
    return settings.cache_dir / "models" / "clap-onnx" / MODELS[key]["dir"]


def _has_files(d: Path) -> bool:
    return all((d / f).is_file() for f in _FILES)


def model_dir(key: str | None = None) -> Path | None:
    d = _cache_dir(valid_key(key))
    return d if _has_files(d) else None


def is_ready(key: str | None = None) -> bool:
    return model_dir(key) is not None


def _state(key: str) -> dict[str, Any]:
    return _dl_state.setdefault(key, {
        "downloading": False, "error": "", "downloaded_bytes": 0, "total_bytes": 0, "speed_bps": 0.0,
    })


def status(key: str | None = None) -> dict[str, Any]:
    key = valid_key(key)
    d = model_dir(key)
    ready = d is not None
    st = _state(key)
    total = int(st["total_bytes"] or 0)
    done = int(st["downloaded_bytes"] or 0)
    if ready and not st["downloading"]:
        pct = 100.0
    else:
        pct = min(100.0, done * 100.0 / total) if total else 0.0
    return {
        "ok": True,
        "provider": "huggingface",
        "key": key,
        "model_id": MODELS[key]["model_id"],
        "repo_id": _HF_REPO,
        "ready": ready,
        "downloading": bool(st["downloading"]),
        "error": str(st["error"] or ""),
        "path": str(_cache_dir(key)),
        "downloaded_bytes": done,
        "total_bytes": total,
        "speed_bps": float(st["speed_bps"] or 0.0),
        "progress_pct": pct,
        "active_device": "cpu" if (_embedder is not None and _embedder_key == key) else "",
        "cuda_available": False,
    }


def _sha256(path: Path) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _download(key: str) -> None:
    import httpx
    st = _state(key)
    name = MODELS[key]["dir"]
    final = _cache_dir(key)
    tmp = final.with_name(final.name + ".part")
    try:
        shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True, exist_ok=True)
        with httpx.Client(follow_redirects=True, timeout=httpx.Timeout(30.0, read=120.0)) as client:
            r = client.get(f"{_HF_BASE}/{name}/manifest.json")
            r.raise_for_status()
            manifest = r.json()
            (tmp / "manifest.json").write_bytes(r.content)
            sums: dict[str, str] = manifest.get("files") or {}
            sizes = {}
            for f in _FILES:
                h = client.head(f"{_HF_BASE}/{name}/{f}")
                sizes[f] = int(h.headers.get("x-linked-size") or h.headers.get("content-length") or 0)
            st["total_bytes"] = sum(sizes.values())
            last_t, last_b = time.monotonic(), 0
            for f in _FILES:
                log.debug("CLAP %s: downloading %s", key, f)
                with client.stream("GET", f"{_HF_BASE}/{name}/{f}") as resp:
                    resp.raise_for_status()
                    with open(tmp / f, "wb") as out:
                        for chunk in resp.iter_bytes(1 << 20):
                            out.write(chunk)
                            st["downloaded_bytes"] += len(chunk)
                            now = time.monotonic()
                            if now - last_t >= 0.5:
                                inst = (st["downloaded_bytes"] - last_b) / (now - last_t)
                                st["speed_bps"] = 0.3 * inst + 0.7 * float(st["speed_bps"] or 0.0)
                                last_t, last_b = now, st["downloaded_bytes"]
                want = sums.get(f)
                if want and _sha256(tmp / f) != want:
                    raise RuntimeError(f"Checksum mismatch for {f}")
        shutil.rmtree(final, ignore_errors=True)
        tmp.rename(final)
        log.info("CLAP %s downloaded to %s", key, final)
    except Exception as e:
        log.error("CLAP %s download failed: %s", key, e)
        st["error"] = str(e) or e.__class__.__name__
        shutil.rmtree(tmp, ignore_errors=True)
    finally:
        st["downloading"] = False
        st["speed_bps"] = 0.0


def ensure_download_started(key: str | None = None) -> dict[str, Any]:
    key = valid_key(key)
    if is_ready(key):
        return {"ok": True, "started": False, "ready": True}
    with _dl_lock:
        st = _state(key)
        if st["downloading"]:
            return {"ok": True, "started": False, "downloading": True}
        st.update(downloading=True, error="", downloaded_bytes=0, total_bytes=0, speed_bps=0.0)
    threading.Thread(target=_download, args=(key,), name=f"clap-download-{key}", daemon=True).start()
    return {"ok": True, "started": True}


def delete_model(key: str | None = None) -> dict[str, Any]:
    key = valid_key(key)
    if _state(key)["downloading"]:
        return {"ok": False, "error": "Download in progress"}
    if _embedder_key == key:
        unload_embedder()
    d = _cache_dir(key)
    if d.is_dir():
        try:
            shutil.rmtree(d)
        except Exception as e:
            log.error("Failed to delete %s: %s", d, e)
    _dl_state.pop(key, None)
    return {"ok": True}


def _ffprobe_path() -> str:
    return str(settings.ffmpeg_path).replace("ffmpeg", "ffprobe")


@dataclass
class ClapEmbedder:
    session: Any
    window: np.ndarray
    mel_filters: np.ndarray
    fusion: bool
    key: str
    device: str = "cpu"
    sample_rate: int = clap_frontend.SAMPLE_RATE

    def _decode(self, file_path: str, offset_sec: float, duration_sec: float) -> np.ndarray | None:
        args = [
            settings.ffmpeg_path, "-hide_banner", "-loglevel", "error", "-nostdin", "-nostats",
            "-threads", str(settings.ffmpeg_threads),
            "-ss", f"{max(0.0, float(offset_sec)):.3f}", "-t", f"{max(0.1, float(duration_sec)):.3f}",
            "-i", file_path, "-vn", "-ac", "1", "-ar", str(self.sample_rate), "-f", "f32le", "pipe:1",
        ]
        try:
            proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
        except Exception:
            return None
        if proc.returncode != 0 or not proc.stdout:
            return None
        audio = np.frombuffer(proc.stdout, dtype=np.float32)
        return audio if audio.size else None

    def _duration(self, file_path: str) -> float:
        try:
            proc = subprocess.run(
                [_ffprobe_path(), "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=noprint_wrappers=1:nokey=1", file_path],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False,
            )
            if proc.returncode == 0 and proc.stdout:
                return float(proc.stdout.decode().strip())
        except Exception:
            pass
        return 0.0

    def _inputs(self, audio: np.ndarray) -> list[np.ndarray]:
        if self.fusion:
            return [clap_frontend.input_features(audio, self.window, self.mel_filters, fusion=True)]
        # 10 s model: both halves of the 20 s window, a short tail is dropped
        out = []
        n = clap_frontend.MAX_SAMPLES
        for start in range(0, audio.shape[0], n):
            part = audio[start:start + n]
            if start and part.shape[0] < 2 * self.sample_rate:
                break
            out.append(clap_frontend.input_features(part, self.window, self.mel_filters, fusion=False))
        return out

    def embed_file(self, file_path: str) -> np.ndarray:
        with usage.use():
            return self._embed_file(file_path)

    def _embed_file(self, file_path: str) -> np.ndarray:
        window_sec = 20.0
        max_samples = int(self.sample_rate * window_sec)
        total_sec = self._duration(file_path)

        # Adaptive coverage: ~1 window per 2 minutes, clamped to [3, 10] windows.
        if total_sec <= (window_sec + 2.0):
            offsets = [0.0]
        else:
            n_windows = max(3, min(10, int(round(total_sec / 120.0))))
            last_start = max(0.0, total_sec - window_sec)
            offsets = sorted({round(last_start * i / (n_windows - 1), 3) for i in range(n_windows)})

        vectors: list[np.ndarray] = []
        for off in offsets:
            audio = self._decode(file_path, float(off), window_sec)
            if audio is None or audio.shape[0] > max_samples * 2:
                continue
            audio = audio[:max_samples]
            # Corrupt decoder output lands far outside [-1, 1]
            if not np.all(np.isfinite(audio)) or float(np.max(np.abs(audio))) > 32.0:
                log.debug("CLAP skip out-of-range audio for %s (offset %.1f)", file_path, off)
                continue
            try:
                for feats in self._inputs(audio):
                    out = self.session.run(None, {"input_features": feats[None].astype(np.float32)})[0]
                    vectors.append(np.asarray(out[0], dtype=np.float32))
            except Exception as e:
                log.warning("CLAP inference failed for %s: %s", file_path, e)

        if not vectors:
            return np.zeros((512,), dtype=np.float32)
        vec = np.mean(np.stack(vectors, axis=0), axis=0).astype(np.float32)
        norm = float(np.linalg.norm(vec))
        if norm <= 1e-8:
            return np.zeros((512,), dtype=np.float32)
        return vec / norm


def unload_embedder() -> None:
    """Free the loaded model (called when a run finishes or after idle)."""
    import model_idle
    global _embedder, _embedder_key
    had = _embedder is not None
    _embedder = None
    _embedder_key = None
    if had:
        model_idle.release_freed_memory()
        model_idle.mark_unloaded()


def get_embedder(key: str | None = None) -> ClapEmbedder:
    global _embedder, _embedder_key
    key = valid_key(key)
    usage.touch()
    if _embedder is not None and _embedder_key == key:
        return _embedder
    d = model_dir(key)
    if d is None:
        raise RuntimeError("CLAP model is not installed")
    try:
        import onnxruntime as ort
    except Exception as e:
        raise RuntimeError(f"Missing CLAP runtime dependencies: {e}") from e
    unload_embedder()
    opts = ort.SessionOptions()
    # Leave cores for serving: a full-width inference starves the event loop.
    opts.intra_op_num_threads = max(1, (os.cpu_count() or 4) - 2)
    opts.inter_op_num_threads = 1
    session = ort.InferenceSession(str(d / "clap_audio.onnx"), sess_options=opts, providers=["CPUExecutionProvider"])
    front = np.load(d / "clap_frontend.npz")
    fusion = True
    try:
        fusion = bool(json.loads((d / "manifest.json").read_text(encoding="utf-8")).get("fusion", True))
    except Exception:
        fusion = session.get_inputs()[0].shape[1] == 4
    _embedder = ClapEmbedder(session=session, window=front["window"], mel_filters=front["mel_filters"], fusion=fusion, key=key)
    _embedder_key = key
    log.info("CLAP %s loaded from %s", key, d)
    return _embedder
