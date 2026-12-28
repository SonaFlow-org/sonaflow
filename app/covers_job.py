"""Batch generation of covers for a library folder.

Rendering is pure CPU, so it runs in a process pool: threads would serialise on
the GIL and, worse, stall the event loop for minutes. The parent process only
collects work, writes results and reports progress.

Resuming is free rather than journalled — "incremental" means "no row in
generated_covers yet", so a killed job, a closed tab or a server restart simply
continues where it stopped.
"""
import asyncio
import base64
import logging
import multiprocessing
import os
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Optional

import aiosqlite
import numpy as np

import covers_store
from config import settings
from covers.meta import meta_for
from covers.seed import Traits, seed_of, traits_from_vectors

log = logging.getLogger("covers.job")

CLAP_PREFIX = "clap-audio"
MASTER_SIZE = 1024
PREVIEW_SIZE = 384
# Sizes the UI asks for. Built here, where a render already costs CPU, so that
# serving a cover during playback is a plain file read.
SERVED_VARIANTS = ("thumb", "medium")
# Vectors per album: the centroid stops moving long before this, and every extra
# row is 2 KB pulled out of SQLite for nothing.
VECTORS_PER_ALBUM = 4


async def warm_variants(file_rel: str) -> None:
    import image_cache
    for variant in SERVED_VARIANTS:
        try:
            await image_cache.get_generated_cover(file_rel, variant)
        except Exception as exc:
            log.debug("variant warm failed for %s/%s: %s", file_rel, variant, exc)


async def warm_missing_variants() -> dict:
    """Backfill variants for masters drawn before they were built up front."""
    import image_cache
    # Own writable connection: the shared reader is query_only, and a DELETE on
    # it used to abort this whole pass before a single variant was warmed.
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        await db.execute("PRAGMA busy_timeout=15000")
        rows = await (await db.execute(
            "SELECT root_id, album_key, file_rel FROM generated_covers"
        )).fetchall()
        # One query instead of a lookup per master: on a warmed instance this
        # whole pass then costs nothing at startup.
        cached = {
            (r["source_ref"], r["key"].split("_", 2)[1])
            for r in await (await db.execute(
                "SELECT key, source_ref FROM image_cache"
                " WHERE source_type='generated' AND file_path IS NOT NULL"
            )).fetchall()
        }
        cached_refs = {ref for ref, _ in cached}
        # One pass over the masters directory in a thread: a stat per row on the
        # event loop stalled playback on big libraries.
        on_disk = await asyncio.to_thread(
            lambda: {r["file_rel"] for r in rows if covers_store.absolute(r["file_rel"]).is_file()}
        )
        # A persisted DB can outlive an old/unmounted generated_covers directory.
        # A row whose variants are still cached keeps serving real art, so only
        # the ones nothing can answer are dropped, letting generation redraw them.
        orphans = [
            r for r in rows
            if r["file_rel"] not in cached_refs and r["file_rel"] not in on_disk
        ]
        if orphans:
            await db.executemany(
                "DELETE FROM generated_covers WHERE root_id = ? AND album_key = ? AND file_rel = ?",
                [(r["root_id"], r["album_key"], r["file_rel"]) for r in orphans],
            )
            await db.commit()
            log.warning("pruned %d generated-cover rows with no master and no cached variant",
                        len(orphans))
            dropped = {(r["root_id"], r["album_key"]) for r in orphans}
            rows = [r for r in rows if (r["root_id"], r["album_key"]) not in dropped]
        # Only masters still on disk can produce a variant; asking for the rest
        # would just log a failure per missing file.
        todo = [
            (r["file_rel"], variant)
            for r in rows
            for variant in SERVED_VARIANTS
            if (r["file_rel"], variant) not in cached and r["file_rel"] in on_disk
        ]
    if not todo:
        return {"warmed": 0, "failed": 0, "pruned": len(orphans), "masters": len(rows)}

    done = 0
    failed = 0
    pending = iter(todo)

    async def _worker() -> None:
        nonlocal done, failed
        for file_rel, variant in pending:
            try:
                img = await image_cache.get_generated_cover(file_rel, variant)
                if img:
                    done += 1
                else:
                    failed += 1
                    log.warning("generated cover variant missing: %s/%s", file_rel, variant)
            except Exception as exc:
                failed += 1
                log.debug("variant warm failed for %s/%s: %s", file_rel, variant, exc)

    await asyncio.gather(*[_worker() for _ in range(4)])
    log.info("generated cover variants warmed: %d of %d (%d failed, %d pruned)",
             done, len(todo), failed, len(orphans))
    return {"warmed": done, "failed": failed, "pruned": len(orphans),
            "masters": len(rows)}


