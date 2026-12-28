"""
Queue of tracks being added to the library.

- asyncio.Queue + semaphore for parallelism
- in-memory task state (dict)
- pub/sub for WebSocket: a subscriber gets the updates of its own user's tasks

No Redis, single process. Restarting uvicorn loses "queued"/"downloading"
tasks. A dump to tasks.json could be added later if needed.
"""
from __future__ import annotations

import asyncio
import logging
import os
import shutil
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

import aiosqlite
from config import settings
from db import DOWNLOAD_UPSERT_SQL
import storage
import remote_media
from ingest import AcquisitionError
from ingest.organizer import build_dest_path
from ingest.tagger import fetch_cover, fetch_fallback_cover, tag_file
from models import DownloadRequest, DownloadTask, Track

log = logging.getLogger(__name__)

MAX_CONCURRENT = max(1, (os.cpu_count() or 2) // 2)


@dataclass
class _Job:
    task: DownloadTask
    req: DownloadRequest
    subscribers: list = field(default_factory=list)


class DownloadManager:
    def __init__(self) -> None:
        self._jobs: dict[str, _Job] = {}
        self._queue: asyncio.Queue[str] = asyncio.Queue()
        self._workers: list[asyncio.Task] = []
        self._event_subs: dict[asyncio.Queue, int] = {}  # queue -> user id
        self._sem = asyncio.Semaphore(MAX_CONCURRENT)

    # ---------- lifecycle ----------

    async def start(self, n: int = MAX_CONCURRENT) -> None:
        for i in range(n):
            self._workers.append(asyncio.create_task(self._worker(i)))
        self._workers.append(asyncio.create_task(self._cleanup_worker()))
        log.info("DownloadManager: %d workers started", n)

    async def stop(self) -> None:
        for w in self._workers:
            w.cancel()
        for w in self._workers:
            try:
                await w
            except asyncio.CancelledError:
                pass
        self._workers.clear()

    # ---------- API ----------

    def enqueue(self, req: DownloadRequest, user_id: Optional[int] = None) -> DownloadTask:
        task_id = uuid.uuid4().hex[:12]
        task = DownloadTask(
            task_id=task_id,
            track=req.track,
            format=req.format,
            user_id=user_id,
            status="queued",
            progress=0.0,
            created_at=time.time(),
        )
        self._jobs[task_id] = _Job(task=task, req=req)
        self._queue.put_nowait(task_id)
        # Sync broadcast may run from any context — wrap it in a task
        asyncio.create_task(self._broadcast(task))
        return task

    def get(self, task_id: str) -> Optional[DownloadTask]:
        job = self._jobs.get(task_id)
        return job.task if job else None

    def has_work(self) -> bool:
        return any(j.task.status not in ("done", "failed") for j in self._jobs.values())

    def tasks_of(self, user_id: int) -> list[DownloadTask]:
        return [j.task.for_client() for j in self._jobs.values() if j.task.user_id == user_id]

    # ---------- events / WS ----------

    def subscribe(self, user_id: int) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=100)
        self._event_subs[q] = user_id
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._event_subs.pop(q, None)

    async def _broadcast(self, task: DownloadTask) -> None:
        payload = task.for_client().model_dump()
        # Others only learn that the shared library grew, not whose track it was.
        notice = {"task_id": task.task_id, "status": "done"} if task.status == "done" else None
        dead: list[asyncio.Queue] = []
        for sub, user_id in self._event_subs.items():
            message = payload if user_id == task.user_id else notice
            if message is None:
                continue
            try:
                sub.put_nowait(message)
            except asyncio.QueueFull:
                dead.append(sub)
        for d in dead:
            self._event_subs.pop(d, None)

    # ---------- worker ----------

    async def _cleanup_worker(self) -> None:
        """Once an hour, removes finished/failed tasks older than 2 hours."""
        _TASK_TTL = 7200  # 2 hours
        _INTERVAL = 3600  # check once an hour
        while True:
            try:
                await asyncio.sleep(_INTERVAL)
                cutoff = time.time() - _TASK_TTL
                stale = [
                    tid for tid, job in self._jobs.items()
                    if job.task.status in ("done", "failed")
                    and (job.task.finished_at or 0) < cutoff
                ]
                for tid in stale:
                    del self._jobs[tid]
                if stale:
                    log.info("Cleanup: removed %d stale tasks", len(stale))
            except asyncio.CancelledError:
                return
            except Exception as e:
                log.warning("cleanup_worker error: %s", e)

    async def _worker(self, wid: int) -> None:
        log.info("worker-%d started", wid)
        while True:
            try:
                task_id = await self._queue.get()
            except asyncio.CancelledError:
                return

            async with self._sem:
                job = self._jobs.get(task_id)
                if not job:
                    continue
                try:
                    await self._process(job)
                except Exception as e:
                    log.exception("worker-%d: task %s crashed: %s", wid, task_id, e)
                    job.task.status = "failed"
                    job.task.error = f"{type(e).__name__}: {e}"
                    job.task.finished_at = time.time()
                    await self._broadcast(job.task)

    async def _process(self, job: _Job) -> None:
        if job.req.track.provider == "upload":
            await self._process_upload(job)
            return

        task = job.task
        req = job.req
        track = req.track

        from providers import registry as _registry
        remote = remote_media.service()
        if remote:
            await remote.prepare(track)
        prov = _registry.get(track.provider)

        # Provider-owned metadata enrichment (placeholder titles etc.)
        if prov and getattr(prov, "enrich_track", None):
            try:
                await prov.enrich_track(track)
                task.track = track
            except Exception as e:
                log.warning("Metadata enrichment failed for %s/%s: %s", track.provider, track.source_id, e)

        task.status = "downloading"
        task.progress = 0.0
        await self._broadcast(task)

        # Progress callback, closed over task
        async def on_progress(frac: float, status: str) -> None:
            task.progress = frac
            if status in ("downloading", "converting"):
                task.status = "downloading"
            await self._broadcast(task)

        # Look for a custom upload folder
        dl_base = settings.downloads_dir
        async with aiosqlite.connect(str(settings.database_path)) as db_tmp:
            row_root = await (await db_tmp.execute(
                "SELECT path FROM local_library_roots WHERE is_upload_target=1 AND is_enabled=1 LIMIT 1"
            )).fetchone()
            if row_root:
                dl_base = Path(row_root[0])

        dest = build_dest_path(track, dl_base, req.layout)


        # If save_to_disk=False, download to a temp folder
        tmp_dir = None
        if not req.save_to_disk:
            tmp_dir = tempfile.mkdtemp(prefix="sf_dl_")
            dest = Path(tmp_dir) / dest.name

        # A provider may save the track itself, everything else goes to the plugin service
        try:
            if prov and getattr(prov, "download_track", None):
                file_path = await prov.download_track(track, dest, req.format, req.mp3_bitrate, on_progress)
            elif remote:
                file_path = await remote.fetch(track, dest, req.format, req.mp3_bitrate, on_progress)
            else:
                raise AcquisitionError("No installed plugin can save this track")
        except AcquisitionError as e:
            if tmp_dir:
                shutil.rmtree(tmp_dir, ignore_errors=True)
            task.status = "failed"
            task.error = str(e)
            task.finished_at = time.time()
            await self._broadcast(task)
            return

        # Tags
        task.status = "tagging"
        task.progress = 0.99
        await self._broadcast(task)

        cover = await fetch_cover(track.cover_url)
        if not cover and track.artist and track.title:
            log.info("Original cover not found, asking the metadata module: %s - %s", track.artist, track.title)
            cover = await fetch_fallback_cover(track.artist, track.title)

        try:
            tag_file(file_path, track, cover)
        except Exception as e:
            log.warning("tagger failed: %s", e)

        # If saving to disk, write to the DB and index locally right away, without
        # waiting for the storages. This makes the track available in the player instantly.
        saved_path: Optional[Path] = file_path if req.save_to_disk else None
        if req.save_to_disk:
            task.file_path = str(saved_path)
            await self._record_download(task, req, saved_path, skip_file=False)

        refs = await self._store(task, req, file_path)

        # Storage-only: the file is no longer needed
        if tmp_dir:
            shutil.rmtree(tmp_dir, ignore_errors=True)

        task.status = "done"
        task.progress = 1.0
        task.finished_at = time.time()
        task.storage_refs = refs

        # If not saved to disk (storage only), write to the DB only now
        if not req.save_to_disk:
            await self._record_download(task, req, file_path, skip_file=True)
        await storage.save_refs_for(task.user_id, track, refs)

        # Invalidate the library cache — the new file should appear on the Downloads tab immediately.
        # Lazy import to avoid a circular dependency when queue is imported.
        try:
            import library
            library.invalidate_cache()
        except Exception:
            pass

        await self._broadcast(task)

    async def _process_upload(self, job: _Job) -> None:
        import shutil
        task = job.task
        req = job.req
        track = req.track

        task.status = "tagging"
        task.progress = 0.1
        await self._broadcast(task)

        src = Path(req.source_file)
        if not src.exists():
            task.status = "failed"
            task.error = "Source file not found"
            task.finished_at = time.time()
            await self._broadcast(task)
            return

        ext = src.suffix.lower()
        dest_base = build_dest_path(track, settings.downloads_dir, req.layout)
        dest = dest_base.with_suffix(ext)
        dest.parent.mkdir(parents=True, exist_ok=True)

        if dest.exists():
            stem = dest_base.stem
            i = 1
            while dest.exists():
                dest = dest_base.parent / f"{stem} ({i}){ext}"
                i += 1

        shutil.move(str(src), str(dest))
        file_path = dest
        try:
            src.parent.rmdir()
        except Exception:
            pass

        task.progress = 0.6
        await self._broadcast(task)

        refs = await self._store(task, req, file_path)

        task.status = "done"
        task.progress = 1.0
        task.file_path = str(file_path)
        task.finished_at = time.time()
        task.storage_refs = refs

        await self._record_download(task, req, file_path)
        await storage.save_refs_for(task.user_id, track, refs)

        if req.label_id:
            try:
                async with aiosqlite.connect(str(settings.database_path)) as db:
                    row = await (await db.execute(
                        "SELECT id FROM downloads WHERE user_id=? AND provider=? AND source_id=?",
                        (task.user_id, track.provider, track.source_id),
                    )).fetchone()
                    if row:
                        await db.execute(
                            "INSERT OR IGNORE INTO track_labels (download_id, label_id) VALUES (?, ?)",
                            (row[0], req.label_id),
                        )
                        await db.commit()
            except Exception as e:
                log.warning("label assignment failed after upload: %s", e)

        try:
            import library
            library.invalidate_cache()
        except Exception:
            pass

        await self._broadcast(task)

    async def _store(self, task: DownloadTask, req: DownloadRequest, file_path: Path) -> dict[str, str]:
        """Hand the file to the storages the request asked for (see storage.py)."""
        if not req.store_to:
            return {}
        task.status = "uploading"
        await self._broadcast(task)
        return await storage.store_to(req.store_to, file_path, task.track, task.user_id)

    async def _record_download(self, task: DownloadTask, req: DownloadRequest, file_path: Path, skip_file: bool = False, _attempt: int = 0) -> None:
        """Write a completed download to the downloads table."""
        try:
            import aiosqlite
            from config import settings as _s
            from library import calculate_fast_hash
            track = task.track

            rel_path = None
            file_size = None
            f_hash = None
            if not skip_file and file_path and file_path.exists():
                try:
                    rel_path = file_path.relative_to(_s.downloads_dir).as_posix()
                except ValueError:
                    rel_path = file_path.as_posix()
                file_size = file_path.stat().st_size
                f_hash = calculate_fast_hash(file_path)


            async with aiosqlite.connect(str(_s.database_path)) as db:
                db.row_factory = aiosqlite.Row
                await db.execute("PRAGMA foreign_keys=ON")
                await db.execute("PRAGMA busy_timeout=30000")
                await (await db.execute(
                    DOWNLOAD_UPSERT_SQL,
                    (task.user_id, track.provider, track.source_id,
                     track.title, track.artist, track.album,
                     track.year, track.duration, req.format,
                     rel_path, file_size, track.cover_url, f_hash),
                )).fetchone()
                await db.commit()

                # Index the new file into the downloads root so it shows up
                # immediately without a full disk scan.
                if not skip_file and rel_path and file_path and file_path.exists():
                    try:
                        import local_library
                        root_id = await local_library.ensure_downloads_root(db)
                        await local_library.upsert_one(db, root_id, file_path)
                    except Exception as e:
                        log.warning("Failed to index the download: %s", e)
                else:
                    log.debug(
                        "download not indexed: skip_file=%s rel_path=%s file_path=%s exists=%s",
                        skip_file, rel_path, file_path,
                        file_path.exists() if file_path else False,
                    )
        except Exception as e:
            # A busy database (other writers on a slow disk) must not lose the row: the
            # upsert is idempotent, so a retry is safe.
            if "locked" in str(e) and _attempt < 3:
                log.warning("downloads write hit a locked database, retry %d: %s", _attempt + 1, task.track.source_id)
                await asyncio.sleep(2 * (_attempt + 1))
                return await self._record_download(task, req, file_path, skip_file, _attempt + 1)
            log.warning("Error writing to downloads: %s", e)


manager = DownloadManager()
