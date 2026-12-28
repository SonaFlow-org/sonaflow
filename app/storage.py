"""Storages: providers that keep a copy of a downloaded track somewhere else.

A provider is a storage when `is_storage = True`. It implements:
  async storage_available(user_id) -> bool       can this user store there now
  async store(file_path, track, user_id) -> ref  put the file there, return its ref
  async on_stored(db, download_id, ref) -> None  optional, its own bookkeeping
  async stream_url(ref) -> str                   URL that plays the stored copy
  playback_key                                   value of sf_playback_source that
                                                 prefers this storage (default: name)
The core keeps refs in storage_refs (db.py; one per download and storage) and
never looks inside them. Plugins bring their old data over in `migrate(db)`
(plugin_manager.run_migrations).
"""
from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import Optional

import aiosqlite

from config import settings
from models import Track

log = logging.getLogger(__name__)



# {storage: ref} of a downloads row, as JSON (SELECT ... FROM downloads).
REFS_OF_DOWNLOAD = "(SELECT json_group_object(storage, ref) FROM storage_refs s WHERE s.download_id = downloads.id)"

# {storage: ref} over every downloads row of one file; the oldest row wins per storage.
REFS_BY_FILE_PATH = (
    "(SELECT json_group_object(storage, ref) FROM ("
    "SELECT s.storage AS storage, s.ref AS ref, MIN(d.id) FROM downloads d "
    "JOIN storage_refs s ON s.download_id = d.id WHERE d.file_path = {fp} GROUP BY s.storage))"
)


def parse_refs(value) -> dict[str, str]:
    if not value:
        return {}
    try:
        refs = json.loads(value) if isinstance(value, str) else dict(value)
    except (ValueError, TypeError):
        return {}
    return {str(k): str(v) for k, v in refs.items() if v}


def storages() -> list:
    from providers import registry
    return [p for p in registry.get_all_raw() if getattr(p, "is_storage", False)]


def get(storage_id: str):
    from providers import registry
    p = registry.get(storage_id)
    return p if p is not None and getattr(p, "is_storage", False) else None


def playback_key(prov) -> str:
    """Value of the user's playback-source setting that picks this storage."""
    return getattr(prov, "playback_key", "") or prov.name


def playback_keys() -> set[str]:
    return {"local"} | {playback_key(p) for p in storages()}


def for_playback(key: str | None):
    if not key or key == "local":
        return None
    return next((p for p in storages() if playback_key(p) == key), None)


async def refs_for_file_path(db: aiosqlite.Connection, file_path: str) -> dict[str, str]:
    row = await (await db.execute(
        "SELECT " + REFS_BY_FILE_PATH.format(fp="?"), (file_path,),
    )).fetchone()
    return parse_refs(row[0] if row else None)


async def owns_ref(db: aiosqlite.Connection, user_id: int, ref: str) -> bool:
    row = await (await db.execute(
        "SELECT 1 FROM storage_refs s JOIN downloads d ON d.id = s.download_id "
        "WHERE d.user_id = ? AND s.ref = ? LIMIT 1",
        (user_id, ref),
    )).fetchone()
    return row is not None


async def store_to(storage_ids: list[str], file_path: Path, track: Track, user_id: Optional[int]) -> dict[str, str]:
    """Hand the file to each requested storage that is available; returns {storage: ref}."""
    refs: dict[str, str] = {}
    for sid in dict.fromkeys(storage_ids or []):
        prov = get(sid)
        if prov is None:
            continue
        try:
            if not await prov.storage_available(user_id):
                continue
            ref = await prov.store(file_path, track, user_id)
        except Exception as e:
            log.warning("storage %s: store failed: %s", sid, e)
            continue
        if ref:
            refs[sid] = ref
    return refs


async def save_refs(db: aiosqlite.Connection, download_id: int, refs: dict[str, str]) -> None:
    for sid, ref in refs.items():
        await db.execute(
            "INSERT INTO storage_refs (download_id, storage, ref, created_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(download_id, storage) DO UPDATE SET ref = excluded.ref",
            (download_id, sid, ref, time.time()),
        )
        prov = get(sid)
        hook = getattr(prov, "on_stored", None) if prov else None
        if hook:
            try:
                await hook(db, download_id, ref)
            except Exception as e:
                log.warning("storage %s: on_stored failed: %s", sid, e)


async def save_refs_for(user_id: Optional[int], track: Track, refs: dict[str, str]) -> None:
    """Attach refs to the user's download row of this track (it must exist)."""
    if not refs:
        return
    async with aiosqlite.connect(str(settings.database_path)) as db:
        await db.execute("PRAGMA busy_timeout=30000")
        row = await (await db.execute(
            "SELECT id FROM downloads WHERE user_id IS ? AND provider = ? AND source_id = ?",
            (user_id, track.provider, track.source_id),
        )).fetchone()
        if not row:
            log.warning("storage refs dropped: no download row for %s/%s", track.provider, track.source_id)
            return
        await save_refs(db, row[0], refs)
        await db.commit()
