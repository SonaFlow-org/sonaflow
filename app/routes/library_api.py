from __future__ import annotations
from typing import Optional, Any
from dataclasses import replace
from email.utils import format_datetime, parsedate_to_datetime
from pathlib import Path
import asyncio
import hashlib
import json
import logging
import time

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.responses import FileResponse, StreamingResponse
import aiosqlite

from auth import AuthUser, require_user, require_admin, require_permission
from security import Permission, filter_tracks, has_permission
from db import get_db, read_db
import file_access
import library
import library_visibility
import storage
import local_library
import image_cache
import audio_pacing
import tag_skip
from models import Track
from pydantic import BaseModel

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/library", tags=["library"])

class _Toggle18PlusReq(BaseModel):
    id: int
    value: bool

class _BatchToggle18PlusReq(BaseModel):
    ids: list[int]
    value: bool

class _RefreshCoverReq(BaseModel):
    path: str

async def _library_db_id() -> str:
    """Identity of this database, created once and kept in its settings.

    Counts and timestamps cannot tell a restored or recreated database from the
    one a client synced against: the numbers simply look plausible, the delta
    finds nothing deleted and the client keeps rows that no longer exist. The id
    changes with the database, and a mismatch means a full sync.
    """
    import uuid

    import cache
    existing = await cache.get_setting("library_db_id", "")
    if existing:
        return existing
    fresh = uuid.uuid4().hex
    await cache.set_setting("library_db_id", fresh)
    return fresh


class DeltaRequest(BaseModel):
    db_id: str = ""
    downloads_count: int = 0
    downloads_max_id: int = 0
    hidden_count: int = 0
    roots_count: int = 0
    root_tracks_count: int = 0
    root_tracks_max_indexed: str = ""
    deletions_max_at: str = ""
    adult_count: int = 0
    covers_count: int = 0
    covers_max_created: str = ""
    visibility: str = ""
    schema_version: int = 0
    dedup_hash: bool = False
    dedup_meta: bool = False

