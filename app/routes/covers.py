from __future__ import annotations

import logging
from typing import Optional

import aiosqlite
from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel

import covers_job
import covers_store
from auth import AuthUser, require_admin, require_user
from covers.styles import STYLE_IDS
from db import get_db

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/covers", tags=["covers"])


class GenerateRequest(BaseModel):
    root_id: int
    style: str = "random"
    mode: str = "incremental"      # incremental | full


class PreviewRequest(BaseModel):
    root_id: int
    per_style: int = 2


def _validate_style(style: str) -> str:
    if style in STYLE_IDS or style == "random":
        return style
    raise HTTPException(400, f"unknown style: {style}")


@router.get("/styles")
async def list_styles(_admin: AuthUser = Depends(require_admin)) -> dict:
    from covers.styles import STYLES
    return {"styles": [{"id": s.id, "name": s.name} for s in STYLES.values()]}


@router.get("/stats")
async def cover_stats(
    root_id: int,
    _admin: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    stats = await covers_store.stats(db, root_id)
    stats["job"] = covers_job.job_state(root_id)
    stats["workers"] = covers_job.worker_count()
    stats["clap"] = await _clap_coverage(db, root_id)
    return stats


async def _clap_coverage(db: aiosqlite.Connection, root_id: int) -> dict:
    """How much of this folder the audio model actually heard — the modal uses
    it to tell the user whether palettes come from the sound or from the hash."""
    row = await (await db.execute(
        """SELECT COUNT(*) AS c FROM local_library_tracks t
           JOIN track_embeddings e
             ON e.root_id = t.root_id AND e.rel_path = t.rel_path
            AND e.model_id LIKE ? AND e.vec_norm > 0
           WHERE t.root_id = ? AND t.has_cover = 0
             AND (t.is_deleted IS NULL OR t.is_deleted = 0)""",
        (covers_job.CLAP_PREFIX + "%", root_id),
    )).fetchone()
    return {"tracks_with_vector": int(row["c"]) if row else 0}


@router.post("/generate")
async def generate(
    body: GenerateRequest,
    _admin: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    if body.mode not in ("incremental", "full"):
        raise HTTPException(400, "mode must be incremental or full")
    style = _validate_style(body.style)
    root = await (await db.execute(
        "SELECT id FROM local_library_roots WHERE id = ?", (body.root_id,)
    )).fetchone()
    if not root:
        raise HTTPException(404, "Library root not found")
    return await covers_job.start(body.root_id, style, body.mode)


@router.get("/generate/status")
async def generate_status(root_id: int, _admin: AuthUser = Depends(require_admin)) -> dict:
    return covers_job.job_state(root_id) or {"status": "idle", "root_id": root_id,
                                             "done": 0, "total": 0, "failed": 0}


@router.post("/generate/stop")
async def generate_stop(root_id: int, _admin: AuthUser = Depends(require_admin)) -> dict:
    return {"ok": covers_job.stop(root_id)}


@router.post("/preview")
async def preview(
    body: PreviewRequest,
    _admin: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    images = await covers_job.preview(db, body.root_id, list(STYLE_IDS),
                                      per_style=max(1, min(3, body.per_style)))
    return {"previews": images}


@router.get("/render")
async def render_by_meta(
    artist: str = "",
    album: str = "",
    title: str = "",
    filename: str = "",
    folder: str = "",
    size: str = "thumb",
    _user: AuthUser = Depends(require_user),
    if_none_match: str | None = Header(default=None),
    if_modified_since: str | None = Header(default=None),
):
    """Deterministic cover for a track the server has no row for — the APK asks
    here for device-local files without artwork. Same metadata, same picture."""
    if not (artist or album or title or filename or folder):
        raise HTTPException(400, "metadata required")
    from covers.seed import album_key
    import image_cache
    from routes.library_api import _cover_response

    row = {"artist": artist or None, "album": album or None, "title": title or None,
           "filename": filename or None, "folder_path": folder or None,
           "rel_path": filename or None}
    key = album_key(row["artist"], row["album"], row["folder_path"],
                    row["rel_path"], row["filename"])
    img = await image_cache.get_adhoc_generated_cover(
        key, size, lambda: covers_job.render_adhoc(row))
    return _cover_response(img, if_none_match, if_modified_since)