def start_variant_warmup() -> None:
    asyncio.create_task(warm_missing_variants())


def worker_count() -> int:
    return max(1, min(8, (os.cpu_count() or 2) - 1))


_executor: Optional[ProcessPoolExecutor] = None


def _pool() -> ProcessPoolExecutor:
    global _executor
    if _executor is None:
        # spawn on every platform: fork inside a running event loop with live
        # threads and sqlite handles is a well-known way to inherit a wedged
        # child. Workers are long-lived, so the extra startup is paid once.
        _executor = ProcessPoolExecutor(max_workers=worker_count(),
                                        mp_context=multiprocessing.get_context("spawn"))
        log.info("cover render pool started with %d workers", worker_count())
    return _executor


def shutdown_pool() -> None:
    global _executor
    if _executor is not None:
        _executor.shutdown(wait=False, cancel_futures=True)
        _executor = None


# --------------------------------------------------------------------------
# work items
# --------------------------------------------------------------------------

@dataclass
class AlbumWork:
    key: str
    artist: str
    album: str
    title: str
    traits: tuple            # (mood, energy, density, warmth, source)
    style: Optional[str]


from covers.worker import render_album as _render_album  # runs in the pool


async def render_adhoc(row: dict, size: int = MASTER_SIZE) -> Optional[bytes]:
    """Deterministic render for a track without a library row (APK device tracks).

    Same key -> same seed -> same picture as a server-side generation would
    produce; traits come from the hash since there are no CLAP vectors here.
    """
    from covers.seed import seed_of, traits_from_hash
    meta = meta_for(row)
    t = traits_from_hash(seed_of(meta.key))
    loop = asyncio.get_running_loop()
    try:
        _key, data, _info = await loop.run_in_executor(
            _pool(), _render_album,
            (meta.key, meta.artist, meta.album, meta.title,
             (t.mood, t.energy, t.density, t.warmth, t.source), None, size))
        return data
    except Exception as e:
        log.warning("adhoc render failed for %r: %s", meta.key, e)
        return None


# --------------------------------------------------------------------------
# collecting
# --------------------------------------------------------------------------

async def xy_bounds(db: aiosqlite.Connection) -> Optional[tuple[float, float, float, float]]:
    """Percentile bounds of the CLAP map. Outliers stretch the raw min/max so
    far that nearly every album collapses into the middle and gets the same
    palette, so 3/97 is what the traits are scaled against."""
    rows = await (await db.execute(
        "SELECT x, y FROM track_embeddings "
        "WHERE model_id LIKE ? AND vec_norm > 0 AND x IS NOT NULL AND y IS NOT NULL",
        (CLAP_PREFIX + "%",),
    )).fetchall()
    if len(rows) < 16:
        return None
    xs = np.fromiter((r["x"] for r in rows), dtype=np.float32, count=len(rows))
    ys = np.fromiter((r["y"] for r in rows), dtype=np.float32, count=len(rows))
    return (float(np.percentile(xs, 3)), float(np.percentile(xs, 97)),
            float(np.percentile(ys, 3)), float(np.percentile(ys, 97)))


