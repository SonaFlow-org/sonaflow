"""Static waveform, the wide-bar kind, for files the server can read.

ffmpeg decodes the file to 4 kHz mono PCM and the stream is folded into 50 ms
energy cells as it arrives, so a three-hour mix costs a few megabytes of cells
rather than the whole decode in memory. Cells are re-binned to POINTS RMS
values, normalised to the loudest one and kept as bytes 0..255.

They are stored in `track_waveforms`, one row per track, roughly a kilobyte
each: a cleared cache directory must not cost hours of decoding again, and a
database backup carries the peaks with the library. size and mtime in the row
are the freshness check. The old JSON cache is still read once per file and
imported, so upgrading costs no decodes. One decode per file at a time;
parallel requests for the same file wait on the same task.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import subprocess
import threading
from dataclasses import dataclass, field
from pathlib import Path

import aiosqlite
import numpy as np

from config import settings

log = logging.getLogger("sonaflow.waveform")

_DEBUG = os.getenv("SF_DEBUG_WAVEFORM", "0").lower() in ("1", "true", "yes")

POINTS = 1024
SAMPLE_RATE = 4000
CELL = 200                              # samples per cell: 50 ms at 4 kHz
_CHUNK_BYTES = CELL * 2 * 4096          # whole cells per read (s16 = 2 bytes)
_TIMEOUT_S = 180
_CURVE = 0.7                            # lifts quiet passages so they stay visible
_MAX_PARALLEL = 2
# A single unreadable file used to hold the whole pass: ffmpeg's own watchdog
# only fires after _TIMEOUT_S, and the batch waited for it either way.
_FILE_TIMEOUT_S = 90

_semaphore: asyncio.Semaphore | None = None
_inflight: dict[str, asyncio.Task] = {}


# root_id of a file in the downloads folder: it belongs to no library root
DOWNLOADS_ROOT = 0


class FfmpegMissing(RuntimeError):
    pass


def dlog(msg: str, *args) -> None:
    """Single switch for this module's debug trail (SF_DEBUG_WAVEFORM=1)."""
    if _DEBUG:
        log.info("waveform: " + msg, *args)


def cache_dir() -> Path:
    return settings.cache_dir / "waveforms"


def cache_key(path: Path) -> str:
    st = path.stat()
    return _legacy_key(path, st.st_size, st.st_mtime)


def _legacy_key(path: Path, size: int, mtime: float) -> str:
    """Name of the pre-database JSON cache file, still read once per track."""
    raw = f"{path.resolve()}|{size}|{int(mtime)}"
    return hashlib.sha1(raw.encode("utf-8", "surrogatepass")).hexdigest()


