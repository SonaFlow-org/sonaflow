from __future__ import annotations

from email.utils import format_datetime, parsedate_to_datetime

from fastapi import APIRouter, Header, HTTPException, Response
from fastapi.responses import FileResponse, StreamingResponse

import image_cache
from config import settings

router = APIRouter(prefix="/api/images", tags=["images"])


def _not_modified(img: image_cache.CachedImage, if_none_match: str | None, if_modified_since: str | None) -> bool:
    if if_none_match and img.etag in [part.strip() for part in if_none_match.split(",")]:
        return True
    if if_modified_since:
        try:
            since = parsedate_to_datetime(if_modified_since)
            return img.updated_at.replace(microsecond=0) <= since.replace(microsecond=0)
        except Exception:
            return False
    return False


def _headers(img: image_cache.CachedImage) -> dict[str, str]:
    max_age = settings.image_cache_http_max_age_days * 24 * 60 * 60
    return {
        "Cache-Control": f"public, max-age={max_age}, immutable",
        "ETag": img.etag,
        "Last-Modified": format_datetime(img.updated_at, usegmt=True),
        "X-Image-Cache-Key": img.key,
        # Prevent the browser from re-interpreting a cached blob as an active document.
        "X-Content-Type-Options": "nosniff",
    }


@router.get("/cover")
async def external_cover(
    url: str,
    size: str = "thumb",
    r: int = 0,
    if_none_match: str | None = Header(default=None),
    if_modified_since: str | None = Header(default=None),
):
    # r (redirect-on-miss) is accepted for backwards compat but ignored:
    # redirecting <img> to the origin CDN breaks on HTTPS deployments
    # (mixed content, CSP, hotlink protection) and stalls first paint.
    kind, payload, mime = await image_cache.get_external_cover_stream(url, variant=size)
    if kind == "cached":
        img = payload
        headers = _headers(img)
        if _not_modified(img, if_none_match, if_modified_since):
            return Response(status_code=304, headers=headers)
        return FileResponse(img.path, media_type=img.mime, headers=headers)
    if kind == "stream":
        # First-time miss: proxy the origin bytes straight through instead of
        # blocking on a full fetch + webp encode. The encoded variant is
        # cached in the background, so the next request hits the branch
        # above with proper long-lived headers -- this response is
        # intentionally not cached client-side.
        return StreamingResponse(payload, media_type=mime, headers={"Cache-Control": "no-store"})
    raise HTTPException(404, "Cover not found")


@router.get("/cover-meta")
async def meta_cover(
    artist: str = "",
    title: str = "",
    size: str = "thumb",
    if_none_match: str | None = Header(default=None),
    if_modified_since: str | None = Header(default=None),
):
    # Never resolve inside the request: a cover lookup is two or three upstream
    # calls plus a re-encode, and a chart page asks for a hundred of them at
    # once -- that queue is what the audio request then waits behind. Answer
    # instantly, build it in the background, let the client come back.
    img = await image_cache.get_meta_cover(artist, title, variant=size, build=False)
    if not img:
        headers = {"Cache-Control": "no-store, max-age=0"}
        if await image_cache.meta_cover_missing(artist, title, size):
            headers["X-Cover"] = "none"  # looked up, nothing found: no point in asking again
        else:
            image_cache.warm_meta_cover(artist, title, size)
            headers["Retry-After"] = "1"
        return Response(status_code=204, headers=headers)
    headers = _headers(img)
    if _not_modified(img, if_none_match, if_modified_since):
        return Response(status_code=304, headers=headers)
    return FileResponse(img.path, media_type=img.mime, headers=headers)
