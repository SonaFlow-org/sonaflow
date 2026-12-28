"""Storage for procedurally generated covers.

The renderer in `covers/` is pure; this module is the part that touches disk and
the database. One row and one file per album, keyed by `covers.seed.album_key`
so every track of a release resolves to the same picture.

Deliberately separate from `image_cache`: that one evicts by TTL and gets wiped
by "clear server cache", and these files cost minutes of CPU to rebuild. The
cache still serves the thumb/medium variants — it just treats a generated master
as a source file, exactly like a local cover.
"""
import asyncio
import logging
from pathlib import Path
from typing import Any, Iterable, Optional

import aiosqlite

from config import settings
from covers.seed import album_key as _album_key

log = logging.getLogger("covers.store")

ROOT_DIRNAME = "generated_covers"


def album_key_of(row: Any) -> str:
    """Album key for a local_library_tracks row (sqlite3.Row or mapping)."""
    def field(name: str):
        try:
            return row[name]
        except (KeyError, IndexError, TypeError):
            return None
    return _album_key(field("artist"), field("album"), field("folder_path"),
                      field("rel_path"), field("filename"))


def file_for(root_id: int, seed: int) -> Path:
    """data/generated_covers/<root>/<shard>/<seed>.webp — sharded so a big
    library does not end up with thousands of entries in one directory."""
    name = f"{seed & 0xFFFFFFFFFFFFFFFF:016x}"
    return settings.generated_covers_dir / str(root_id) / name[:2] / f"{name}.webp"


def absolute(file_rel: str) -> Path:
    return settings.generated_covers_dir / file_rel


def _relative(path: Path) -> str:
    return path.relative_to(settings.generated_covers_dir).as_posix()


async def record(db: aiosqlite.Connection, root_id: int, key: str, *,
                 data: bytes, seed: int, style: str, archetype: str,
                 palette: str, source: str, width: int) -> str:
    """Write the master file, then the row. Returns the stored relative path.

    The seed is stored as hex text: it is an unsigned 64-bit value and SQLite
    integers are signed, so anything above 2^63 overflows on insert.
    """
    seed_hex = f"{seed & 0xFFFFFFFFFFFFFFFF:016x}"
    path = file_for(root_id, seed)
    await asyncio.to_thread(_write_file, path, data)
    file_rel = _relative(path)
    await db.execute(
        """INSERT INTO generated_covers
             (root_id, album_key, style, archetype, palette, source, seed, width, file_rel, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))
           ON CONFLICT(root_id, album_key) DO UPDATE SET
             style=excluded.style, archetype=excluded.archetype,
             palette=excluded.palette, source=excluded.source,
             seed=excluded.seed, width=excluded.width, file_rel=excluded.file_rel,
             created_at=strftime('%Y-%m-%d %H:%M:%f', 'now')""",
        (root_id, key, style, archetype, palette, source, seed_hex, width, file_rel),
    )
    return file_rel


def _write_file(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_bytes(data)
    tmp.replace(path)


async def lookup(db: aiosqlite.Connection, root_id: int, key: str) -> Optional[aiosqlite.Row]:
    return await (await db.execute(
        "SELECT * FROM generated_covers WHERE root_id = ? AND album_key = ?",
        (root_id, key),
    )).fetchone()


async def lookup_for_track(db: aiosqlite.Connection, root_id: int,
                           rel_path: str) -> Optional[aiosqlite.Row]:
    # filename is part of the key: with no artist tag it supplies the artist,
    # and leaving it out here silently computed a different key than the one
    # generation stored — every untagged track answered 404.
    track = await (await db.execute(
        "SELECT artist, album, folder_path, rel_path, filename FROM local_library_tracks "
        "WHERE root_id = ? AND rel_path = ?",
        (root_id, rel_path),
    )).fetchone()
    if not track:
        return None
    return await lookup(db, root_id, album_key_of(track))


async def load_map(db: aiosqlite.Connection,
                   root_ids: Iterable[int]) -> dict[tuple[int, str], aiosqlite.Row]:
    """All generated covers for the given roots, in one query.

    Listing pages resolve hundreds of tracks at once; looking each one up
    separately would be a query per row.
    """
    ids = sorted({int(r) for r in root_ids if r is not None})
    if not ids:
        return {}
    placeholders = ",".join("?" * len(ids))
    rows = await (await db.execute(
        f"SELECT * FROM generated_covers WHERE root_id IN ({placeholders})", ids
    )).fetchall()
    return {(int(r["root_id"]), r["album_key"]): r for r in rows}


async def stats(db: aiosqlite.Connection, root_id: int) -> dict:
    """What the modal shows: how much is missing and how much is already drawn."""
    rows = await (await db.execute(
        """SELECT artist, album, folder_path, rel_path, filename FROM local_library_tracks
           WHERE root_id = ? AND has_cover = 0
             AND (is_deleted IS NULL OR is_deleted = 0)""",
        (root_id,),
    )).fetchall()
    keys = {album_key_of(r) for r in rows}
    done = await (await db.execute(
        "SELECT album_key, source, file_rel FROM generated_covers WHERE root_id = ?", (root_id,)
    )).fetchall()
    # Same test the generator applies: a row whose master file is gone is work
    # to redo, so counting rows alone reported "nothing left" for an empty dir.
    done_keys = await asyncio.to_thread(
        lambda: {r["album_key"] for r in done if absolute(r["file_rel"]).is_file()}
    )
    total_tracks = await (await db.execute(
        "SELECT COUNT(*) AS c FROM local_library_tracks WHERE root_id = ? "
        "AND (is_deleted IS NULL OR is_deleted = 0)", (root_id,)
    )).fetchone()
    return {
        "tracks": int(total_tracks["c"]) if total_tracks else 0,
        "without_cover": len(rows),
        "albums": len(keys),
        "generated": len(keys & done_keys),
        "hash_only": sum(1 for r in done if r["source"] == "hash" and r["album_key"] in keys),
    }


async def delete_for_root(db: aiosqlite.Connection, root_id: int,
                          keys: Optional[Iterable[str]] = None) -> int:
    """Drop rows and their files. Used by "generate again" before a full run."""
    if keys is None:
        rows = await (await db.execute(
            "SELECT file_rel FROM generated_covers WHERE root_id = ?", (root_id,)
        )).fetchall()
        await db.execute("DELETE FROM generated_covers WHERE root_id = ?", (root_id,))
    else:
        keys = list(keys)
        if not keys:
            return 0
        placeholders = ",".join("?" * len(keys))
        rows = await (await db.execute(
            f"SELECT file_rel FROM generated_covers WHERE root_id = ? "
            f"AND album_key IN ({placeholders})", [root_id, *keys]
        )).fetchall()
        await db.execute(
            f"DELETE FROM generated_covers WHERE root_id = ? AND album_key IN ({placeholders})",
            [root_id, *keys],
        )
    await asyncio.to_thread(_unlink_all, [r["file_rel"] for r in rows])
    return len(rows)


def _unlink_all(file_rels: list[str]) -> None:
    for rel in file_rels:
        try:
            absolute(rel).unlink(missing_ok=True)
        except OSError as exc:
            log.debug("could not remove generated cover %s: %s", rel, exc)