@router.post("/delta")
async def library_delta(
    req: DeltaRequest,
    format: Optional[str] = None,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    # 10: cover_hash/cover_file joined the track payload (content-addressed art).
    if req.schema_version != 10:
        return {"full_sync_required": True}

    current_version = await library_version(user, db)

    # A snapshot taken against another database (restored, recreated, a
    # different server behind the same address) cannot be updated by a delta.
    if req.db_id != current_version["db_id"]:
        return {"full_sync_required": True}

    # Visibility edits remove tracks the client already holds; a delta can only
    # add, so the filtered set has to be rebuilt from scratch.
    if current_version["visibility"] != req.visibility:
        return {"full_sync_required": True}

    # Removals travel as `deleted` tombstones now, so a lower current count is
    # no longer a reason to full-sync. Full sync only when root topology changed
    # or the client is AHEAD of the server (DB restored from a backup).
    if current_version["roots_count"] != req.roots_count or \
       req.root_tracks_max_indexed > current_version["root_tracks_max_indexed"] or \
       req.deletions_max_at > current_version["deletions_max_at"]:
        return {"full_sync_required": True}

    # Newly drawn covers alter existing rows, and a delta can only add — the
    # client has to rebuild its snapshot to pick up the new cover_url.
    if current_version["covers_count"] != req.covers_count:
        return {"full_sync_required": True}
    if current_version["covers_max_created"] != req.covers_max_created:
        return {"full_sync_required": True}

    # 18+ flag toggles are invisible to the count/indexed_at delta heuristics;
    # for roles that cannot see 18+ any change to the flagged set means tracks
    # must appear/disappear from their library — force a full filtered resync.
    if not has_permission(user, Permission.SEE_18_PLUS) and \
       current_version["adult_count"] != req.adult_count:
        return {"full_sync_required": True}

    vis = await library_visibility.load(db, user, with_owners=False)

    # Single source of truth: everything is in local_library_tracks now.
    new_root_tracks = []
    fmt = format.lower().lstrip(".") if format else None
    if current_version["root_tracks_max_indexed"] > req.root_tracks_max_indexed:
        # Filtered in SQL: a delta must not materialise the whole index first.
        newer = "t.indexed_at > ?"
        where = newer if vis.unrestricted else f"({library_visibility.sql_predicate(vis, 't')}) AND {newer}"
        new_root_tracks = await local_library.list_indexed_tracks(
            db, ext=fmt, where_sql=where, where_params=(req.root_tracks_max_indexed,),
        )

    dl_root_id = await local_library.downloads_root_id(db)
    await _ensure_download_rows_for_tracks(db, [t for t in new_root_tracks if t.library_root_id == dl_root_id])
    await _ensure_download_rows_for_local_roots(db, [t for t in new_root_tracks if t.library_root_id != dl_root_id])

    combined_new = new_root_tracks

    # Enrich with DB info & embeddings
    if combined_new:
        await _enrich_tracks_with_embeddings_and_db(db, combined_new, user)

    combined_new = filter_tracks(user, combined_new)
    combined_new = library_visibility.apply(vis, combined_new, already_filtered=True)

    hidden = await _load_hidden(db, user.id)
    hidden_paths = sorted({rel for _, rel in hidden})

    if hidden:
        combined_new = [t for t in combined_new if not _is_hidden(t, hidden)]

    combined_new.sort(key=_library_track_order_key)

    deleted_rows = await (await db.execute(
        "SELECT root_id, rel_path FROM local_library_deletions WHERE deleted_at > ?",
        (req.deletions_max_at,),
    )).fetchall()
    deleted = [{"root_id": r["root_id"], "rel_path": r["rel_path"]} for r in deleted_rows]

    result = {"full_sync_required": False}
    if req.dedup_hash or req.dedup_meta:
        # A removal or a hide can bring back a copy the client never received;
        # only pure additions are diffable against the deduped set.
        if deleted or current_version["hidden_count"] != req.hidden_count:
            return {"full_sync_required": True}
        import library_stream
        new_keys = {(t.library_root_id, t.library_rel_path or t.rel_path) for t in new_root_tracks}
        diff = await asyncio.to_thread(
            library_stream.dedup_delta,
            uid=user.id, dl_root_id=dl_root_id,
            adult_filter=not has_permission(user, Permission.SEE_18_PLUS),
            vis_sql=None if vis.unrestricted else library_visibility.sql_predicate(vis, "t"),
            ext=fmt, by_hash=req.dedup_hash, by_meta=req.dedup_meta, new_keys=new_keys,
        )
        if diff["revived"]:
            return {"full_sync_required": True}
        keep = diff["keep"]
        combined_new = [t for t in combined_new
                        if (t.library_root_id, t.library_rel_path or t.rel_path) in keep]
        deleted = [{"root_id": r, "rel_path": p} for r, p in sorted(diff["removed"])]
        result["expected_count"] = len(keep)

    result.update({
        "new_tracks": [t.dict() for t in combined_new],
        "deleted": deleted,
        "hidden_paths": hidden_paths,
    })
    return result


class _LibraryRootReq(BaseModel):
    path: str
    name: str | None = None


class _LibraryRootUpdateReq(BaseModel):
    name: str | None = None
    path: str | None = None
    is_upload_target: bool | None = None
    visibility: str | None = None
    auto_scan: bool | None = None


_AUDIO_MIMES = {
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
}

# Same two lists serve_file works from (routes/stream.py), and the same rule:
# a format the browser cannot decode is always transcoded, and the transcoding
# setting additionally covers everything that is not cheap to decode. An .m4a
# may hold ALAC, which no browser plays — the extension alone never proves the
# file is playable, which is why the setting still governs it.
_SAFE_AUDIO_EXTS = (".mp3", ".flac", ".m4a", ".aac", ".opus", ".ogg", ".wav", ".webm")
_LIGHTWEIGHT_AUDIO_EXTS = (".mp3", ".opus", ".ogg")
_SQLITE_IN_CHUNK = 800


async def _load_hidden(db: aiosqlite.Connection, user_id: int) -> set[tuple[Optional[int], str]]:
    """(root_id, rel_path) pairs the user deleted for themselves. root_id NULL is
    a legacy row and matches the path in any root."""
    rows = await (await db.execute(
        "SELECT rel_path, root_id FROM user_hidden_tracks WHERE user_id = ?", (user_id,)
    )).fetchall()
    return {(r["root_id"], r["rel_path"]) for r in rows}


def _is_hidden(track, hidden: set[tuple[Optional[int], str]]) -> bool:
    rel = track.rel_path
    return (None, rel) in hidden or (track.library_root_id, rel) in hidden


async def _fetch_download_rows_for_paths(
    db: aiosqlite.Connection,
    paths: set[str],
):
    if not paths:
        return []
    out = []
    items = list(paths)
    for i in range(0, len(items), _SQLITE_IN_CHUNK):
        chunk = items[i:i + _SQLITE_IN_CHUNK]
        placeholders = ",".join("?" for _ in chunk)
        rows = await (await db.execute(
            f"""SELECT id, file_path, is_18plus, user_id, provider, source_id, cover_url
                FROM downloads
                WHERE file_path IN ({placeholders})""",
            chunk,
        )).fetchall()
        out.extend(rows)
    return out

# Above this many keys a page is most of the table: one read beats chunked IN().
_FULL_READ_MIN = 20000


async def _ensure_download_rows_for_tracks(
    db: aiosqlite.Connection, tracks: list[library.LibraryTrack]
) -> None:
    """Ensure downloads row exists for 18+ handling; backfill records for non-recorded files (import, legacy downloads)."""
    wanted = {t.rel_path for t in tracks if t.rel_path}
    if not wanted:
        return
    if len(wanted) > _FULL_READ_MIN:
        rows = await (await db.execute(
            "SELECT file_path FROM downloads WHERE file_path IS NOT NULL"
        )).fetchall()
    else:
        rows = await _fetch_download_rows_for_paths(db, wanted)
    have = {r["file_path"] for r in rows}
    missing: dict[str, library.LibraryTrack] = {}
    for t in tracks:
        if t.rel_path not in have:
            missing.setdefault(t.rel_path, t)
    if not missing:
        return
    await db.executemany(
        """INSERT OR IGNORE INTO downloads (user_id, provider, source_id, title, artist, album,
           year, duration, format, file_path, file_size, is_18plus)
           VALUES (NULL, 'local_file', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)""",
        [(t.rel_path, t.title, t.artist, t.album, t.year, t.duration, t.ext, t.rel_path, t.size)
         for t in missing.values()],
    )
    await db.commit()


async def _fetch_local_root_ids(db: aiosqlite.Connection, source_ids: list[str]) -> dict[str, int]:
    have: dict[str, int] = {}
    for i in range(0, len(source_ids), _SQLITE_IN_CHUNK):
        chunk = source_ids[i:i + _SQLITE_IN_CHUNK]
        placeholders = ",".join("?" for _ in chunk)
        for r in await (await db.execute(
            f"""SELECT id, source_id FROM downloads
                WHERE provider = 'local_root' AND source_id IN ({placeholders})""",
            chunk,
        )).fetchall():
            have[r["source_id"]] = r["id"]
    return have


async def _ensure_download_rows_for_local_roots(
    db: aiosqlite.Connection, tracks: list[library.LibraryTrack]
) -> None:
    wanted = {
        f"{t.library_root_id}:{t.library_rel_path or t.rel_path}"
        for t in tracks
        if t.source_kind == "local_root" and t.library_root_id
    }
    if not wanted:
        return
    if len(wanted) > _FULL_READ_MIN:
        rows = await (await db.execute(
            "SELECT id, source_id FROM downloads WHERE provider = 'local_root'"
        )).fetchall()
        have = {r["source_id"]: r["id"] for r in rows}
    else:
        have = await _fetch_local_root_ids(db, sorted(wanted))
    missing: dict[str, library.LibraryTrack] = {}
    for t in tracks:
        if t.source_kind != "local_root" or not t.library_root_id:
            continue
        source_id = f"{t.library_root_id}:{t.library_rel_path or t.rel_path}"
        if source_id in have:
            t.db_id = have[source_id]
        else:
            missing.setdefault(source_id, t)
    if not missing:
        return
    # One statement for the page, then the ids it produced — not an INSERT and
    # a lastrowid per track.
    await db.executemany(
        """INSERT OR IGNORE INTO downloads (user_id, provider, source_id, title, artist, album,
           year, duration, format, file_path, file_size, is_18plus)
           VALUES (NULL, 'local_root', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)""",
        [(sid, t.title, t.artist, t.album, t.year, t.duration, t.ext, f"local-root:{sid}", t.size)
         for sid, t in missing.items()],
    )
    await db.commit()
    have.update(await _fetch_local_root_ids(db, sorted(missing)))
    for t in tracks:
        if t.source_kind == "local_root" and t.library_root_id and not t.db_id:
            t.db_id = have.get(f"{t.library_root_id}:{t.library_rel_path or t.rel_path}")


# A page asks for its own keys; only a whole-library request reads end to end.
_ENRICH_TARGETED_MAX = 5000
_DL_COLS = f"id, file_path, is_18plus, {storage.REFS_OF_DOWNLOAD} AS storage_refs, user_id, provider, source_id, cover_url"
_EMB_SQL = """SELECT root_id, rel_path,
                  MAX(CASE WHEN model_id = 'clap-audio:tracks:v1' THEN 1 ELSE 0 END) as has_clap,
                  MAX(CASE WHEN model_id != 'clap-audio:tracks:v1' THEN 1 ELSE 0 END) as has_embed
           FROM track_embeddings"""


async def _fetch_enrich_rows(db: aiosqlite.Connection, tracks: list[library.LibraryTrack],
                             downloads_root_id: int | None) -> tuple[list, list]:
    """downloads rows and per-track embedding flags for exactly these tracks."""
    if len(tracks) > _ENRICH_TARGETED_MAX:
        rows = await (await db.execute(f"SELECT {_DL_COLS} FROM downloads")).fetchall()
        emb = await (await db.execute(f"{_EMB_SQL} GROUP BY root_id, rel_path")).fetchall()
        return rows, emb
    paths: set[str] = set()
    sources: set[str] = set()
    by_root: dict[int, set[str]] = {}
    for t in tracks:
        if t.source_kind == "local_root" and t.library_root_id and t.library_root_id != downloads_root_id:
            sources.add(f"{t.library_root_id}:{t.library_rel_path or t.rel_path}")
        else:
            paths.add(t.rel_path)
        if t.library_root_id:
            by_root.setdefault(t.library_root_id, set()).add(t.library_rel_path or t.rel_path)
    rows: list = []
    items = sorted(paths)
    for i in range(0, len(items), _SQLITE_IN_CHUNK):
        chunk = items[i:i + _SQLITE_IN_CHUNK]
        ph = ",".join("?" for _ in chunk)
        rows.extend(await (await db.execute(
            f"SELECT {_DL_COLS} FROM downloads WHERE file_path IN ({ph})", chunk)).fetchall())
    items = sorted(sources)
    for i in range(0, len(items), _SQLITE_IN_CHUNK):
        chunk = items[i:i + _SQLITE_IN_CHUNK]
        ph = ",".join("?" for _ in chunk)
        rows.extend(await (await db.execute(
            f"SELECT {_DL_COLS} FROM downloads WHERE provider = 'local_root' AND source_id IN ({ph})",
            chunk)).fetchall())
    emb: list = []
    for root_id, rels in by_root.items():
        items = sorted(rels)
        for i in range(0, len(items), _SQLITE_IN_CHUNK):
            chunk = items[i:i + _SQLITE_IN_CHUNK]
            ph = ",".join("?" for _ in chunk)
            emb.extend(await (await db.execute(
                f"{_EMB_SQL} WHERE root_id = ? AND rel_path IN ({ph}) GROUP BY root_id, rel_path",
                (root_id, *chunk))).fetchall())
    return rows, emb


async def _enrich_tracks_with_embeddings_and_db(
    db: aiosqlite.Connection,
    tracks: list[library.LibraryTrack],
    user: AuthUser,
) -> None:
    if not tracks:
        return

    downloads_root_id = await local_library.downloads_root_id(db)
    rows, emb_rows = await _fetch_enrich_rows(db, tracks, downloads_root_id)

    def _make_info(r):
        return {
            "id": r["id"],
            "is_18plus": False,
            "refs": {},
            "user_id": None,
            "user_ids": [],
            "provider": r["provider"],
            "source_id": r["source_id"],
            "cover_url": r["cover_url"],
        }

    db_map = {}       # file_path → info  (for download tracks)
    src_map = {}      # source_id → info  (for local_root tracks)
    for r in rows:
        fp = r["file_path"]
        if not fp:
            continue
        target = src_map if fp.startswith("local-root:") else db_map
        info = target.setdefault(fp, _make_info(r))
        if r["id"] and (info["user_id"] is None or r["user_id"] == user.id):
            info["id"] = r["id"]
            info["user_id"] = r["user_id"]
            info["provider"] = r["provider"]
            info["source_id"] = r["source_id"]
            info["cover_url"] = r["cover_url"]
        if r["is_18plus"]:
            info["is_18plus"] = True
        for sid, ref in storage.parse_refs(r["storage_refs"]).items():
            info["refs"].setdefault(sid, ref)
        if r["user_id"] is not None and r["user_id"] not in info["user_ids"]:
            info["user_ids"].append(r["user_id"])
        # also index local_root entries by source_id for fast lookup
        if fp.startswith("local-root:") and r["source_id"]:
            src_map[r["source_id"]] = info

    emb_map = {}
    for r in emb_rows:
        emb_map[(r["root_id"], r["rel_path"])] = (bool(r["has_clap"]), bool(r["has_embed"]))

    # 4. Enrich tracks
    for t in tracks:
        # Downloads-root tracks are scanned as a local_library_root, so they arrive
        # with source_kind="local_root". Restore "download" so the frontend shows
        # the delete button and includes them in the downloaded-map.
        if downloads_root_id and t.library_root_id == downloads_root_id:
            t.source_kind = "download"

        # Downloads-root tracks are indexed like any root, but their downloads row
        # is keyed by the real file_path (rel_path), not by "local-root:...".
        if t.source_kind == "local_root" and t.library_root_id and t.library_root_id != downloads_root_id:
            src_key = f"{t.library_root_id}:{t.library_rel_path or t.rel_path}"
            info = src_map.get(src_key)
        else:
            info = db_map.get(t.rel_path)
        if info:
            t.db_id = info["id"]
            t.is_18plus = info["is_18plus"]
            t.storage_refs = info["refs"]
            t.user_id = info["user_id"]
            t.user_ids = info["user_ids"]
            if not t.provider and info.get("provider"):
                t.provider = info["provider"]
            if not t.source_id and info.get("source_id"):
                t.source_id = info["source_id"]

        # Resolve cover_url for downloaded files:
        #   - Embedded ID3 cover → local endpoint (WebP, served from disk cache).
        #   - No embedded cover → external proxy URL as a fallback until enrichment runs.
        # The local branch keeps the player from ever hitting an external CDN.
        is_downloads = t.source_kind == "download" or t.library_root_id == downloads_root_id
        if is_downloads and not t.cover_url and t.rel_path:
            if t.has_cover:
                from urllib.parse import quote
                t.cover_url = f"/api/library/cover?path={quote(t.rel_path, safe='')}"
            elif info and info.get("cover_url"):
                from image_cache import external_cover_url
                normalized = external_cover_url(info["cover_url"])
                if normalized and (normalized.startswith("/") or normalized.startswith("http")):
                    t.cover_url = normalized

        if t.source_kind == "download":
            key = (downloads_root_id, t.rel_path) if downloads_root_id is not None else None
        else:
            key = (t.library_root_id, t.library_rel_path or t.rel_path) if t.library_root_id is not None else None

        if key and key in emb_map:
            t.has_embeddings_clap, t.has_embeddings_embed = emb_map[key]


def _library_track_order_key(t: library.LibraryTrack) -> tuple[int, float, str]:
    rel_path = t.rel_path or ""
    if t.source_kind != "local_root":
        if t.db_id:
            return (0, -float(t.db_id), rel_path)
        return (0, -float(t.mtime or 0), rel_path)
    return (1, -float(t.mtime or 0), rel_path)


def _dedup_meta_key(t: library.LibraryTrack) -> str:
    return library.meta_dedup_key(t.artist, t.title or t.filename)


def dedup_tracks(
    tracks: list[library.LibraryTrack], by_hash: bool, by_meta: bool
) -> list[library.LibraryTrack]:
    """Collapse duplicates keeping the newest copy. Input MUST already be sorted
    newest-first (_library_track_order_key), so "keep first per key" == keep newest.
    Server-side port of the client _collapseDuplicates: file_hash (byte-identical)
    and/or artist+title meta key, each independently toggled."""
    if not by_hash and not by_meta:
        return tracks
    out = tracks
    if by_hash:
        seen: set[str] = set()
        res = []
        for t in out:
            h = t.file_hash
            if not h:
                res.append(t)
                continue
            if h in seen:
                continue
            seen.add(h)
            res.append(t)
        out = res
    if by_meta:
        seen_meta: set[str] = set()
        res = []
        for t in out:
            k = _dedup_meta_key(t)
            if not k or k == ":":
                res.append(t)
                continue
            if k in seen_meta:
                continue
            seen_meta.add(k)
            res.append(t)
        out = res
    return out


async def _build_all_library_tracks(
    db: aiosqlite.Connection,
    user: AuthUser,
    fmt: Optional[str] = None,
    vis: "library_visibility.Visibility | None" = None,
) -> list[library.LibraryTrack]:
    """Full library track set (no limit), sorted newest-first — the same pipeline
    as library_list, reused by the dedup-aware folder counts."""
    vis = vis or await library_visibility.load(db, user, with_owners=False)
    tracks = await local_library.list_indexed_tracks(
        db, ext=fmt,
        where_sql=None if vis.unrestricted else library_visibility.sql_predicate(vis, "t"),
    )
    dl_root_id = await local_library.downloads_root_id(db)
    await _ensure_download_rows_for_tracks(db, [t for t in tracks if t.library_root_id == dl_root_id])
    await _ensure_download_rows_for_local_roots(db, [t for t in tracks if t.library_root_id != dl_root_id])
    hidden = await _load_hidden(db, user.id)
    if hidden:
        tracks = [t for t in tracks if not _is_hidden(t, hidden)]
    await _enrich_tracks_with_embeddings_and_db(db, tracks, user)
    tracks = filter_tracks(user, tracks)
    tracks = library_visibility.apply(vis, tracks, already_filtered=True)
    tracks.sort(key=_library_track_order_key)
    return tracks


@router.get("/folders")
async def library_folders(
    dedup_hash: bool = False,
    dedup_meta: bool = False,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> list[dict]:
    """Aggregated folder list straight from DB index — fast GROUP BY query.
    With dedup flags, counts are built from the deduplicated track set instead so
    the folder tree stays consistent with the (server-deduped) flat list."""

    # Hide 18+ rows entirely for roles without SEE_18_PLUS (e.g. children).
    can_see_18 = has_permission(user, Permission.SEE_18_PLUS)

    # (count, plus_count) per direct folder
    direct: dict[str, tuple[int, int]] = {}

    vis = await library_visibility.load(db, user, with_owners=bool(dedup_hash or dedup_meta))

    if dedup_hash or dedup_meta:
        # filter_tracks in the build already dropped 18+ for roles without
        # permission, so plus stays 0 for them (matches the SQL branch below).
        tracks = await _build_all_library_tracks(db, user, vis=vis)
        tracks = dedup_tracks(tracks, dedup_hash, dedup_meta)
        for t in tracks:
            fp = (t.folder_path or "").replace("\\", "/")
            plus = 1 if getattr(t, "is_18plus", False) else 0
            old = direct.get(fp, (0, 0))
            direct[fp] = (old[0] + 1, old[1] + plus)
        return _aggregate_folder_counts(direct, can_see_18)

    # local_root: join with downloads to get is_18plus. The visibility predicate
    # and the grant-aware folder expression keep restricted users on this fast
    # path instead of rebuilding the whole track list per request.
    vis_tracks = library_visibility.sql_predicate(vis, "llt")
    folder_expr = library_visibility.sql_folder_expr(vis, "llt")
    rows = await (await db.execute(
        f"""SELECT {folder_expr} AS folder_path, COUNT(*) as cnt,
                  COUNT(CASE WHEN d.is_18plus = 1 THEN 1 END) as plus_cnt
           FROM local_library_tracks llt
           LEFT JOIN downloads d ON d.provider = 'local_root'
             AND d.source_id = CAST(llt.root_id AS TEXT) || ':' || llt.rel_path
           WHERE llt.is_deleted = FALSE AND {vis_tracks}
           GROUP BY folder_path"""
    )).fetchall()
    for r in rows:
        fp = (r["folder_path"] or "").replace("\\", "/")
        old = direct.get(fp, (0, 0))
        direct[fp] = (old[0] + r["cnt"], old[1] + r["plus_cnt"])

    # regular downloads: compute folder from file_path
    vis_dl = library_visibility.sql_predicate_downloads(vis, "downloads")
    dl_rows = await (await db.execute(
        "SELECT file_path, is_18plus FROM downloads"
        " WHERE file_path IS NOT NULL AND file_path NOT LIKE 'local-root:%'"
        f" AND {vis_dl}"
    )).fetchall()
    for r in dl_rows:
        fp = (r["file_path"] or "").replace("\\", "/")
        idx = fp.rfind("/")
        folder = fp[:idx] if idx > 0 else ""
        old = direct.get(folder, (0, 0))
        direct[folder] = (old[0] + 1, old[1] + (1 if r["is_18plus"] else 0))

    return _aggregate_folder_counts(direct, can_see_18)


def _aggregate_folder_counts(
    direct: dict[str, tuple[int, int]], can_see_18: bool
) -> list[dict]:
    """Expand per-folder (count, plus_count) into recursive ancestor counts."""
    path_counts: dict[str, tuple[int, int]] = {}
    for fp, (cnt, plus) in direct.items():
        parts = [p for p in fp.split("/") if p]
        if not parts:
            old = path_counts.get("", (0, 0))
            path_counts[""] = (old[0] + cnt, old[1] + plus)
        else:
            for i in range(1, len(parts) + 1):
                key = "/".join(parts[:i])
                old = path_counts.get(key, (0, 0))
                path_counts[key] = (old[0] + cnt, old[1] + plus)

    result = []
    for k, (cnt, plus) in sorted(path_counts.items()):
        if not can_see_18:
            # Subtract 18+ tracks from count and drop folders that become empty.
            visible = cnt - plus
            if visible <= 0:
                continue
            result.append({"folder_path": k, "track_count": visible, "plus_count": 0})
        else:
            result.append({"folder_path": k, "track_count": cnt, "plus_count": plus})
    return result


class _FolderToggle18PlusReq(BaseModel):
    folder_path: str
    value: bool


@router.patch("/18plus/folder")
async def toggle_18plus_folder(
    req: _FolderToggle18PlusReq,
    user: AuthUser = Depends(require_permission(Permission.MARK_18_PLUS)),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    """Set 18+ on all tracks under folder_path recursively."""
    fp = req.folder_path.rstrip("/")
    prefix = fp + "/"

    # local_root tracks: join via local_library_tracks
    await db.execute(
        """UPDATE downloads SET is_18plus = ?
           WHERE provider = 'local_root' AND source_id IN (
               SELECT CAST(root_id AS TEXT) || ':' || rel_path
               FROM local_library_tracks
               WHERE folder_path = ? OR folder_path LIKE ?
           )""",
        (req.value, fp, prefix + "%"),
    )
    # regular downloads: match by file_path prefix (skip when fp="" to avoid LIKE '/%' matching all)
    if fp:
        await db.execute(
            "UPDATE downloads SET is_18plus = ? WHERE file_path LIKE ? AND file_path NOT LIKE 'local-root:%'",
            (req.value, prefix + "%"),
        )
    await db.commit()
    library.invalidate_cache()
    return {"ok": True}


@router.get("", response_model=list[library.LibraryTrack])
@router.get("/", response_model=list[library.LibraryTrack])
async def library_list(
    format: Optional[str] = None,
    limit: Optional[int] = None,
    dedup_hash: bool = False,
    dedup_meta: bool = False,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> list[library.LibraryTrack]:
    if format and format not in ("mp3", "flac"):
        raise HTTPException(400, f"Unknown format: {format}")

    # LibPerf: phase timings to diagnose slow /api/library
    _t0 = time.monotonic()
    _phases: list[tuple[str, float]] = []
    def _mark(name: str) -> None:
        _phases.append((name, time.monotonic() - _t0))

    # Single source of truth: everything (downloads + connected folders) is
    # indexed in local_library_tracks. No more on-the-fly disk scan.
    root_limit = None
    if limit and limit > 0:
        root_limit = max(limit * 3, limit + 50)
    # A limited + deduped fetch is only the cold-start placeholder page; it dedups
    # the window, which is approximate but instantly replaced by the full
    # (limit=None → exact dedup) fetch. Keeps the fast first paint.
    fmt = format.lower().lstrip(".") if format else None
    vis = await library_visibility.load(db, user, with_owners=False)
    tracks = await local_library.list_indexed_tracks(
        db, limit=root_limit, ext=fmt,
        where_sql=None if vis.unrestricted else library_visibility.sql_predicate(vis, "t"),
    )
    _mark(f"list_indexed_tracks:{len(tracks)}")

    dl_root_id = await local_library.downloads_root_id(db)
    downloads_tracks = [t for t in tracks if t.library_root_id == dl_root_id]
    other_tracks = [t for t in tracks if t.library_root_id != dl_root_id]
    await _ensure_download_rows_for_tracks(db, downloads_tracks)
    await _ensure_download_rows_for_local_roots(db, other_tracks)
    _mark("ensure_rows")

    hidden = await _load_hidden(db, user.id)
    if hidden:
        tracks = [t for t in tracks if not _is_hidden(t, hidden)]
    _mark(f"filter_hidden:{len(tracks)}")

    # Enrich with DB metadata and embeddings in one pass
    await _enrich_tracks_with_embeddings_and_db(db, tracks, user)
    _mark("enrich")

    # Filter after enrichment so root tracks get their is_18plus flag checked
    tracks = filter_tracks(user, tracks)

    tracks = library_visibility.apply(vis, tracks, already_filtered=True)
    _mark(f"visibility:{len(tracks)}")

    tracks.sort(key=_library_track_order_key)
    _mark(f"sort:{len(tracks)}")

    if dedup_hash or dedup_meta:
        tracks = dedup_tracks(tracks, dedup_hash, dedup_meta)
        _mark(f"dedup:{len(tracks)}")

    total = time.monotonic() - _t0
    log.info(
        "LibPerf /api/library total=%.3fs limit=%s phases=[%s]",
        total,
        limit,
        ", ".join(f"{n}@{t:.3f}" for n, t in _phases),
    )

    if limit and limit > 0:
        return tracks[:limit]
    return tracks


_backfill_checked = False


async def _ensure_download_rows_global(db: aiosqlite.Connection) -> None:
    """Once per process: a database written before the scan learned to backfill
    still needs its rows. Every scan does this at its end (local_library.
    ensure_download_rows), so this must not run per request — the statements
    walk the whole index, and a running scan would re-arm any change-based
    guard on every wave."""
    global _backfill_checked
    if _backfill_checked:
        return
    _backfill_checked = True
    await local_library.ensure_download_rows(db)
    await db.commit()


@router.get("/stream")
async def library_stream(
    format: Optional[str] = None,
    dedup_hash: bool = False,
    dedup_meta: bool = False,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """The whole visible library as NDJSON: header line (version, roots), one
    compact track per line, `done`. Same rows as GET /api/library, produced in
    a worker thread so the event loop is free while it streams."""
    if format and format not in ("mp3", "flac"):
        raise HTTPException(400, f"Unknown format: {format}")
    import library_stream
    dl_root_id = await local_library.downloads_root_id(db)
    await _ensure_download_rows_global(db)
    vis = await library_visibility.load(db, user, with_owners=False)
    roots = {int(r["id"]): r["name"] for r in await (await db.execute(
        "SELECT id, name FROM local_library_roots WHERE is_enabled = TRUE"
    )).fetchall()}
    header = {
        "version": await _version_payload(db, user),
        "roots": roots,
        "downloads_root_id": dl_root_id,
    }
    gen = library_stream.iter_chunks(
        header=header, uid=user.id, dl_root_id=dl_root_id,
        adult_filter=not has_permission(user, Permission.SEE_18_PLUS),
        vis_sql=None if vis.unrestricted else library_visibility.sql_predicate(vis, "t"),
        ext=format.lower().lstrip(".") if format else None,
        by_hash=dedup_hash, by_meta=dedup_meta,
    )
    return StreamingResponse(gen, media_type="application/x-ndjson",
                             headers={"Cache-Control": "no-store"})


@router.get("/version")
async def library_version(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    return await _version_payload(db, user)


async def _version_payload(db: aiosqlite.Connection, user: AuthUser) -> dict:
    # Role-aware: hide 18+ from counts for users without SEE_18_PLUS so the
    # client never displays an inflated total it cannot actually browse.
    can_see_18 = has_permission(user, Permission.SEE_18_PLUS)
    plus_filter_downloads = "" if can_see_18 else " AND d.is_18plus = 0"
    # Aliased apart from the `d` that library_visibility's own EXISTS subqueries use.
    plus_join_roots = "" if can_see_18 else (
        " LEFT JOIN downloads adult ON adult.provider = 'local_root'"
        "   AND adult.source_id = CAST(llt.root_id AS TEXT) || ':' || llt.rel_path"
    )
    plus_filter_roots = "" if can_see_18 else " AND COALESCE(adult.is_18plus, 0) = 0"

    # The counts here are the total the client shows before the list itself
    # arrives, so they have to describe what /api/library will really return for
    # this user. Counting the whole index instead advertised 17677 tracks for a
    # library of 14333. `has_hidden` is dropped from the predicate because the
    # client subtracts hidden_count on its own.
    vis = await library_visibility.load(db, user, with_owners=False)
    counted = replace(vis, has_hidden=False)
    visible_tracks = "1" if counted.unrestricted else library_visibility.sql_predicate(counted, "llt")
    visible_downloads = "1" if counted.unrestricted else library_visibility.sql_predicate_downloads(counted, "d")

    downloads = await (await db.execute(
        f"""SELECT COUNT(*) AS count,
                  COALESCE(MAX(downloaded_at), '') AS max_ts,
                  COALESCE(MAX(id), 0) AS max_id
           FROM downloads d
           WHERE {visible_downloads}{plus_filter_downloads}"""
    )).fetchone()
    hidden = await (await db.execute(
        "SELECT COUNT(*) AS count FROM user_hidden_tracks WHERE user_id = ?",
        (user.id,),
    )).fetchone()
    roots = await (await db.execute(
        """SELECT COUNT(*) AS count,
                  COALESCE(MAX(last_scanned_at), '') AS max_scan
           FROM local_library_roots
           WHERE is_enabled = TRUE"""
    )).fetchone()
    root_tracks = await (await db.execute(
        f"""SELECT COUNT(*) AS count,
                  COALESCE(MAX(indexed_at), '') AS max_indexed
           FROM local_library_tracks llt
           JOIN local_library_roots lr ON lr.id = llt.root_id
           {plus_join_roots}
           WHERE lr.is_enabled = TRUE AND llt.is_deleted = FALSE{plus_filter_roots}
             AND {visible_tracks}"""
    )).fetchone()
    deletions = await (await db.execute(
        "SELECT COALESCE(MAX(deleted_at), '') AS max_at FROM local_library_deletions"
    )).fetchone()
    # Real count for every role: it feeds the revision hash and the delta
    # endpoint so children clients detect 18+ flag changes and resync.
    adult_count_value = (await (await db.execute(
        "SELECT COUNT(*) AS count FROM downloads WHERE is_18plus = 1"
    )).fetchone())["count"]
    # Generated covers change what a track looks like without touching the
    # track row, so nothing else here moves when a folder is drawn. Without
    # this the client keeps serving its cached snapshot and the new artwork
    # never appears, refresh or not.
    covers = await (await db.execute(
        "SELECT COUNT(*) AS count, COALESCE(MAX(created_at), '') AS max_created FROM generated_covers"
    )).fetchone()
    visibility_sig = await library_visibility.signature(db, user)
    payload = {
        "db_id": await _library_db_id(),
        "user_id": user.id,
        "role": user.role,
        "visibility": visibility_sig,
        "downloads_count": downloads["count"],
        "downloads_max_id": downloads["max_id"],
        "downloads_max_ts": downloads["max_ts"],
        "hidden_count": hidden["count"],
        "roots_count": roots["count"],
        # Same visible count as root_tracks_count: the client takes max() of the
        # pair, so a raw SUM(track_count) over roots would put the unfiltered
        # total straight back into the badge.
        "roots_track_count": root_tracks["count"],
        "roots_max_scan": roots["max_scan"],
        "root_tracks_count": root_tracks["count"],
        "root_tracks_max_indexed": root_tracks["max_indexed"],
        "deletions_max_at": deletions["max_at"],
        "adult_count": adult_count_value,
        "covers_count": covers["count"],
        "covers_max_created": covers["max_created"],
        "schema_version": 10,
    }
    revision_payload = {
        # Only track/visibility topology fields that should invalidate
        # cached library metadata in browser.
        "user_visibility": visibility_sig,
        "downloads_count": payload["downloads_count"],
        "downloads_max_id": payload["downloads_max_id"],
        "hidden_count": payload["hidden_count"],
        "roots_count": payload["roots_count"],
        "roots_track_count": payload["roots_track_count"],
        "root_tracks_count": payload["root_tracks_count"],
        "root_tracks_max_indexed": payload["root_tracks_max_indexed"],
        "deletions_max_at": payload["deletions_max_at"],
        "adult_count": payload["adult_count"],
        "covers_count": payload["covers_count"],
        "covers_max_created": payload["covers_max_created"],
        # 9: cover redraws change metadata even when the row count stays equal.
        "schema_version": 9,
    }
    raw = json.dumps(revision_payload, sort_keys=True, separators=(",", ":"))
    revision = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    return {
        "version": revision,  # legacy field kept for compatibility
        "library_revision": revision,
        **payload,
    }


@router.get("/roots")
async def library_roots(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> list[dict]:
    _t0 = time.monotonic()
    roots = await local_library.list_roots(db)
    _tList = time.monotonic() - _t0
    if user.is_admin:
        # Admin manages every folder here, including private ones (they only show
        # up in their own track listings in VIS_ADMIN/VIS_SHARED mode).
        owners = await library_visibility.root_owner_names(db)
        log.info("LibPerf /api/library/roots list=%.3fs count=%d admin=1", _tList, len(roots))
        return [dict(r, owner_names=owners.get(int(r["id"]), [])) for r in roots]

    vis = await library_visibility.load(db, user, with_owners=False)
    granted_whole = {g.root_id for g in vis.grants if not g.prefix}

    def _whole_root_visible(rid: int) -> bool:
        if rid == vis.downloads_root_id:
            return True  # own tracks always live there
        if rid in vis.private_root_ids:
            return rid in granted_whole
        return vis.prefs["see_shared_roots"] or rid in granted_whole

    # Counts must match what the user actually gets, not the raw index size.
    counts: dict[int, int] = {}
    if not vis.unrestricted:
        rows = await (await db.execute(
            f"""SELECT t.root_id AS rid, COUNT(*) AS n FROM local_library_tracks t
                WHERE t.is_deleted = FALSE AND {library_visibility.sql_predicate(vis)}
                GROUP BY t.root_id"""
        )).fetchall()
        counts = {int(r["rid"]): int(r["n"]) for r in rows}

    result = []
    for root in roots:
        rid = int(root["id"])
        if not _whole_root_visible(rid):
            continue
        entry = {k: v for k, v in root.items() if k != "path"}
        if not vis.unrestricted:
            entry["track_count"] = counts.get(rid, 0)
        result.append(entry)

    # Sub-folder grants are not roots — surface them as folder entries so the
    # user's collection list matches what the library actually shows.
    shown = {int(r["id"]) for r in result}
    by_id = {int(r["id"]): r for r in roots}
    for g in vis.grants:
        if not g.prefix or g.root_id in shown:
            continue
        # A granted sub-folder is never scanned on its own — show the dates of the
        # root that indexes it instead of "never scanned".
        parent = by_id.get(g.root_id) or {}
        result.append({
            "id": g.root_id,
            "owner_id": None,
            "name": g.name,
            "is_enabled": True,
            "last_scanned_at": parent.get("last_scanned_at"),
            "track_count": await library_visibility.grant_track_count(db, g),
            "created_at": parent.get("created_at"),
            "is_upload_target": False,
            "is_grant": True,
        })
    log.info("LibPerf /api/library/roots list=%.3fs count=%d admin=0", _tList, len(result))
    return result


@router.post("/roots")
async def library_root_add(
    req: _LibraryRootReq,
    scan: bool = True,
    user: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    try:
        return await local_library.add_root(db, path=req.path, name=req.name, owner_id=user.id, scan=scan)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except RuntimeError as exc:
        raise HTTPException(409, str(exc))


@router.post("/roots/{root_id}/scan")
async def library_root_scan(
    root_id: int,
    stream: bool = False,
    user: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
):
    if stream:
        from config import settings
        async def _gen():
            # Streaming runs after the request-scoped `db` is torn down, so open
            # a dedicated connection that lives for the lifetime of the stream.
            async with aiosqlite.connect(str(settings.database_path)) as stream_db:
                stream_db.row_factory = aiosqlite.Row
                await stream_db.execute("PRAGMA foreign_keys=ON")
                await stream_db.execute("PRAGMA busy_timeout=15000")
                async for evt in local_library.scan_root_gen(stream_db, root_id):
                    yield json.dumps(evt, ensure_ascii=False) + "\n"
        return StreamingResponse(_gen(), media_type="application/x-ndjson")

    try:
        return await local_library.scan_root(db, root_id)
    except ValueError as exc:
        raise HTTPException(404, str(exc))
    except RuntimeError as exc:
        raise HTTPException(409, str(exc))


@router.delete("/roots/{root_id}")
async def library_root_delete(
    root_id: int,
    user: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    ok = await local_library.delete_root(db, root_id)
    if not ok:
        raise HTTPException(404, "Library root not found")
    return {"ok": True}


@router.patch("/roots/{root_id}")
async def library_root_update(
    root_id: int,
    req: _LibraryRootUpdateReq,
    user: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    row = await (await db.execute(
        "SELECT id, name, path, is_upload_target, visibility FROM local_library_roots WHERE id = ?",
        (root_id,),
    )).fetchone()
    if not row:
        raise HTTPException(404, "Library root not found")

    sets: list[str] = []
    params: list = []

    if req.name is not None:
        sets.append("name = ?")
        params.append(req.name.strip() or row["name"])

    if req.path is not None:
        from pathlib import Path as _Path
        new_path = req.path.strip()
        if new_path and new_path != row["path"]:
            if not _Path(new_path).exists():
                raise HTTPException(400, f"Path does not exist: {new_path}")
            sets.append("path = ?")
            params.append(new_path)

    if req.is_upload_target is not None:
        if req.is_upload_target:
            await db.execute(
                "UPDATE local_library_roots SET is_upload_target = FALSE WHERE id != ?", (root_id,)
            )
        sets.append("is_upload_target = ?")
        params.append(req.is_upload_target)

    if req.auto_scan is not None:
        import edition
        if req.auto_scan and not edition.feature("auto_scan"):
            raise HTTPException(402, "Automatic rescan requires an active Pro license")
        sets.append("auto_scan = ?")
        params.append(req.auto_scan)

    if req.visibility is not None:
        mode = req.visibility.strip().lower()
        if mode not in library_visibility.VIS_MODES:
            raise HTTPException(400, f"Unknown visibility mode: {req.visibility}")
        if not row["visibility"]:
            # Ordinary mounted roots keep being ruled by the per-user switches.
            raise HTTPException(400, "Folder has no personal owner")
        sets.append("visibility = ?")
        params.append(mode)
        sets.append("is_private = ?")
        params.append(mode != library_visibility.VIS_SHARED)

    if sets:
        params.append(root_id)
        await db.execute(
            f"UPDATE local_library_roots SET {', '.join(sets)} WHERE id = ?", params
        )
        await db.commit()
        local_library._roots_cache.clear() if hasattr(local_library, "_roots_cache") else None

    if req.visibility is not None:
        for uid in await library_visibility.root_audience(db, root_id):
            library_visibility.notify_access(uid)

    updated = await (await db.execute(
        "SELECT id, name, path, is_enabled, track_count, last_scanned_at, is_upload_target, visibility, auto_scan "
        "FROM local_library_roots WHERE id = ?",
        (root_id,)
    )).fetchone()
    return dict(updated)


@router.get("/roots/{root_id}/file", dependencies=[Depends(file_access.guard())])
@router.get("/roots/{root_id}/file/{rel_path:path}", dependencies=[Depends(file_access.guard())])
async def library_root_file(request: Request, root_id: int, rel_path: str = "", path: str | None = None, start: float | None = None, transcode: int | None = None):
    actual_path = path if path is not None else rel_path
    response, transcoded = await _library_root_file_response(root_id, actual_path, start, transcode)
    duration = await _track_duration(root_id, actual_path)
    stream_bps = None
    if isinstance(response, StreamingResponse):
        if transcoded:
            stream_bps = _TRANSCODE_STREAM_BPS
        elif duration:
            stream_bps = (await local_library.resolve_file(root_id, actual_path)).stat().st_size / duration
    await tag_skip.apply(request, response)
    return audio_pacing.pace(response, duration=duration, headers=request.headers, stream_bps=stream_bps)


# Live transcode streams run at the 128k default of stream_transcoded_from
_TRANSCODE_STREAM_BPS = 128_000 / 8


async def _track_duration(root_id: int, rel_path: str) -> float | None:
    db = await read_db()
    row = await (await db.execute(
        "SELECT duration FROM local_library_tracks WHERE root_id = ? AND rel_path = ?",
        (root_id, rel_path),
    )).fetchone()
    return float(row["duration"]) if row and row["duration"] else None


async def _library_root_file_response(root_id: int, actual_path: str, start: float | None, transcode: int | None):
    target = await local_library.resolve_file(root_id, actual_path)
    if not target:
        raise HTTPException(404, "File not found")
    ext = target.suffix.lower()
    should_transcode = ext not in _SAFE_AUDIO_EXTS or (
        transcode == 1 and ext not in _LIGHTWEIGHT_AUDIO_EXTS
    )
    if should_transcode:
        from transcoder import transcoder
        start_seconds = max(0.0, float(start or 0.0))
        cached_path = transcoder._get_cache_path(target)

        # Whole file only from the top: start= promises a stream that begins at
        # that position, and stream_transcoded_from cuts the warm cache itself.
        if start_seconds <= 0:
            cached_response = await transcoder.file_response(
                cached_path,
                media_type="audio/mpeg",
                headers={
                    "Accept-Ranges": "bytes",
                    "Access-Control-Allow-Origin": "*",
                    "Content-Disposition": "inline",
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                },
            )

            if cached_response is not None:
                return cached_response, True

        return StreamingResponse(
            transcoder.stream_transcoded_from(target, start_seconds),
            media_type="audio/mpeg",
            headers={
                "Accept-Ranges": "none",
                "Access-Control-Allow-Origin": "*",
                "Content-Disposition": "inline",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        ), True

    serve_path = target
    if transcode == 1 and target.suffix.lower() == ".mp3":
        from transcoder import transcoder
        try:
            return (await transcoder.remux_response(
                target,
                start_seconds=max(0.0, float(start or 0.0)),
                media_type=_AUDIO_MIMES.get(target.suffix.lower(), "application/octet-stream"),
                headers={"Accept-Ranges": "bytes", "Access-Control-Allow-Origin": "*",
                         "Content-Disposition": "inline", "Cache-Control": "no-store",
                         "X-Content-Type-Options": "nosniff"},
            )), False
        except Exception as e:
            log.warning(f"Remux failed, serving original: {target.name}: {e}")

    # To avoid header encoding errors (especially on Windows),
    # explicitly sanitize or omit filename in response headers.
    return FileResponse(
        serve_path,
        media_type=_AUDIO_MIMES.get(target.suffix.lower(), "application/octet-stream"),
        headers={
            "Accept-Ranges": "bytes",
            "Access-Control-Allow-Origin": "*",
            "Content-Disposition": "inline", # Omit filename in header
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    ), False


@router.get("/roots/{root_id}/cover", dependencies=[Depends(file_access.guard())])
async def library_root_cover(
    root_id: int,
    path: str,
    size: str = "thumb",
    g: str | None = None,
    if_none_match: str | None = Header(default=None),
    if_modified_since: str | None = Header(default=None),
):
    cached = await image_cache.get_local_root_cover(root_id, path, variant=size, build=False)
    if not cached:
        # No real artwork: fall back to the cover we generated for this album.
        # Real art always wins, so a file that gains an embedded cover later
        # simply stops reaching this branch.
        import covers_store
        row = await covers_store.lookup_for_track(await read_db(), root_id, path)
        if row:
            cached = await image_cache.get_generated_cover(row["file_rel"], variant=size, build=False)
            if not cached:
                image_cache.warm_generated_cover(row["file_rel"], size)
        else:
            image_cache.warm_local_root_cover(root_id, path, size)
    return _cover_response(cached, if_none_match, if_modified_since, missing_status=204)


@router.get("/cover-by-hash/{cover_hash}", dependencies=[Depends(file_access.guard_cover_hash)])
async def library_cover_by_hash(
    cover_hash: str,
    size: str = "thumb",
    if_none_match: str | None = Header(default=None),
    if_modified_since: str | None = Header(default=None),
):
    # Content-addressed artwork: every track with identical art shares this
    # URL, so a 50-track album costs the client one request instead of 50.
    db = await read_db()
    rows = await (await db.execute(
        """SELECT t.root_id, t.rel_path FROM local_library_tracks t
           JOIN local_library_roots r ON r.id = t.root_id
           WHERE t.cover_hash = ? AND t.is_deleted = FALSE AND r.is_enabled = TRUE
           LIMIT 3""",
        (cover_hash,),
    )).fetchall()
    img = None
    for row in rows:
        img = await image_cache.get_local_root_cover(int(row["root_id"]), row["rel_path"],
                                                     variant=size, build=False)
        if img:
            break
    if not img and rows:
        image_cache.warm_local_root_cover(int(rows[0]["root_id"]), rows[0]["rel_path"], size)
    return _cover_response(img, if_none_match, if_modified_since, missing_status=204)


@router.get("/cover-gen", dependencies=[Depends(file_access.guard_generated_cover)])
async def library_cover_generated(
    f: str,
    size: str = "thumb",
    if_none_match: str | None = Header(default=None),
    if_modified_since: str | None = Header(default=None),
):
    # Generated art by its own file: album-shared, redraw changes the name.
    from config import settings
    base = settings.generated_covers_dir.resolve()
    try:
        (base / f).resolve().relative_to(base)
    except (ValueError, OSError):
        raise HTTPException(400, "bad path")
    img = await image_cache.get_generated_cover(f, variant=size, build=False)
    if not img:
        image_cache.warm_generated_cover(f, size)
    return _cover_response(img, if_none_match, if_modified_since, missing_status=204)


async def _provider_cover_candidates(provider: str | None, source_id: str | None, slow: bool) -> list[str]:
    """URLs from the track's own provider (thumbnails, API extraction)."""
    from providers import registry
    if not provider or not source_id:
        return []
    p = registry.get(provider)
    if not p or bool(getattr(p, "cover_lookup_slow", False)) != slow:
        return []
    fn = getattr(p, "cover_url_candidates", None)
    if not fn:
        return []
    try:
        return await fn(source_id) or []
    except Exception as e:
        log.warning("Cover candidates failed for %s: %s", provider, e)
        return []


async def _metadata_cover_urls(artist: str, title: str) -> list[str]:
    """Cover URLs from metadata search: an installed metadata module, then any
    provider that can look a cover up itself."""
    from providers import metadata_lookup, registry
    urls: list[str] = []
    if not (artist or title):
        return urls
    try:
        meta = await metadata_lookup(artist, title)
        if meta and meta.get("cover_url"):
            urls.append(meta["cover_url"])
    except Exception:
        pass
    for p in registry.get_all_raw():
        fn = getattr(p, "find_cover_by_metadata", None)
        if not fn:
            continue
        try:
            url = await fn(artist, title)
            if url:
                urls.append(url)
        except Exception:
            continue
    return urls


_covers_warm_job: dict = {"status": "idle"}


@router.get("/roots/covers/status")
async def library_covers_status(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    missing = await local_library.missing_cover_tracks(db)
    row = await (await db.execute(
        """SELECT COUNT(*) FROM local_library_tracks t
           JOIN local_library_roots r ON r.id = t.root_id
           WHERE t.is_deleted = FALSE AND t.has_cover = TRUE AND r.is_enabled = TRUE"""
    )).fetchone()
    total = int(row[0])
    return {
        "total": total,
        "cached": total - len(missing),
        "missing": len(missing),
        "job": _covers_warm_job,
    }


@router.post("/roots/covers/warm")
async def library_covers_warm(
    user: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    """Backfill webp thumbs for indexed tracks the post-scan warmup missed
    (killed by a restart, or files added before ingest-time warming existed)."""
    global _covers_warm_job
    import asyncio
    if _covers_warm_job.get("status") == "running":
        return _covers_warm_job
    missing = await local_library.missing_cover_tracks(db)
    job = {"status": "running", "done": 0, "failed": 0, "total": len(missing)}
    _covers_warm_job = job

    async def _run() -> None:
        import image_cache
        sem = asyncio.Semaphore(6)

        async def _one(root_id: int, rel_path: str) -> None:
            async with sem:
                try:
                    img = await image_cache.get_local_root_cover(root_id, rel_path, "thumb")
                    if not img:
                        job["failed"] += 1
                except Exception:
                    job["failed"] += 1
                finally:
                    job["done"] += 1

        await asyncio.gather(*[_one(r, p) for r, p in missing])
        job["status"] = "done"

    asyncio.create_task(_run())
    return job


@router.post("/refresh-cover")
async def library_refresh_cover(
    req: _RefreshCoverReq,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    from config import settings
    from ingest import tagger

    await file_access.ensure(user, None, req.path)

    row = await (await db.execute(
        "SELECT provider, source_id, cover_url, artist, title FROM downloads WHERE file_path = ?",
        (req.path,),
    )).fetchone()
    if not row:
        raise HTTPException(404, "Track not found in downloads")

    base = settings.downloads_dir.resolve()
    file_path = (base / req.path).resolve()
    try:
        file_path.relative_to(base)
    except ValueError:
        raise HTTPException(403, "Invalid path")
    if not file_path.exists():
        raise HTTPException(404, "File not found")

    cover: bytes | None = None
    source: str | None = None
    new_cover_url: str | None = None

    embedded_cover = await library.extract_cover(req.path)
    if embedded_cover:
        library.invalidate_cache()
        return {"ok": True, "source": "embedded"}

    async def _try_cover_url(url: str | None, src: str) -> bool:
        nonlocal cover, source, new_cover_url
        if not url:
            return False
        fetched = await tagger.fetch_cover(url)
        if not fetched:
            return False
        cover = fetched
        source = src
        if url != row["cover_url"]:
            new_cover_url = url
        return True

    await _try_cover_url(row["cover_url"], "download-url")

    if not cover:
        for slow in (True, False):
            for url in await _provider_cover_candidates(row["provider"], row["source_id"], slow=slow):
                if await _try_cover_url(url, row["provider"]):
                    break
            if cover:
                break

    if not cover:
        for url in await _metadata_cover_urls(row["artist"] or "", row["title"] or ""):
            if await _try_cover_url(url, "metadata"):
                source = "metadata"
                break

    if not cover:
        raise HTTPException(404, "Cover not found from any source")

    ok = tagger.embed_cover(file_path, cover)
    if not ok:
        raise HTTPException(500, "Failed to embed cover into file")

    if new_cover_url:
        await db.execute(
            "UPDATE downloads SET cover_url = ? WHERE file_path = ?",
            (new_cover_url, req.path),
        )
        await db.commit()

    library.invalidate_cache()
    return {"ok": True, "source": source}


@router.patch("/18plus")
async def toggle_18plus(
    req: _Toggle18PlusReq,
    user: AuthUser = Depends(require_permission(Permission.MARK_18_PLUS)),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    result = await db.execute(
        "UPDATE downloads SET is_18plus = ? WHERE id = ?",
        (req.value, req.id),
    )
    await db.commit()
    if result.rowcount == 0:
        raise HTTPException(404, "Track not found")
    library.invalidate_cache()
    return {"ok": True}


@router.patch("/18plus/batch")
async def batch_toggle_18plus(
    req: _BatchToggle18PlusReq,
    user: AuthUser = Depends(require_permission(Permission.MARK_18_PLUS)),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    if not req.ids:
        return {"ok": True, "updated": 0}
    for i in range(0, len(req.ids), 500):
        chunk = req.ids[i:i + 500]
        placeholders = ",".join("?" * len(chunk))
        await db.execute(
            f"UPDATE downloads SET is_18plus = ? WHERE id IN ({placeholders})",
            [req.value, *chunk],
        )
    await db.commit()
    library.invalidate_cache()
    return {"ok": True, "updated": len(req.ids)}


@router.get("/track-owners", response_model=dict)
async def library_track_owners(
    path: str,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    """Who put this file in the library. Deliberately a separate call: joining
    downloads into /api/library would cost a join over thousands of rows and
    would ride into the IDB snapshot and every delta sync for a field only the
    details dialog ever reads."""
    rel = (path or "").replace("\\", "/").strip("/")
    if not rel:
        return {"owners": []}
    rows = await (await db.execute(
        """SELECT DISTINCT u.id AS user_id, u.login, d.provider
           FROM downloads d JOIN users u ON u.id = d.user_id
           WHERE d.file_path = ? AND d.user_id IS NOT NULL""",
        (rel,),
    )).fetchall()
    return {"owners": [
        {"login": r["login"], "provider": r["provider"] or "", "is_self": int(r["user_id"]) == user.id}
        for r in rows
    ]}


@router.post("/hide", response_model=dict)
async def library_hide(
    path: str,
    library_root_id: Optional[int] = None,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    """Hide a track for this user only — the file and every other user's view
    stay untouched. Non-admins already get this automatically when a delete
    would hit a shared file; an admin has to ask for it, since their delete is
    always the physical one."""
    rel = (path or "").replace("\\", "/").strip("/")
    if not rel:
        raise HTTPException(400, "path is required")
    root_id = library_root_id
    if root_id is None:
        root_id = await local_library.downloads_root_id(db)
    await db.execute(
        "INSERT OR IGNORE INTO user_hidden_tracks (user_id, rel_path, root_id) VALUES (?, ?, ?)",
        (user.id, rel, root_id),
    )
    await db.commit()
    library.invalidate_cache()
    return {"ok": True, "action": "hidden", "hidden": rel}


@router.delete("", response_model=dict, dependencies=[Depends(file_access.guard("library_root_id"))])
@router.delete("/", response_model=dict, dependencies=[Depends(file_access.guard("library_root_id"))])
async def library_delete(
    path: str,
    force: bool = False,
    library_root_id: Optional[int] = None,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    dl_root_id = await local_library.downloads_root_id(db)

    # Connected folder (not downloads).
    if library_root_id is not None and library_root_id != dl_root_id:
        root_row = await (await db.execute(
            "SELECT owner_id, is_private FROM local_library_roots WHERE id = ?", (library_root_id,)
        )).fetchone()
        if root_row is None:
            raise HTTPException(404, "Library root not found")

        # A personal folder (granted to this user) behaves like their own files:
        # remove from disk when the mount allows it, otherwise keep the file and
        # tombstone the row — a rescan won't bring it back either way.
        own_folder = bool(root_row["is_private"]) and (
            root_row["owner_id"] == user.id or user.is_admin
        )
        if own_folder or user.is_admin:
            removed = False
            if own_folder:
                removed = await local_library.delete_root_file(library_root_id, path)
            await db.execute(
                "UPDATE local_library_tracks SET is_deleted = TRUE WHERE root_id = ? AND rel_path = ?",
                (library_root_id, path),
            )
            await local_library.record_deletion(db, library_root_id, path)
            await db.commit()
            return {"ok": True, "action": "deleted" if removed else "hidden", "deleted": path}

        # Someone else's folder (or a read-only shared mount): hide it for this
        # user only. The file and the other users' view stay untouched.
        await db.execute(
            "INSERT OR IGNORE INTO user_hidden_tracks (user_id, rel_path, root_id) VALUES (?, ?, ?)",
            (user.id, path, library_root_id),
        )
        await db.commit()
        return {"ok": True, "action": "hidden", "deleted": path}

    async def _purge_index():
        if dl_root_id is not None:
            await db.execute(
                "DELETE FROM local_library_tracks WHERE root_id = ? AND rel_path = ?",
                (dl_root_id, path),
            )
            await local_library.record_deletion(db, dl_root_id, path)

    if not user.is_admin:
        # Referenced by anyone else? user_id IS NULL means a scanned/shared row
        # (SQL `NULL != id` is NULL, not TRUE — without this the count came out 0
        # and a non-admin physically deleted shared files).
        row = await (await db.execute(
            "SELECT COUNT(*) FROM downloads WHERE file_path = ? AND (user_id IS NULL OR user_id != ?)",
            (path, user.id),
        )).fetchone()
        other_refs = row[0] if row else 0

        if other_refs > 0:
            # Track referenced by another user — only hide for current user
            await db.execute(
                "INSERT OR IGNORE INTO user_hidden_tracks (user_id, rel_path, root_id) VALUES (?, ?, ?)",
                (user.id, path, dl_root_id),
            )
            await db.commit()
            return {"ok": True, "action": "hidden"}
        else:
            # Owned solely by current user — physical deletion: file + DB
            await library.delete_track(path)
            await db.execute("DELETE FROM downloads WHERE file_path = ? AND user_id = ?", (path, user.id))
            await db.execute("DELETE FROM user_hidden_tracks WHERE rel_path = ?", (path,))
            await _purge_index()
            await db.commit()
            return {"ok": True, "action": "deleted", "deleted": path}

    # Admin deletion logic:
    if not force:
        sql = """
            SELECT DISTINCT u.login FROM users u WHERE u.id IN (
                SELECT user_id FROM downloads WHERE file_path = ? AND user_id != ?
                UNION
                SELECT l.owner_id FROM labels l
                JOIN track_labels tl ON l.id = tl.label_id
                JOIN downloads d ON d.id = tl.download_id
                WHERE d.file_path = ? AND l.owner_id != ?
            )
        """
        rows = await (await db.execute(sql, (path, user.id, path, user.id))).fetchall()
        if rows:
            from fastapi.responses import JSONResponse
            other_users = [r["login"] for r in rows]
            return JSONResponse(
                status_code=409,
                content={
                    "error": "track_in_use",
                    "message": f"Track is in use by users: {', '.join(other_users)}",
                    "users": other_users,
                }
            )

    # Physical deletion (admin): file + DB. Purge records even if physical file
    # is missing (unsynced state) to prevent orphan entries.
    await library.delete_track(path)
    await db.execute("DELETE FROM downloads WHERE file_path = ?", (path,))
    await db.execute("DELETE FROM user_hidden_tracks WHERE rel_path = ?", (path,))
    await _purge_index()
    await db.commit()
    return {"ok": True, "action": "deleted", "deleted": path}

class _StoreReq(BaseModel):
    path: str
    library_root_id: Optional[int] = None
    title: Optional[str] = None
    artist: Optional[str] = None
    album: Optional[str] = None


@router.post("/store/{storage_id}")
async def library_store(
    storage_id: str,
    req: _StoreReq,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    """Put a library file into a storage (storage.py) and keep its ref."""
    from config import settings

    await file_access.ensure(user, req.library_root_id, req.path)
    downloads_root = await local_library.downloads_root_id(db)
    if req.library_root_id is not None:
        file_path = await local_library.resolve_file(req.library_root_id, req.path)
    else:
        base = settings.downloads_dir.resolve()
        target = (base / req.path).resolve()
        try:
            target.relative_to(base)
            file_path = target
        except ValueError:
            file_path = None

    if not file_path or not file_path.exists():
        raise HTTPException(404, "File not found")

    prov = storage.get(storage_id)
    if prov is None:
        raise HTTPException(404, "Storage not installed")

    track = Track(
        provider="local",
        source_id=req.path,
        title=req.title or file_path.stem,
        artist=req.artist or "",
        album=req.album,
    )
    ref = await prov.store(file_path, track, user.id)
    if not ref:
        raise HTTPException(502, "Store failed")

    key = req.path if req.library_root_id in (None, downloads_root) else f"local-root:{req.library_root_id}:{req.path}"
    rows = await (await db.execute("SELECT id FROM downloads WHERE file_path = ?", (key,))).fetchall()
    for row in rows:
        await storage.save_refs(db, row[0], {storage_id: ref})
    await db.commit()

    return {"ok": True, "storage": storage_id, "ref": ref}


@router.post("/clear")
async def library_clear_all(
    user: AuthUser = Depends(require_permission(Permission.CLEAR_GLOBAL_LIBRARY)),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    root_id = await local_library.ensure_downloads_root(db)
    if local_library.scan_running(root_id):
        raise HTTPException(409, "The library is being scanned, try again when it is done")
    # Folders connected on their own may sit inside the downloads folder: they are not downloads.
    keep = {Path(r["path"]) for r in await local_library.list_roots(db) if int(r["id"]) != root_id}
    n = await library.clear_all(keep)
    log.info("downloads folder cleared by %s: %d files", user.login, n)
    await local_library.scan_root(db, root_id)
    return {"ok": True, "removed": n}

def _image_headers(img: image_cache.CachedImage) -> dict[str, str]:
    from config import settings
    max_age = settings.image_cache_http_max_age_days * 24 * 60 * 60
    return {
        "Cache-Control": f"public, max-age={max_age}, immutable",
        "ETag": img.etag,
        "Last-Modified": format_datetime(img.updated_at, usegmt=True),
        "X-Image-Cache-Key": img.key,
    }


def _image_not_modified(
    img: image_cache.CachedImage,
    if_none_match: str | None,
    if_modified_since: str | None,
) -> bool:
    if if_none_match and img.etag in [part.strip() for part in if_none_match.split(",")]:
        return True
    if if_modified_since:
        try:
            since = parsedate_to_datetime(if_modified_since)
            return img.updated_at.replace(microsecond=0) <= since.replace(microsecond=0)
        except Exception:
            return False
    return False


def _cover_response(
    img: image_cache.CachedImage | None,
    if_none_match: str | None,
    if_modified_since: str | None,
    missing_status: int = 404,
):
    if not img:
        # Short-lived: generation/rescan may fill this in, the client must retry.
        return Response(status_code=missing_status, headers={
            "Cache-Control": "no-store, max-age=0",
            "Retry-After": "1",
        })
    headers = _image_headers(img)
    if _image_not_modified(img, if_none_match, if_modified_since):
        return Response(status_code=304, headers=headers)
    return FileResponse(img.path, media_type=img.mime, headers=headers)


@router.get("/cover", dependencies=[Depends(file_access.guard())])
async def library_cover(
    path: str,
    size: str = "thumb",
    g: str | None = None,
    if_none_match: str | None = Header(default=None),
    if_modified_since: str | None = Header(default=None),
):
    img = await image_cache.get_local_cover(path, variant=size, build=False)
    if not img:
        # Downloads-folder tracks ask for their art here rather than through
        # /roots/{id}/cover, so the generated fallback has to live in both.
        import covers_store
        db = await read_db()
        root_id = await local_library.downloads_root_id(db)
        row = await covers_store.lookup_for_track(db, root_id, path) if root_id else None
        if row:
            img = await image_cache.get_generated_cover(row["file_rel"], variant=size, build=False)
            if not img:
                image_cache.warm_generated_cover(row["file_rel"], size)
        else:
            image_cache.warm_local_cover(path, size)
    # 204, not 404: artwork can appear on its own while the page is open, and
    # an hour-long "no cover" made the browser stop asking.
    return _cover_response(img, if_none_match, if_modified_since, missing_status=204)


class _DedupItem(BaseModel):
    id: str
    fast_hash: str = ""
    artist: str = ""
    title: str = ""


class _DedupCheckReq(BaseModel):
    items: list[_DedupItem]


_DEDUP_MAX_ITEMS = 5000
_DEDUP_SQL_CHUNK = 400


async def _known_hashes(db: aiosqlite.Connection, hashes: set[str]) -> set[str]:
    known: set[str] = set()
    values = [h for h in hashes if h]
    for start in range(0, len(values), _DEDUP_SQL_CHUNK):
        chunk = values[start:start + _DEDUP_SQL_CHUNK]
        marks = ",".join("?" * len(chunk))
        for sql in (
            f"SELECT file_hash FROM downloads WHERE file_hash IN ({marks})",
            f"SELECT file_hash FROM local_library_tracks WHERE file_hash IN ({marks})"
            " AND (is_deleted IS NULL OR is_deleted = 0)",
        ):
            rows = await (await db.execute(sql, chunk)).fetchall()
            known.update(row["file_hash"] for row in rows if row["file_hash"])
    return known


async def _known_meta_keys(db: aiosqlite.Connection) -> set[str]:
    keys: set[str] = set()
    rows = await (await db.execute("SELECT artist, title FROM downloads")).fetchall()
    for row in rows:
        keys.add(library.meta_dedup_key(row["artist"], row["title"]))
    rows = await (await db.execute(
        "SELECT artist, title, filename FROM local_library_tracks"
        " WHERE (is_deleted IS NULL OR is_deleted = 0)"
    )).fetchall()
    for row in rows:
        keys.add(library.meta_dedup_key(row["artist"], row["title"] or row["filename"]))
    keys.discard(":")
    return keys


@router.post("/dedup-check")
async def library_dedup_check(
    req: _DedupCheckReq,
    _user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    """Tell a client which of its local files the server already has.

    Only hashes and metadata travel, so a phone never uploads bytes just to
    learn they were duplicates. `fast_hash` is library.calculate_fast_hash:
    md5 of the first 256 KB, a colon, and the file size."""
    items = req.items[:_DEDUP_MAX_ITEMS]
    if not items:
        return {"results": [], "truncated": False}

    by_hash = await _known_hashes(db, {i.fast_hash for i in items})
    unresolved = [i for i in items if not (i.fast_hash and i.fast_hash in by_hash)]
    by_meta = await _known_meta_keys(db) if unresolved else set()

    results = []
    for item in items:
        if item.fast_hash and item.fast_hash in by_hash:
            state = "known_by_hash"
        elif library.meta_dedup_key(item.artist, item.title) in by_meta:
            state = "known_by_meta"
        else:
            state = "new"
        results.append({"id": item.id, "state": state})

    return {"results": results, "truncated": len(req.items) > _DEDUP_MAX_ITEMS}
