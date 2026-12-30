"""What Subsonic clients may change: favourites (user_stars) and playlists.

A playlist is a virtual folder (labels + track_labels) of its owner, so it shows in the web
player too. A folder holds a track once.
"""
from __future__ import annotations

from typing import Any, Iterable

import aiosqlite

from routes.labels import _append_tracks

ALBUM_SEP = "\x1f"
Stars = dict[tuple[str, str], str]


async def stars(db: aiosqlite.Connection, user_id: int) -> Stars:
    rows = await (await db.execute(
        "SELECT kind, item, starred_at FROM user_stars WHERE user_id = ?", (user_id,)
    )).fetchall()
    return {(r["kind"], r["item"]): r["starred_at"] for r in rows}


async def set_stars(db: aiosqlite.Connection, user_id: int, items: Iterable[tuple[str, str]], on: bool) -> None:
    sql = ("INSERT OR IGNORE INTO user_stars (user_id, kind, item) VALUES (?, ?, ?)" if on
           else "DELETE FROM user_stars WHERE user_id = ? AND kind = ? AND item = ?")
    await db.executemany(sql, [(user_id, kind, item) for kind, item in items])
    await db.commit()


async def playlist(db: aiosqlite.Connection, user_id: int, playlist_id: Any) -> aiosqlite.Row | None:
    return await (await db.execute(
        "SELECT id, name, created_at FROM labels WHERE id = ? AND owner_id = ?", (str(playlist_id), user_id)
    )).fetchone()


async def playlists(db: aiosqlite.Connection, user_id: int) -> list[aiosqlite.Row]:
    return list(await (await db.execute(
        "SELECT id, name, created_at FROM labels WHERE owner_id = ? ORDER BY sort_order, name COLLATE NOCASE", (user_id,)
    )).fetchall())


async def _free_name(db: aiosqlite.Connection, user_id: int, name: str) -> str:
    """Folder names are unique per owner; players expect a second "Mix" to work."""
    taken = {r["name"] for r in await playlists(db, user_id)}
    out, n = name, 2
    while out in taken:
        out, n = f"{name} ({n})", n + 1
    return out


async def create(db: aiosqlite.Connection, user_id: int, name: str, track_ids: list[int]) -> int:
    cur = await db.execute(
        "INSERT INTO labels (owner_id, name) VALUES (?, ?)", (user_id, await _free_name(db, user_id, name))
    )
    await _append_tracks(db, cur.lastrowid, track_ids)
    await db.commit()
    return cur.lastrowid


async def rename(db: aiosqlite.Connection, user_id: int, playlist_id: int, name: str) -> None:
    current = await playlist(db, user_id, playlist_id)
    if current and current["name"] != name:
        await db.execute("UPDATE labels SET name = ? WHERE id = ?", (await _free_name(db, user_id, name), playlist_id))
        await db.commit()


async def replace(db: aiosqlite.Connection, playlist_id: int, track_ids: list[int]) -> None:
    await db.execute("DELETE FROM track_labels WHERE label_id = ?", (playlist_id,))
    await _append_tracks(db, playlist_id, track_ids)
    await db.commit()


async def change(db: aiosqlite.Connection, playlist_id: int, add: list[int], remove: list[int]) -> None:
    await db.executemany("DELETE FROM track_labels WHERE label_id = ? AND download_id = ?",
                         [(playlist_id, t) for t in remove])
    await _append_tracks(db, playlist_id, add)
    await db.commit()


async def delete(db: aiosqlite.Connection, playlist_id: int) -> None:
    await db.execute("DELETE FROM track_labels WHERE label_id = ?", (playlist_id,))
    await db.execute("DELETE FROM labels WHERE id = ?", (playlist_id,))
    await db.commit()
