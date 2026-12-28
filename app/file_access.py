"""Who may open which library file.

Direct URLs (files, covers, waveforms, share links) follow the same rule as the
listings: library_visibility.track_allowed() plus the 18+ flag. A refusal reads
as "not found", so a guessed path does not confirm that the file exists.

Routes attach the guards as dependencies: in-process calls between handlers
(share links) skip them and check the link's creator instead.
"""
from __future__ import annotations

import logging
import os
import time
from dataclasses import replace
from pathlib import Path, PurePosixPath
from types import SimpleNamespace
from typing import Optional

import aiosqlite
from fastapi import HTTPException, Request

import library_visibility
import local_library
from config import settings
from db import read_db
from models import AuthUser
from security import Permission, has_permission

log = logging.getLogger(__name__)

_DEBUG = os.getenv("SF_DEBUG_FILE_ACCESS", "0").lower() in ("1", "true", "yes")
_VIS_TTL_SEC = 5.0
_vis_cache: dict[tuple[int, bool], tuple[float, library_visibility.Visibility]] = {}


def dlog(msg: str, *args) -> None:
    """Single switch for this module's debug trail (SF_DEBUG_FILE_ACCESS=1)."""
    if _DEBUG:
        log.info("file access: " + msg, *args)


def invalidate() -> None:
    _vis_cache.clear()


def subject(request: Request) -> Optional[AuthUser]:
    """Whose rights apply: the share link's creator, else the signed-in user."""
    state = request.state
    return getattr(state, "file_subject", None) or getattr(state, "user", None)


async def _visibility(db: aiosqlite.Connection, user: AuthUser) -> library_visibility.Visibility:
    key = (user.id, user.is_admin)
    now = time.monotonic()
    hit = _vis_cache.get(key)
    if hit and now - hit[0] < _VIS_TTL_SEC:
        return hit[1]
    vis = await library_visibility.load(db, user, with_owners=False)
    # "Deleted for me" is a tidy-up of one's own list, not a lost right.
    vis = replace(vis, has_hidden=False)
    _vis_cache[key] = (now, vis)
    return vis


async def _locate(db: aiosqlite.Connection, root_id: int | None, base: Path | None,
                  path: str) -> tuple[str, str] | None:
    """(rel_path, folder_path) as the index spells them. File lookup forgives
    case and "..", so an unknown spelling is judged by the file it opens."""
    async def indexed(rel: str):
        return await (await db.execute(
            "SELECT rel_path, folder_path FROM local_library_tracks WHERE root_id = ? AND rel_path = ?",
            (root_id, rel),
        )).fetchone()

    rel = path.replace("\\", "/").strip("/")
    row = await indexed(rel)
    if not row and base is not None:
        target = local_library.robust_resolve(base, path)
        if target:
            rel = target.relative_to(base).as_posix()
            row = await indexed(rel)
    if row:
        return row["rel_path"], row["folder_path"] or ""
    if not rel or ".." in rel.split("/"):
        return None
    parent = PurePosixPath(rel).parent.as_posix()
    return rel, "" if parent == "." else parent


async def _root_base(db: aiosqlite.Connection, root_id: int) -> Path | None:
    row = await (await db.execute(
        "SELECT path FROM local_library_roots WHERE id = ?", (root_id,)
    )).fetchone()
    return Path(row["path"]).resolve() if row else None


async def may_open(user: Optional[AuthUser], root_id: int | None, path: str) -> bool:
    """root_id None = the downloads folder."""
    if user is None:
        return False
    db = await read_db()
    vis = await _visibility(db, user)
    sees_adult = has_permission(user, Permission.SEE_18_PLUS)
    if vis.unrestricted and sees_adult:
        return True

    in_downloads = root_id is None or root_id == vis.downloads_root_id
    if in_downloads:
        root_id = vis.downloads_root_id
        base = settings.downloads_dir.resolve()
    else:
        base = await _root_base(db, root_id)
    found = await _locate(db, root_id, base, path)
    if not found:
        return False
    rel, folder = found

    rows = await (await db.execute(
        "SELECT user_id, provider, origin, is_18plus FROM downloads WHERE file_path = ?",
        (rel if in_downloads else f"local-root:{root_id}:{rel}",),
    )).fetchall()
    if not sees_adult and any(r["is_18plus"] for r in rows):
        dlog("denied 18+ user=%s root=%s", user.id, root_id)
        return False
    if vis.unrestricted:
        return True
    if in_downloads:
        owners = {
            int(r["user_id"]): (library_visibility.IMPORT_ORIGIN
                                if r["origin"] == library_visibility.IMPORT_ORIGIN else r["provider"] or "")
            for r in rows if r["user_id"] is not None
        }
        vis = replace(vis, owners={rel: owners} if owners else {})
    track = SimpleNamespace(
        library_root_id=root_id, rel_path=rel, folder_path=folder,
        source_kind="download" if in_downloads else "local_root",
    )
    allowed, _ = library_visibility.track_allowed(vis, track)
    if not allowed:
        dlog("denied user=%s root=%s", user.id, root_id)
    return allowed


async def ensure(user: Optional[AuthUser], root_id: int | None, path: str) -> None:
    if not await may_open(user, root_id, path):
        raise HTTPException(404, "File not found")


def guard(root_param: str = "root_id"):
    """Route dependency for URLs that name a file by ?path= (or a path tail) and
    an optional root id."""
    async def dependency(request: Request) -> None:
        raw_root = request.path_params.get(root_param, request.query_params.get(root_param))
        path = request.query_params.get("path")
        if path is None:
            path = request.path_params.get("rel_path", "")
        try:
            root_id = None if raw_root is None else int(raw_root)
        except ValueError:
            raise HTTPException(404, "File not found")
        await ensure(subject(request), root_id, path)
    return dependency


async def may_see_cover_hash(user: Optional[AuthUser], cover_hash: str) -> bool:
    """Identical art is shared by many tracks: one visible track is enough."""
    if user is None:
        return False
    db = await read_db()
    if (await _visibility(db, user)).unrestricted and has_permission(user, Permission.SEE_18_PLUS):
        return True
    rows = await (await db.execute(
        "SELECT root_id, rel_path FROM local_library_tracks "
        "WHERE cover_hash = ? AND is_deleted = FALSE LIMIT 500",
        (cover_hash,),
    )).fetchall()
    for r in rows:
        if await may_open(user, int(r["root_id"]), r["rel_path"]):
            return True
    return False


async def may_see_generated_cover(user: Optional[AuthUser], file_rel: str) -> bool:
    """Drawn art holds no user content, so the folder it belongs to decides."""
    if user is None:
        return False
    db = await read_db()
    vis = await _visibility(db, user)
    if vis.unrestricted:
        return True
    rows = await (await db.execute(
        "SELECT DISTINCT root_id FROM generated_covers WHERE file_rel = ?", (file_rel,)
    )).fetchall()
    visible = await library_visibility.visible_root_ids(db, vis)
    return any(int(r["root_id"]) in visible for r in rows)


async def guard_cover_hash(request: Request) -> None:
    if not await may_see_cover_hash(subject(request), request.path_params["cover_hash"]):
        raise HTTPException(404, "Cover not found")


async def guard_generated_cover(request: Request) -> None:
    if not await may_see_generated_cover(subject(request), request.query_params.get("f", "")):
        raise HTTPException(404, "Cover not found")
