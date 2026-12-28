import json
import logging
import aiosqlite
from typing import Optional, Type, TypeVar, List
from pydantic import BaseModel

from config import settings
from models import Track

log = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)

# --- Low-level operations (KV + Settings) ---

async def get_kv(key: str) -> str | None:
    """Retrieve raw value from KV cache if unexpired."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        async with db.execute(
            "SELECT value FROM kv_cache WHERE key = ? AND expires_at > datetime('now')",
            (key,)
        ) as cursor:
            row = await cursor.fetchone()
            return row[0] if row else None


async def set_kv(key: str, value: str, ttl_seconds: int) -> None:
    """Save raw value into KV cache with TTL."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        await db.execute(
            "INSERT OR REPLACE INTO kv_cache (key, value, expires_at) "
            "VALUES (?, ?, datetime('now', ? || ' seconds'))",
            (key, value, ttl_seconds)
        )
        await db.commit()


async def clean() -> int:
    """Purge expired entries from KV cache."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        async with db.execute("DELETE FROM kv_cache WHERE expires_at <= datetime('now')") as cursor:
            count = cursor.rowcount
            await db.commit()
            return count


async def get_setting(key: str, default: str | None = None) -> str | None:
    """Retrieve system setting from DB."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        async with db.execute("SELECT value FROM settings WHERE key = ?", (key,)) as cursor:
            row = await cursor.fetchone()
            return row[0] if row else default


async def set_setting(key: str, value: str) -> None:
    """Save system setting into DB."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        await db.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
            (key, value)
        )
        await db.commit()


# --- High-level Model API ---

async def get_tracks(key: str, limit: Optional[int] = None) -> list[Track]:
    """Retrieve cached tracks with an optional limit."""
    try:
        val = await get_kv(key)
        if not val:
            return []
        data = json.loads(val)
        tracks = [Track.model_validate(t) for t in data]
        return tracks[:limit] if limit else tracks
    except Exception as e:
        log.warning("Failed to read tracks from cache [%s]: %s", key, e)
        return []


async def set_tracks(key: str, tracks: list[Track], ttl_key: str = "", default_ttl: int = 3600) -> None:
    """Store tracks. TTL is fetched from settings by ttl_key or uses default_ttl."""
    try:
        ttl = default_ttl
        if ttl_key:
            ttl_val = await get_setting(ttl_key)
            if ttl_val: ttl = int(ttl_val)
            
        json_data = json.dumps([t.model_dump() for t in tracks])
        await set_kv(key, json_data, ttl)
    except Exception as e:
        log.warning("Failed to write tracks to cache [%s]: %s", key, e)


async def merge_tracks(key: str, new_tracks: list[Track], ttl_key: str = "", default_ttl: int = 10800) -> list[Track]:
    """Merge new tracks with existing cached ones (deduplicated by source_id)."""
    existing = await get_tracks(key)
    
    seen_ids = set()
    merged: list[Track] = []
    
    # New tracks prioritized first
    for t in new_tracks + existing:
        if t.source_id not in seen_ids:
            seen_ids.add(t.source_id)
            merged.append(t)
            
    await set_tracks(key, merged, ttl_key, default_ttl)
    return merged


async def get_any_cached_tracks_count(prefix: str) -> int:
    """Return count of tracks from the first matching non-empty cache key by prefix key:*."""
    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT value FROM kv_cache WHERE key LIKE ? AND expires_at > datetime('now') LIMIT 10",
                (prefix + ":%",)
            ) as cursor:
                rows = await cursor.fetchall()
                for r in rows:
                    try:
                        data = json.loads(r["value"])
                        if data and isinstance(data, list):
                            return len(data)
                    except: continue
    except Exception as e:
        log.warning("get_any_cached_tracks_count error: %s", e)
    return 0

