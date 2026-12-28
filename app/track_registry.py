"""Durable floor under the RAM track cache.

Every track a provider hands out is mirrored into SQLite, so a restart, a
redeploy or a plugin install no longer turns a queue the browser restored into
"Track not found in cache". Writes are batched by a background flusher: the
search and chart paths stay synchronous and never wait on the disk.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time

import aiosqlite

from config import settings
from models import Track

log = logging.getLogger("sonaflow.track_registry")

_FLUSH_INTERVAL_SECONDS = 2.0
_PENDING_MAX = 5000
_MAX_ROWS = 50_000
_TRIM_INTERVAL_SECONDS = 3600.0

_pending: "dict[tuple[str, str], Track]" = {}
_task: asyncio.Task | None = None
_last_trim = 0.0

_UPSERT_SQL = """
INSERT INTO track_registry (provider, source_id, data, updated_at)
VALUES (?, ?, ?, CURRENT_TIMESTAMP)
ON CONFLICT(provider, source_id) DO UPDATE SET
    data=excluded.data, updated_at=CURRENT_TIMESTAMP
"""


def remember(track: Track) -> None:
    """Queue a track for the next flush."""
    if not track or not track.provider or not track.source_id:
        return
    _pending[(track.provider, track.source_id)] = track
    while len(_pending) > _PENDING_MAX:
        _pending.pop(next(iter(_pending)))


async def lookup(provider: str, source_ids: list[str]) -> Track | None:
    """Find a track by any of its source_id spellings."""
    if not provider or not source_ids:
        return None

    for sid in source_ids:
        pending = _pending.get((provider, sid))
        if pending:
            return pending

    placeholders = ",".join("?" * len(source_ids))
    try:
        from db import read_db
        db = await read_db()
        async with db.execute(
            f"SELECT data FROM track_registry WHERE provider = ? AND source_id IN ({placeholders})",
            (provider, *source_ids),
        ) as cursor:
            row = await cursor.fetchone()
    except Exception as e:
        log.warning("lookup failed for %s/%s: %s", provider, source_ids[0], e)
        return None

    if not row:
        log.debug("miss for %s/%s", provider, source_ids[0])
        return None
    try:
        track = Track.model_validate(json.loads(row[0]))
    except Exception as e:
        log.warning("stored track %s/%s is unreadable: %s", provider, source_ids[0], e)
        return None
    log.debug("hit for %s/%s", provider, track.source_id)
    return track


async def flush() -> None:
    if not _pending:
        return
    batch = list(_pending.items())
    _pending.clear()
    rows = []
    for (prov, sid), track in batch:
        try:
            rows.append((prov, sid, json.dumps(track.model_dump(), ensure_ascii=False, default=str)))
        except Exception as e:
            log.warning("track %s/%s is not serializable: %s", prov, sid, e)
    if not rows:
        return
    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            await db.execute("PRAGMA busy_timeout=15000")
            await db.executemany(_UPSERT_SQL, rows)
            await db.commit()
        log.debug("flushed %d tracks", len(rows))
    except Exception as e:
        log.warning("flush of %d tracks failed: %s", len(rows), e)


async def _trim() -> None:
    """Keep the newest _MAX_ROWS entries."""
    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            await db.execute("PRAGMA busy_timeout=15000")
            async with db.execute(
                "DELETE FROM track_registry WHERE rowid IN ("
                "SELECT rowid FROM track_registry ORDER BY updated_at DESC LIMIT -1 OFFSET ?)",
                (_MAX_ROWS,),
            ) as cursor:
                removed = cursor.rowcount
            await db.commit()
        if removed and removed > 0:
            log.debug("trimmed %d tracks", removed)
    except Exception as e:
        log.warning("trim failed: %s", e)


async def _loop() -> None:
    global _last_trim
    _last_trim = time.monotonic()
    while True:
        try:
            await asyncio.sleep(_FLUSH_INTERVAL_SECONDS)
            await flush()
            now = time.monotonic()
            if now - _last_trim >= _TRIM_INTERVAL_SECONDS:
                _last_trim = now
                await _trim()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.warning("registry loop error: %s", e)


async def start() -> None:
    global _task
    if _task is None or _task.done():
        _task = asyncio.create_task(_loop())
        log.debug("started")


async def stop() -> None:
    global _task
    if _task is not None:
        _task.cancel()
        try:
            await _task
        except (asyncio.CancelledError, Exception):
            pass
        _task = None
    await flush()
