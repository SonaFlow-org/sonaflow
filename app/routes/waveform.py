"""`/api/waveform` — peaks for the seek-bar waveform.

Addressing mirrors the two local file routes: `?path=` inside the downloads
folder (routes/stream.py `/files`) or `?root_id=&path=` inside a library root
(routes/library_api.py `/roots/{id}/file`). Anything the server does not hold
as a file has no waveform.

The body is the raw peak bytes, one per point (1024 of them), not JSON: it is
a quarter of the size and the client hands it straight to a Uint8Array.
"""
from __future__ import annotations

import logging
from pathlib import Path

from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel

import file_access
import local_library
import waveform
from auth import AuthUser, require_admin, require_user
from config import settings

log = logging.getLogger("sonaflow.waveform")

router = APIRouter(prefix="/api/waveform", tags=["waveform"])

_CACHE_CONTROL = "private, max-age=604800"


async def _resolve(root_id: int | None, path: str) -> Path | None:
    if root_id is not None:
        return await local_library.resolve_file(root_id, path)
    return local_library.robust_resolve(settings.downloads_dir.resolve(), path)


@router.get("", dependencies=[Depends(file_access.guard())])
async def waveform_peaks(
    request: Request,
    path: str,
    root_id: int | None = None,
    _user: AuthUser = Depends(require_user),
):
    target = await _resolve(root_id, path)
    if not target:
        raise HTTPException(404, "File not found")
    return await peaks_response(request, target, root_id, path)


async def peaks_response(request: Request, target: Path, root_id: int | None, path: str) -> Response:
    """The answer for a file the caller has already checked access to; share links use it too."""
    try:
        key = waveform.cache_key(target)
    except OSError:
        raise HTTPException(404, "File not found")

    etag = f'"{key}"'
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": _CACHE_CONTROL})

    # peaks are stored per track, so a downloads file gets the reserved root id
    try:
        data = await waveform.get_peaks(
            target, root_id if root_id is not None else waveform.DOWNLOADS_ROOT, path)
    except waveform.FfmpegMissing:
        raise HTTPException(503, "ffmpeg is not available")
    except Exception as exc:
        log.warning("waveform failed for %s: %s", target.name, exc)
        raise HTTPException(500, "Waveform failed")

    # Raw bytes, one per point: a quarter of the JSON array and nothing to parse
    return Response(
        content=bytes(bytearray(data["peaks"])),
        media_type="application/octet-stream",
        headers={"ETag": etag, "Cache-Control": _CACHE_CONTROL},
    )


class GenerateRequest(BaseModel):
    root_id: int


async def _root_path(root_id: int) -> Path:
    root = await local_library.root_path(root_id)
    if not root:
        raise HTTPException(404, "Library root not found")
    return root


@router.post("/generate")
async def generate(body: GenerateRequest, _admin: AuthUser = Depends(require_admin)) -> dict:
    """Decode every track of a root that has no stored peaks."""
    root = await _root_path(body.root_id)
    return await waveform.backfill_root(body.root_id, root)


@router.get("/generate/status")
async def generate_status(root_id: int, _admin: AuthUser = Depends(require_admin)) -> dict:
    """Job progress plus how much of the root is covered, so a panel opened
    long after the scan still shows where the decoding stands."""
    state = waveform.job_state(root_id) or {
        "root_id": root_id, "total": 0, "done": 0, "failed": 0, "status": "idle", "error": "",
    }
    return {**state, **await waveform.coverage(root_id)}


@router.post("/generate/stop")
async def generate_stop(root_id: int, _admin: AuthUser = Depends(require_admin)) -> dict:
    return {"ok": waveform.stop(root_id)}


@router.get("/bundle")
async def bundle(
    root_id: int,
    after: str = "",
    limit: int = 500,
    user: AuthUser = Depends(require_user),
) -> Response:
    """A page of a root's peaks as one body, so a library already pulled track
    by track does not need a request per waveform.

    Layout: 4-byte count, then per entry a 2-byte path length, the path in
    UTF-8, a 2-byte point count and that many bytes. Base64 would have cost a
    third more for nothing; these bytes are not text.
    """
    rows = await waveform.stored_page(root_id, after, limit)
    last = rows[-1][0] if rows else ""
    rows = [r for r in rows if await file_access.may_open(user, root_id, r[0])]
    out = bytearray(len(rows).to_bytes(4, "big"))
    for rel_path, peaks in rows:
        raw = rel_path.encode("utf-8")
        out += len(raw).to_bytes(2, "big") + raw
        out += len(peaks).to_bytes(2, "big") + peaks
    return Response(
        content=bytes(out),
        media_type="application/octet-stream",
        headers={
            "Cache-Control": "no-store",
            # the path to resume from, so the client needs no bookkeeping of its own
            "X-Waveform-Next": quote(last),
            "X-Waveform-Count": str(len(rows)),
        },
    )