async def collect_albums(db: aiosqlite.Connection, root_id: int, *,
                         mode: str = "incremental",
                         limit: Optional[int] = None) -> list[AlbumWork]:
    rows = await (await db.execute(
        """SELECT rel_path, folder_path, filename, artist, album, title
           FROM local_library_tracks
           WHERE root_id = ? AND has_cover = 0
             AND (is_deleted IS NULL OR is_deleted = 0)
           ORDER BY folder_path, rel_path""",
        (root_id,),
    )).fetchall()
    if not rows:
        return []

    grouped: dict[str, list[Any]] = {}
    for row in rows:
        grouped.setdefault(covers_store.album_key_of(row), []).append(row)

    existing: set[str] = set()
    if mode != "full":
        done = await (await db.execute(
            "SELECT album_key, file_rel FROM generated_covers WHERE root_id = ?", (root_id,)
        )).fetchall()
        existing = {
            r["album_key"] for r in done
            if covers_store.absolute(r["file_rel"]).is_file()
        }

    bounds = await xy_bounds(db)
    work: list[AlbumWork] = []
    for key, tracks in grouped.items():
        if key in existing:
            continue
        meta = meta_for(tracks[0])
        traits = await _traits_for(db, root_id, tracks, key, bounds)
        work.append(AlbumWork(key=key, artist=meta.artist, album=meta.album,
                              title=meta.title, traits=traits, style=None))
        if limit and len(work) >= limit:
            break
    return work


async def _traits_for(db: aiosqlite.Connection, root_id: int, tracks: list,
                      key: str, bounds) -> tuple:
    vectors, xy = [], None
    for row in tracks[:VECTORS_PER_ALBUM]:
        embedding = await (await db.execute(
            """SELECT vector_blob, x, y FROM track_embeddings
               WHERE root_id = ? AND rel_path = ? AND model_id LIKE ? AND vec_norm > 0
               LIMIT 1""",
            (root_id, row["rel_path"], CLAP_PREFIX + "%"),
        )).fetchone()
        if not embedding or not embedding["vector_blob"]:
            continue
        vectors.append(np.frombuffer(embedding["vector_blob"], dtype=np.float32))
        if xy is None and embedding["x"] is not None and embedding["y"] is not None:
            xy = (float(embedding["x"]), float(embedding["y"]))
    traits = traits_from_vectors(vectors, seed_of(key), xy, bounds)
    return (traits.mood, traits.energy, traits.density, traits.warmth, traits.source)


# --------------------------------------------------------------------------
# jobs
# --------------------------------------------------------------------------

@dataclass
class JobState:
    root_id: int
    style: str
    mode: str
    total: int = 0
    done: int = 0
    failed: int = 0
    status: str = "starting"     # starting | running | done | cancelled | error
    error: str = ""
    cancel: asyncio.Event = field(default_factory=asyncio.Event)

    def as_dict(self) -> dict:
        return {"root_id": self.root_id, "style": self.style, "mode": self.mode,
                "total": self.total, "done": self.done, "failed": self.failed,
                "status": self.status, "error": self.error}


_jobs: dict[int, JobState] = {}


def job_state(root_id: int) -> Optional[dict]:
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


async def start(root_id: int, style: str, mode: str) -> dict:
    if is_running(root_id):
        return _jobs[root_id].as_dict()
    job = JobState(root_id=root_id, style=style, mode=mode)
    _jobs[root_id] = job
    asyncio.create_task(_run(job))
    return job.as_dict()