def _decode_cells(path: Path) -> np.ndarray:
    """Sum of squares per cell, streamed straight from ffmpeg's stdout."""
    args = [
        settings.ffmpeg_path,
        "-hide_banner", "-loglevel", "error", "-nostdin",
        "-threads", "1",
        "-i", str(path),
        "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE),
        "-f", "s16le", "-",
    ]
    try:
        proc = subprocess.Popen(
            args,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except FileNotFoundError as exc:
        raise FfmpegMissing(settings.ffmpeg_path) from exc

    watchdog = threading.Timer(_TIMEOUT_S, proc.kill)
    watchdog.daemon = True
    watchdog.start()
    cells: list[np.ndarray] = []
    tail = b""
    try:
        while True:
            buf = proc.stdout.read(_CHUNK_BYTES)
            if not buf:
                break
            buf = tail + buf
            usable = len(buf) - len(buf) % (CELL * 2)
            tail = buf[usable:]
            if usable:
                s = np.frombuffer(buf, dtype=np.int16, count=usable // 2).astype(np.float32)
                cells.append(np.square(s).reshape(-1, CELL).sum(axis=1))
        if len(tail) >= 4:
            s = np.frombuffer(tail, dtype=np.int16, count=len(tail) // 2).astype(np.float32)
            cells.append(np.array([np.square(s).sum() * (CELL / s.size)], dtype=np.float32))
        err = proc.stderr.read()
        rc = proc.wait(timeout=10)
    finally:
        watchdog.cancel()
        if proc.poll() is None:
            proc.kill()
    if rc != 0 and not cells:
        raise RuntimeError(f"ffmpeg rc={rc}: {err.decode('utf-8', 'replace').strip()[:300]}")
    if rc != 0:
        dlog("ffmpeg rc=%s on %s, keeping %d cells", rc, path.name, sum(c.size for c in cells))
    return np.concatenate(cells) if cells else np.zeros(0, dtype=np.float32)


def _fold(cells: np.ndarray, points: int = POINTS) -> list[int]:
    if cells.size == 0:
        return [0] * points
    if cells.size >= points:
        edges = np.linspace(0, cells.size, points + 1).astype(np.int64)
        sums = np.add.reduceat(cells.astype(np.float64), edges[:-1])
        counts = np.diff(edges)
        rms = np.sqrt(sums / (counts * CELL))
    else:
        idx = (np.arange(points) * cells.size) // points
        rms = np.sqrt(cells[idx] / CELL)
    peak = float(rms.max())
    if peak <= 0:
        return [0] * points
    shaped = np.power(rms / peak, _CURVE)
    return np.clip(np.rint(shaped * 255), 0, 255).astype(np.uint8).tolist()


def _compute(path: Path) -> dict:
    cells = _decode_cells(path)
    return {"n": POINTS, "peaks": _fold(cells)}


def _as_payload(blob: bytes) -> dict:
    return {"n": len(blob), "peaks": list(blob)}


async def load_row(root_id: int, rel_path: str, size: int, mtime: float) -> dict | None:
    """Stored peaks for this exact file revision, or None."""
    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            await db.execute("PRAGMA busy_timeout=5000")
            row = await (await db.execute(
                "SELECT peaks, points FROM track_waveforms"
                " WHERE root_id = ? AND rel_path = ? AND size = ? AND ABS(mtime - ?) < 1",
                (root_id, rel_path, size, mtime),
            )).fetchone()
    except Exception as exc:  # noqa: BLE001
        log.warning("waveform: database read failed: %s", exc)
        return None
    if not row or not row[0] or row[1] != POINTS:
        return None
    dlog("db hit %s/%s", root_id, rel_path)
    return _as_payload(bytes(row[0]))


async def store_row(root_id: int, rel_path: str, size: int, mtime: float, data: dict) -> None:
    peaks = data.get("peaks") or []
    if len(peaks) != POINTS:
        return
    blob = bytes(bytearray(peaks))
    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            await db.execute("PRAGMA busy_timeout=15000")
            await db.execute(
                "INSERT INTO track_waveforms(root_id, rel_path, size, mtime, points, peaks)"
                " VALUES (?,?,?,?,?,?)"
                " ON CONFLICT(root_id, rel_path) DO UPDATE SET"
                "   size=excluded.size, mtime=excluded.mtime, points=excluded.points,"
                "   peaks=excluded.peaks, created_at=CURRENT_TIMESTAMP",
                (root_id, rel_path, size, mtime, POINTS, blob),
            )
            await db.commit()
        dlog("db store %s/%s", root_id, rel_path)
    except Exception as exc:  # noqa: BLE001
        log.warning("waveform: database write failed: %s", exc)


def _read_json(target: Path) -> dict | None:
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except Exception:
        return None
    peaks = data.get("peaks") if isinstance(data, dict) else None
    return data if isinstance(peaks, list) and len(peaks) == POINTS else None


def _sem() -> asyncio.Semaphore:
    global _semaphore
    if _semaphore is None:
        _semaphore = asyncio.Semaphore(_MAX_PARALLEL)
    return _semaphore


async def _build_and_store(path: Path, root_id: int, rel_path: str,
                           size: int, mtime: float, key: str) -> dict:
    """Import the legacy JSON cache if it is there, otherwise decode; either
    way the result lands in the database."""
    legacy = cache_dir() / f"{key}.json"
    data = None
    if legacy.exists():
        data = await asyncio.to_thread(_read_json, legacy)
        if data is not None:
            dlog("imported legacy cache for %s", path.name)
    if data is None:
        async with _sem():
            dlog("decode start %s", path.name)
            data = await asyncio.to_thread(_compute, path)
        dlog("decode done %s", path.name)
    await store_row(root_id, rel_path, size, mtime, data)
    return data


async def get_peaks(path: Path, root_id: int, rel_path: str) -> dict:
    """Peaks for this file: stored row first, then one decode shared by every
    caller waiting on the same track."""
    st = await asyncio.to_thread(path.stat)
    size, mtime = st.st_size, st.st_mtime
    stored = await load_row(root_id, rel_path, size, mtime)
    if stored is not None:
        return stored

    key = _legacy_key(path, size, mtime)
    slot = f"{root_id}\0{rel_path}"
    task = _inflight.get(slot)
    if task is None:
        task = asyncio.create_task(_build_and_store(path, root_id, rel_path, size, mtime, key))
        _inflight[slot] = task
        task.add_done_callback(lambda _t, k=slot: _inflight.pop(k, None))
    # shield: a client that disconnects cancels only its own wait, not the decode
    return await asyncio.shield(task)


@dataclass
class BackfillJob:
    """Progress of one root's decoding pass, read by the panel."""
    root_id: int
    total: int = 0
    done: int = 0
    failed: int = 0
    status: str = "starting"        # starting | running | done | cancelled | error
    error: str = ""
    current: str = ""               # what is being read right now, for the log
    cancel: asyncio.Event = field(default_factory=asyncio.Event)

    def as_dict(self) -> dict:
        return {"root_id": self.root_id, "total": self.total, "done": self.done,
                "failed": self.failed, "status": self.status, "error": self.error,
                "current": self.current}


_jobs: dict[int, BackfillJob] = {}


def job_state(root_id: int) -> dict | None:
    job = _jobs.get(root_id)
    return job.as_dict() if job else None


def is_running(root_id: int) -> bool:
    job = _jobs.get(root_id)
    return bool(job and job.status in ("starting", "running"))


def stop(root_id: int) -> bool:
    job = _jobs.get(root_id)
    if not job or job.status not in ("starting", "running"):
        return False
    job.cancel.set()
    return True


async def coverage(root_id: int) -> dict:
    """How much of a root already has peaks — the panel shows this even when
    no job is running, so 'nothing happens' is never a guess."""
    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            await db.execute("PRAGMA busy_timeout=5000")
            tracks = (await (await db.execute(
                "SELECT COUNT(*) FROM local_library_tracks"
                " WHERE root_id = ? AND is_deleted = FALSE", (root_id,)
            )).fetchone())[0]
            stored = (await (await db.execute(
                "SELECT COUNT(*) FROM local_library_tracks t JOIN track_waveforms w"
                "   ON w.root_id = t.root_id AND w.rel_path = t.rel_path"
                "  AND w.size = t.size AND ABS(w.mtime - t.mtime) < 1"
                " WHERE t.root_id = ? AND t.is_deleted = FALSE", (root_id,)
            )).fetchone())[0]
    except Exception as exc:  # noqa: BLE001
        log.warning("waveform coverage failed: %s", exc)
        return {"tracks": 0, "stored": 0}
    return {"tracks": int(tracks), "stored": int(stored)}


async def stored_page(root_id: int, after: str, limit: int) -> list[tuple[str, bytes]]:
    """Stored peaks of a root, ordered by path so a client can resume from the
    last path it received. Only rows that still match the indexed file."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        await db.execute("PRAGMA busy_timeout=15000")
        rows = await (await db.execute(
            "SELECT w.rel_path, w.peaks FROM track_waveforms w"
            " JOIN local_library_tracks t"
            "   ON t.root_id = w.root_id AND t.rel_path = w.rel_path"
            "  AND t.size = w.size AND ABS(t.mtime - w.mtime) < 1"
            " WHERE w.root_id = ? AND t.is_deleted = FALSE AND w.rel_path > ?"
            " ORDER BY w.rel_path LIMIT ?",
            (root_id, after, max(1, min(limit, 2000))),
        )).fetchall()
    return [(r["rel_path"], bytes(r["peaks"])) for r in rows]


async def _pending(root_id: int) -> list[str]:
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        await db.execute("PRAGMA busy_timeout=15000")
        rows = await (await db.execute(
            "SELECT t.rel_path FROM local_library_tracks t"
            " LEFT JOIN track_waveforms w"
            "   ON w.root_id = t.root_id AND w.rel_path = t.rel_path"
            "   AND w.size = t.size AND ABS(w.mtime - t.mtime) < 1"
            " WHERE t.root_id = ? AND t.is_deleted = FALSE AND w.rel_path IS NULL",
            (root_id,),
        )).fetchall()
    return [r["rel_path"] for r in rows]


async def _decode_one(job: BackfillJob, root: Path, rel: str) -> None:
    """One file, with a ceiling: a track that will not decode is counted as
    failed and the pass moves on."""
    job.current = rel
    try:
        await asyncio.wait_for(get_peaks(root / rel, job.root_id, rel), _FILE_TIMEOUT_S)
        job.done += 1
    except asyncio.TimeoutError:
        job.failed += 1
        log.warning("waveform: %s did not decode within %ss, skipped", rel, _FILE_TIMEOUT_S)
    except FfmpegMissing:
        raise
    except Exception as exc:  # noqa: BLE001
        job.failed += 1
        dlog("backfill skipped %s: %s", rel, exc)


async def _run_backfill(job: BackfillJob, root: Path) -> None:
    try:
        pending = await _pending(job.root_id)
        job.total = len(pending)
        job.status = "running"
        if not pending:
            job.status = "done"
            log.info("waveform backfill: root %s is already complete", job.root_id)
            return
        log.info("waveform backfill: %d track(s) to decode in root %s", job.total, job.root_id)
        for start in range(0, len(pending), _MAX_PARALLEL):
            if job.cancel.is_set():
                job.status = "cancelled"
                log.info("waveform backfill: cancelled at %d/%d", job.done, job.total)
                return
            chunk = pending[start:start + _MAX_PARALLEL]
            batch = asyncio.gather(*(_decode_one(job, root, rel) for rel in chunk))
            waiter = asyncio.create_task(job.cancel.wait())
            # Cancel is answered at once instead of after the batch: a file that
            # hangs must not keep the button dead.
            finished, _ = await asyncio.wait({batch, waiter},
                                             return_when=asyncio.FIRST_COMPLETED)
            if waiter in finished:
                batch.cancel()
                job.status = "cancelled"
                log.info("waveform backfill: cancelled at %d/%d", job.done, job.total)
                return
            waiter.cancel()
            try:
                await batch
            except FfmpegMissing:
                job.status = "error"
                job.error = "ffmpeg is not available"
                log.warning("waveform backfill stopped: ffmpeg is not available")
                return
            except Exception as exc:  # noqa: BLE001
                dlog("backfill batch error: %s", exc)
            # let playback and live requests through between batches
            await asyncio.sleep(0)
        job.status = "done"
        job.current = ""
        log.info("waveform backfill: %d done, %d failed, root %s", job.done, job.failed, job.root_id)
    except Exception as exc:  # noqa: BLE001
        job.status = "error"
        job.error = str(exc)[:200]
        log.exception("waveform backfill failed for root %s", job.root_id)


async def backfill_root(root_id: int, root: Path) -> dict:
    """Decode what a scan indexed, so the first play draws instantly. Runs at
    the same two-at-a-time limit as live requests and skips what is stored,
    which makes a repeated scan nearly free."""
    if is_running(root_id):
        return _jobs[root_id].as_dict()
    job = BackfillJob(root_id=root_id)
    _jobs[root_id] = job
    asyncio.create_task(_run_backfill(job, root))
    return job.as_dict()


def start_backfill(root_id: int, root: Path) -> None:
    """Fire and forget: a scan should not wait for the decoding to finish."""
    asyncio.create_task(backfill_root(root_id, root))
