"""Genre, track and disc numbers of the indexed files (table track_tags)."""
from __future__ import annotations

import asyncio
import logging
import re
from pathlib import Path
from typing import Any, Iterable

import aiosqlite

import tagtool
from config import settings
from text_utils import heal_text

log = logging.getLogger("sonaflow.track_tags")

_CHUNK = 200
Tags = tuple[str | None, int | None, int | None]


def _number(value: Any) -> int | None:
    m = re.match(r"\s*(\d{1,4})", str(value or ""))
    return int(m[1]) or None if m else None


def _genre(value: Any) -> str | None:
    first = re.split(r"[\0;]", str(value or ""))[0].strip()
    # ID3v2.3 may carry the old number in front: "(17)Rock"
    first = re.sub(r"^\(\d+\)(?=\S)", "", first)
    return heal_text(first)[:120] or None if first else None


def from_row(row: dict | None) -> Tags:
    row = row or {}
    return _genre(row.get("genre")), _number(row.get("track")), _number(row.get("disc"))


def key(root_id: int, rel_path: str, downloads_root_id: int | None) -> str:
    return rel_path if root_id == downloads_root_id else f"local-root:{root_id}:{rel_path}"


async def save(db: aiosqlite.Connection, rows: Iterable[tuple[str, Tags]]) -> None:
    """The caller commits."""
    await db.executemany(
        "INSERT INTO track_tags (path, genre, track_no, disc_no) VALUES (?, ?, ?, ?) "
        "ON CONFLICT(path) DO UPDATE SET genre=excluded.genre, track_no=excluded.track_no, disc_no=excluded.disc_no",
        [(path, *tags) for path, tags in rows],
    )


_UNREAD_SQL = """
    SELECT t.root_id, t.rel_path, r.path AS root FROM local_library_tracks t
    JOIN local_library_roots r ON r.id = t.root_id
    WHERE r.is_enabled = TRUE AND t.is_deleted = FALSE AND NOT EXISTS (
      SELECT 1 FROM track_tags g WHERE g.path = CASE WHEN t.root_id IS ? THEN t.rel_path
        ELSE 'local-root:' || t.root_id || ':' || t.rel_path END)"""


def _read(files: list[str]) -> dict[str, dict] | None:
    """None: this tagtool is older than the genre field."""
    rows = tagtool.read(files)
    if any("genre" not in r for r in rows.values()):
        return None
    return rows


async def read_missing() -> int:
    """Libraries indexed before this table existed: read each file once, in the background."""
    import local_library
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        await db.execute("PRAGMA busy_timeout=15000")
        dl_root = await local_library.downloads_root_id(db)
        todo = await (await db.execute(_UNREAD_SQL, (dl_root,))).fetchall()
        done = 0
        for i in range(0, len(todo), _CHUNK):
            files = {str(Path(r["root"]) / r["rel_path"]): key(r["root_id"], r["rel_path"], dl_root)
                     for r in todo[i:i + _CHUNK]}
            rows = await asyncio.to_thread(_read, list(files))
            if not rows:
                if rows is None:
                    log.warning("tagtool does not report genres: rebuild it from app/tagtool-src")
                    return done
                continue  # an unplugged disk: the next start tries again
            await save(db, [(files[f], from_row(row)) for f, row in rows.items()])
            await db.commit()
            done += len(rows)
    if done:
        log.info("read genre and track numbers of %d tracks", done)
    return done