async def _run(job: JobState) -> None:
    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            db.row_factory = aiosqlite.Row
            await db.execute("PRAGMA busy_timeout=15000")

            if job.mode == "full":
                await covers_store.delete_for_root(db, job.root_id)
                await db.commit()

            work = await collect_albums(db, job.root_id, mode=job.mode)
            job.total = len(work)
            job.status = "running"
            if not work:
                job.status = "done"
                return

            loop = asyncio.get_running_loop()
            pool = _pool()
            pending: dict[asyncio.Future, str] = {}
            queue = list(work)

            async def _drain(futures: list) -> None:
                for future in futures:
                    try:
                        key, data, info = await future
                    except Exception as exc:
                        job.failed += 1
                        log.warning("cover render failed: %s", exc)
                        continue
                    try:
                        file_rel = await covers_store.record(
                            db, job.root_id, key, data=data, seed=info["seed"],
                            style=info["style"], archetype=info["archetype"],
                            palette=info["palette"], source=info["source"],
                            width=MASTER_SIZE)
                        await db.commit()
                        await warm_variants(file_rel)
                        job.done += 1
                    except Exception as exc:
                        job.failed += 1
                        log.warning("cover store failed for %s: %s", key, exc)

            # Keep the pool fed a couple of items deep per worker instead of
            # submitting eight hundred futures at once.
            batch_size = worker_count() * 2
            while queue and not job.cancel.is_set():
                batch, queue = queue[:batch_size], queue[batch_size:]
                futures = [
                    loop.run_in_executor(pool, _render_album,
                                         (item.key, item.artist, item.album, item.title,
                                          item.traits, job.style, MASTER_SIZE))
                    for item in batch
                ]
                await _drain(futures)

            job.status = "cancelled" if job.cancel.is_set() else "done"
            log.info("cover job root=%s %s: %d done, %d failed",
                     job.root_id, job.status, job.done, job.failed)
    except Exception as exc:
        job.status = "error"
        job.error = str(exc)
        log.exception("cover job for root %s crashed", job.root_id)


# --------------------------------------------------------------------------
# single album (auto-generation after a download or upload)
# --------------------------------------------------------------------------

async def generate_for_track(db: aiosqlite.Connection, root_id: int, rel_path: str,
                             style: Optional[str] = None) -> Optional[str]:
    """Draw the cover for whichever album this track belongs to, unless it is
    already there. Returns the album key when something was drawn."""
    row = await (await db.execute(
        """SELECT rel_path, folder_path, filename, artist, album, title
           FROM local_library_tracks WHERE root_id = ? AND rel_path = ?""",
        (root_id, rel_path),
    )).fetchone()
    if not row:
        return None
    key = covers_store.album_key_of(row)
    if await covers_store.lookup(db, root_id, key):
        return None

    bounds = await xy_bounds(db)
    traits = await _traits_for(db, root_id, [row], key, bounds)
    meta = meta_for(row)
    # A thread, not the pool: one cover takes a third of a second, and spinning
    # up eight worker processes for a single download would cost far more than
    # the render itself.
    _, data, info = await asyncio.to_thread(
        _render_album,
        (key, meta.artist, meta.album, meta.title, traits, style, MASTER_SIZE))
    file_rel = await covers_store.record(db, root_id, key, data=data, seed=info["seed"],
                                         style=info["style"], archetype=info["archetype"],
                                         palette=info["palette"], source=info["source"],
                                         width=MASTER_SIZE)
    await db.commit()
    await warm_variants(file_rel)
    return key


# --------------------------------------------------------------------------
# preview
# --------------------------------------------------------------------------

async def preview(db: aiosqlite.Connection, root_id: int, styles: list[str],
                  per_style: int = 2) -> dict[str, list[str]]:
    """Small renders of real albums from this folder, one set per style, so the
    modal shows what the choice actually looks like on this music."""
    albums = await collect_albums(db, root_id, mode="full", limit=per_style)
    if not albums:
        return {style: [] for style in styles}

    loop = asyncio.get_running_loop()
    pool = _pool()
    jobs, index = [], []
    for style in styles:
        for album in albums:
            index.append(style)
            jobs.append(loop.run_in_executor(
                pool, _render_album,
                (album.key, album.artist, album.album, album.title,
                 album.traits, style, PREVIEW_SIZE)))

    out: dict[str, list[str]] = {style: [] for style in styles}
    results = await asyncio.gather(*jobs, return_exceptions=True)
    for style, result in zip(index, results):
        if isinstance(result, Exception):
            log.warning("preview render failed: %s", result)
            continue
        _, data, _ = result
        out[style].append("data:image/webp;base64," + base64.b64encode(data).decode())
    return out
