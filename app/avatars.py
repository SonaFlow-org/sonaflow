"""User pictures: one square WebP per account, kept beside the cache.

Nothing here goes online by itself: lookup() runs only when somebody presses the button.
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import os
from pathlib import Path

import httpx

from config import settings

log = logging.getLogger(__name__)

SIZE = 256
MAX_BYTES = 10 * 1024 * 1024
MAX_PIXELS = 60_000_000

# Self-hosted apps use Libravatar and Gravatar; both take the SHA-256 of the address.
_SERVICES = (
    "https://seccdn.libravatar.org/avatar/{h}?s={s}&d=404",
    "https://www.gravatar.com/avatar/{h}?s={s}&d=404",
)


_write_lock = asyncio.Lock()


class BadImage(ValueError):
    pass


def path_for(user_id: int) -> Path:
    return settings.cache_dir.parent / "avatars" / f"{int(user_id)}.webp"


def version(user_id: int) -> int:
    """Changes with every new picture; 0 = the account has none."""
    try:
        return path_for(user_id).stat().st_mtime_ns // 1_000_000
    except OSError:
        return 0


def _encode(data: bytes) -> bytes:
    from PIL import Image, ImageOps
    try:
        img = Image.open(io.BytesIO(data))
        if img.width * img.height > MAX_PIXELS:
            raise BadImage("Image is too large")
        img = ImageOps.exif_transpose(img)
        img = img.convert("RGBA" if "A" in img.getbands() or "transparency" in img.info else "RGB")
        img = ImageOps.fit(img, (SIZE, SIZE), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        img.save(buf, format="WEBP", quality=86)
        return buf.getvalue()
    except BadImage:
        raise
    except Exception as e:
        raise BadImage("Not an image") from e


def _store(user_id: int, data: bytes) -> None:
    out = _encode(data)
    dst = path_for(user_id)
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(".tmp")
    tmp.write_bytes(out)
    os.replace(tmp, dst)


async def save(user_id: int, data: bytes) -> int:
    async with _write_lock:
        await asyncio.to_thread(_store, user_id, data)
    return version(user_id)


def remove(user_id: int) -> bool:
    try:
        path_for(user_id).unlink(missing_ok=True)
        return True
    except OSError as e:
        log.warning("avatar of user %s was not removed: %s", user_id, e)
        return False


async def lookup(email: str) -> bytes | None:
    """The picture registered for this address, or None. Only its hash leaves the server."""
    digest = hashlib.sha256(email.strip().lower().encode("utf-8")).hexdigest()
    failed: Exception | None = None
    async with httpx.AsyncClient(follow_redirects=True, timeout=10.0) as client:
        for template in _SERVICES:
            try:
                res = await client.get(template.format(h=digest, s=SIZE))
            except httpx.HTTPError as e:
                log.warning("avatar service unreachable: %s", type(e).__name__)
                failed = e
                continue
            if res.status_code == 200 and len(res.content) <= MAX_BYTES:
                return res.content
            if res.status_code != 404:
                log.warning("avatar service answered %s", res.status_code)
                failed = httpx.HTTPError(f"status {res.status_code}")
    if failed:
        raise failed
    return None
