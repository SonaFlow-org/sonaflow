from __future__ import annotations

import asyncio
import hashlib
import logging
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Awaitable, Callable, Optional
from urllib.parse import parse_qs, urlparse

import aiosqlite
import httpx

from config import settings

log = logging.getLogger(__name__)

NEGATIVE_TTL_SECONDS = 15 * 60
TRANSIENT_NEGATIVE_TTL_SECONDS = 60
# Per-CDN-host parallelism cap: a burst of cover fetches from one IP trips
# rate limits (429), which then poisoned the negative cache
_EXTERNAL_PER_HOST_LIMIT = 4
_host_sems: dict[str, asyncio.Semaphore] = {}


class _TransientFetchError(Exception):
    pass


def _host_sem(host: str) -> asyncio.Semaphore:
    sem = _host_sems.get(host)
    if sem is None:
        sem = _host_sems[host] = asyncio.Semaphore(_EXTERNAL_PER_HOST_LIMIT)
    return sem
# These sources are mtime-keyed: the cache key already embeds the source file's
# mtime+size (or the raw bytes' content hash), so an entry can never go stale —
# a changed file produces a new key. TTL applies only to URL-keyed sources
# (external/meta) where content behind the same URL may change. Without this
# exemption every local cover got re-extracted and re-encoded
# (Pillow) on first view after image_cache_ttl_days, which looked like the
# whole library converting itself again in real time.
TTL_EXEMPT_SOURCES = {"local", "local_root", "embedded", "generated"}
COVER_VARIANTS = {
    "thumb": {"max_side": 192, "quality": 78},
    "medium": {"max_side": 640, "quality": 82},
    "source": {"max_side": 1200, "quality": 85},
}
_locks: dict[str, list] = {}  # key -> [asyncio.Lock, refcount]
_locks_guard = asyncio.Lock()
_client: httpx.AsyncClient | None = None


async def _get_client() -> httpx.AsyncClient:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(
            follow_redirects=True,
            timeout=15.0,
            limits=httpx.Limits(max_connections=50, max_keepalive_connections=20),
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"}
        )
    return _client


@dataclass
class CachedImage:
    key: str
    path: Path
    mime: str
    size: int
    etag: str
    updated_at: datetime
    expires_at: datetime


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _dt(value: str | None) -> datetime:
    if not value:
        return datetime.fromtimestamp(0, timezone.utc)
    try:
        parsed = datetime.fromisoformat(value.replace(" ", "T").replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed
    except Exception:
        return datetime.fromtimestamp(0, timezone.utc)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).replace(microsecond=0).isoformat()


def _sha(value: str | bytes) -> str:
    if isinstance(value, str):
        value = value.encode("utf-8")
    return hashlib.sha256(value).hexdigest()


# SVG deliberately excluded: it is an active document (can carry <script>) and
# Pillow can't rasterize it anyway. Serving it back would allow XSS in our origin
# via a direct link to /api/images/cover?url=<evil.svg>.
def _ext_for_mime(mime: str) -> str:
    mime = (mime or "").split(";", 1)[0].strip().lower()
    return {
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/png": ".png",
        "image/webp": ".webp",
        "image/gif": ".gif",
        "image/avif": ".avif",
    }.get(mime, ".img")


def _normalize_external_url(url: str) -> str:
    url = (url or "").strip()
    parsed = urlparse(url)
    if parsed.path == "/api/images/cover":
        nested = parse_qs(parsed.query).get("url", [None])[0]
        if nested:
            url = nested
    if url.startswith("//"):
        url = "https:" + url
    return url


def normalize_variant(variant: str | None) -> str:
    variant = (variant or "thumb").strip().lower()
    return variant if variant in COVER_VARIANTS else "thumb"


def _variant_key_part(variant: str | None) -> str:
    return normalize_variant(variant)


def _encode_variant(data: bytes, mime: str, variant: str | None) -> tuple[bytes, str]:
    variant = normalize_variant(variant)
    try:
        import io
        from PIL import Image, ImageOps

        img = Image.open(io.BytesIO(data))
        img = ImageOps.exif_transpose(img)
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGB")
        spec = COVER_VARIANTS[variant]
        max_side = spec["max_side"]
        if max_side and max(img.size) > max_side:
            try:
                resample = Image.Resampling.LANCZOS
            except AttributeError:
                resample = Image.LANCZOS
            img.thumbnail((max_side, max_side), resample)
        buf = io.BytesIO()
        img.save(buf, format="WEBP", quality=spec["quality"])
        return buf.getvalue(), "image/webp"
    except Exception as exc:
        log.warning("WebP encode failed (%s variant): %s", variant, exc)
        return data, (mime or "image/jpeg").split(";", 1)[0].strip().lower()


def external_cover_url(url: Optional[str], variant: str | None = "thumb") -> Optional[str]:
    url = _normalize_external_url(url or "")
    if not url:
        return None
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return url
    from urllib.parse import quote
    return f"/api/images/cover?url={quote(url, safe='')}&size={normalize_variant(variant)}"


def normalize_track_cover(track):
    if getattr(track, "cover_url", None):
        track.cover_url = external_cover_url(track.cover_url)
    return track


def normalize_track_dict(data: dict) -> dict:
    if data.get("cover_url"):
        data["cover_url"] = external_cover_url(data["cover_url"])
    return data


@asynccontextmanager
async def _db():
    # busy_timeout: these ad-hoc connections share the main DB with the app;
    # default timeout 0 turns any concurrent write into an instant SQLITE_BUSY.
    async with aiosqlite.connect(str(settings.database_path)) as db:
        await db.execute("PRAGMA busy_timeout=15000")
        yield db


@asynccontextmanager
async def _locked(key: str):
    """Per-key lock, refcounted so the entry is dropped from `_locks` once no
    one is waiting on it — an unreferenced `_locks[key] = Lock()` cache grows
    forever (one entry per cover ever requested, never freed)."""
    async with _locks_guard:
        entry = _locks.get(key)
        if entry is None:
            entry = [asyncio.Lock(), 0]
            _locks[key] = entry
        entry[1] += 1
    try:
        async with entry[0]:
            yield
    finally:
        async with _locks_guard:
            entry[1] -= 1
            if entry[1] <= 0 and _locks.get(key) is entry:
                del _locks[key]


async def _read_row(key: str) -> Optional[aiosqlite.Row]:
    from db import read_db
    db = await read_db()
    return await (await db.execute("SELECT * FROM image_cache WHERE key=?", (key,))).fetchone()


async def _touch(key: str, updated_at: datetime) -> None:
    # Only touch if it's been more than 1 hour since last access
    # We use updated_at as a proxy for last_accessed if needed, 
    # but the logic in _get_or_create will handle the frequency.
    async with _db() as db:
        await db.execute("UPDATE image_cache SET last_accessed_at=CURRENT_TIMESTAMP WHERE key=?", (key,))
        await db.commit()


def _row_to_image(row: aiosqlite.Row) -> Optional[CachedImage]:
    file_path = row["file_path"]
    if not file_path:
        return None
    path = Path(file_path)
    if not path.is_absolute():
        path = settings.image_cache_dir / file_path
    if not path.is_file():
        return None
    return CachedImage(
        key=row["key"],
        path=path,
        mime=row["mime"] or "image/jpeg",
        size=int(row["size"] or path.stat().st_size),
        etag=row["etag"] or f'"{row["key"]}"',
        updated_at=_dt(row["updated_at"]),
        expires_at=_dt(row["expires_at"]),
    )


async def _write_negative(key: str, source_type: str, source_ref: str, ttl: int = NEGATIVE_TTL_SECONDS) -> None:
    expires = _utcnow() + timedelta(seconds=ttl)
    async with _db() as db:
        await db.execute(
            """
            INSERT INTO image_cache
              (key, source_type, source_ref, file_path, mime, size, expires_at, updated_at, last_accessed_at)
            VALUES (?, ?, ?, NULL, NULL, 0, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET
              source_type=excluded.source_type,
              source_ref=excluded.source_ref,
              file_path=NULL,
              mime=NULL,
              size=0,
              expires_at=excluded.expires_at,
              updated_at=CURRENT_TIMESTAMP,
              last_accessed_at=CURRENT_TIMESTAMP
            """,
            (key, source_type, source_ref, _iso(expires)),
        )
        await db.commit()


async def _defer_stale_retry(key: str) -> None:
    expires = _utcnow() + timedelta(seconds=NEGATIVE_TTL_SECONDS)
    async with _db() as db:
        await db.execute(
            """
            UPDATE image_cache
            SET expires_at=?, last_accessed_at=CURRENT_TIMESTAMP
            WHERE key=? AND file_path IS NOT NULL
            """,
            (_iso(expires), key),
        )
        await db.commit()


async def _write_image(key: str, source_type: str, source_ref: str, data: bytes, mime: str) -> CachedImage:
    settings.image_cache_dir.mkdir(parents=True, exist_ok=True)
    etag = f'"{_sha(data)}"'
    now = _utcnow()
    expires = now + timedelta(days=settings.image_cache_ttl_days)

    async with _locked(f"__etag__{etag}"):
        shared_path: str | None = None
        async with _db() as db:
            db.row_factory = aiosqlite.Row
            dup = await (await db.execute(
                "SELECT file_path, mime FROM image_cache WHERE etag=? AND file_path IS NOT NULL LIMIT 1",
                (etag,),
            )).fetchone()
        if dup:
            candidate = Path(dup["file_path"])
            if not candidate.is_absolute():
                candidate = settings.image_cache_dir / candidate
            if candidate.is_file():
                shared_path = dup["file_path"]
                mime = dup["mime"] or mime

        if shared_path is None:
            rel_name = f"{key}{_ext_for_mime(mime)}"
            final = settings.image_cache_dir / rel_name
            tmp = settings.image_cache_dir / f".{key}.{uuid.uuid4().hex}.tmp"
            tmp.write_bytes(data)
            tmp.replace(final)
            shared_path = rel_name

        async with _db() as db:
            await db.execute(
                """
                INSERT INTO image_cache
                  (key, source_type, source_ref, file_path, mime, size, width, height,
                   expires_at, etag, updated_at, last_accessed_at)
                VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                ON CONFLICT(key) DO UPDATE SET
                  source_type=excluded.source_type,
                  source_ref=excluded.source_ref,
                  file_path=excluded.file_path,
                  mime=excluded.mime,
                  size=excluded.size,
                  width=excluded.width,
                  height=excluded.height,
                  expires_at=excluded.expires_at,
                  etag=excluded.etag,
                  updated_at=CURRENT_TIMESTAMP,
                  last_accessed_at=CURRENT_TIMESTAMP
                """,
                (key, source_type, source_ref, shared_path, mime, len(data), _iso(expires), etag),
            )
            await db.commit()

    path = Path(shared_path)
    if not path.is_absolute():
        path = settings.image_cache_dir / path
    await clean_lru()
    return CachedImage(key=key, path=path, mime=mime, size=len(data), etag=etag, updated_at=now, expires_at=expires)


_WARM_LIMIT = asyncio.Semaphore(2)
# Metadata covers get their own lane: one chart opens ~100 of them, and sharing
# the local-artwork lane would stall library thumbnails behind network lookups.
_META_WARM_LIMIT = asyncio.Semaphore(4)
_warm_pending: set[str] = set()


def schedule_warm(tag: str, factory: Callable[[], Awaitable[object]],
                  limit: Optional[asyncio.Semaphore] = None) -> None:
    """Build a missing variant off the request path, a couple at a time."""
    if tag in _warm_pending:
        return
    _warm_pending.add(tag)

    async def _run() -> None:
        try:
            async with (limit or _WARM_LIMIT):
                await factory()
        except Exception as exc:
            log.debug("cover warm failed for %s: %s", tag, exc)
        finally:
            _warm_pending.discard(tag)

    try:
        asyncio.get_running_loop().create_task(_run())
    except RuntimeError:
        _warm_pending.discard(tag)


def warm_local_root_cover(root_id: int, rel_path: str, variant: str | None = "thumb") -> None:
    v = normalize_variant(variant)
    schedule_warm(f"lr:{v}:{root_id}:{rel_path}",
                  lambda: get_local_root_cover(root_id, rel_path, v))


def warm_local_cover(rel_path: str, variant: str | None = "thumb") -> None:
    v = normalize_variant(variant)
    schedule_warm(f"lc:{v}:{rel_path}", lambda: get_local_cover(rel_path, v))


def warm_generated_cover(file_rel: str, variant: str | None = "thumb") -> None:
    v = normalize_variant(variant)
    schedule_warm(f"gen:{v}:{file_rel}", lambda: get_generated_cover(file_rel, v))


def warm_meta_cover(artist: str, title: str, variant: str | None = "thumb") -> None:
    v = normalize_variant(variant)
    artist = (artist or "").strip()
    title = (title or "").strip()
    if not artist and not title:
        return
    schedule_warm(f"meta:{v}:{artist} - {title}",
                  lambda: get_meta_cover(artist, title, v),
                  limit=_META_WARM_LIMIT)


async def _get_or_create(
    key: str,
    source_type: str,
    source_ref: str,
    producer: Callable[[], Awaitable[Optional[tuple[bytes, str]]]],
    build: bool = True,
) -> Optional[CachedImage]:
    now = _utcnow()
    ttl_exempt = source_type in TTL_EXEMPT_SOURCES
    row = await _read_row(key)
    existing = _row_to_image(row) if row else None
    if existing and (ttl_exempt or existing.expires_at > now):
        # Throttled touch: only update DB if last_accessed (we use updated_at here or check row)
        # But for simplicity and safety, let's check the row's last_accessed_at
        last_acc = _dt(row["last_accessed_at"]) if row else datetime.fromtimestamp(0, timezone.utc)
        if (now - last_acc).total_seconds() > 3600:
            await _touch(key, now)
        return existing
    if row and not row["file_path"] and _dt(row["expires_at"]) > now:
        return None
    # Read-only callers (request handlers) take the miss instead of paying for a
    # Pillow decode/resize while the same CPU is feeding the audio stream.
    if not build:
        return None

    async with _locked(key):
        row = await _read_row(key)
        existing = _row_to_image(row) if row else existing
        if existing and (ttl_exempt or existing.expires_at > _utcnow()):
            last_acc = _dt(row["last_accessed_at"]) if row else datetime.fromtimestamp(0, timezone.utc)
            if (_utcnow() - last_acc).total_seconds() > 3600:
                await _touch(key, _utcnow())
            return existing
        if row and not row["file_path"] and _dt(row["expires_at"]) > _utcnow():
            return None

        try:
            produced = await producer()
            if not produced:
                if existing:
                    await _defer_stale_retry(key)
                    return existing
                await _write_negative(key, source_type, source_ref)
                return existing
            data, mime = produced
            if not data or len(data) > settings.image_cache_max_file_mb * 1024 * 1024:
                if existing:
                    await _defer_stale_retry(key)
                    return existing
                await _write_negative(key, source_type, source_ref)
                return existing
            mime = (mime or "image/jpeg").split(";", 1)[0].strip().lower()
            if not mime.startswith("image/") or mime == "image/svg+xml":
                if existing:
                    await _defer_stale_retry(key)
                    return existing
                await _write_negative(key, source_type, source_ref)
                return existing
            return await _write_image(key, source_type, source_ref, data, mime)
        except _TransientFetchError as exc:
            # Rate limit / upstream hiccup: retry soon, never poison for 15 min
            log.debug("transient image fetch failure for %s: %s", source_ref, exc)
            if existing:
                await _defer_stale_retry(key)
                return existing
            await _write_negative(key, source_type, source_ref, ttl=TRANSIENT_NEGATIVE_TTL_SECONDS)
            return None
        except Exception as exc:
            log.warning("image cache fill failed for %s: %s", source_ref, exc)
            if existing:
                await _defer_stale_retry(key)
                return existing
            await _write_negative(key, source_type, source_ref)
            return None


async def _encoded_from_raw(data: bytes, mime: str, variant: str) -> Optional[tuple[bytes, str]]:
    # Encode once per unique source image: tracks of an album usually embed
    # byte-identical art, so concurrent per-track requests coalesce on a
    # content-hash key instead of each running Pillow decode/resize/encode.
    content_key = f"embc_{variant}_" + _sha(data)
    img = await _get_or_create(
        content_key,
        "embedded",
        content_key,
        lambda: asyncio.to_thread(_encode_variant, data, mime, variant),
    )
    if not img:
        return None
    try:
        encoded = await asyncio.to_thread(img.path.read_bytes)
    except OSError:
        return await asyncio.to_thread(_encode_variant, data, mime, variant)
    return encoded, img.mime


async def get_generated_cover(file_rel: str, variant: str | None = "thumb",
                              build: bool = True) -> Optional[CachedImage]:
    """Serve a variant of a procedurally generated master.

    The master is a 1024px webp we drew ourselves and never changes for a given
    seed, so the cache key needs no mtime — a redrawn cover lands on a new file
    name and therefore a new key.
    """
    variant = normalize_variant(variant)
    import covers_store
    key = f"generated_{variant}_" + _sha(f"gen-v1:{variant}:{file_rel}")
    target = covers_store.absolute(file_rel)
    if not target.is_file():
        # Master lost (unmounted volume, redeploy): the variants encoded from it
        # are still real art, so serve those instead of answering "no cover".
        row = await _read_row(key)
        return _row_to_image(row) if row else None

    async def producer() -> Optional[tuple[bytes, str]]:
        data = await asyncio.to_thread(target.read_bytes)
        return await _encoded_from_raw(data, "image/webp", variant)

    return await _get_or_create(key, "generated", file_rel, producer, build=build)


async def get_adhoc_generated_cover(meta_key: str, variant: str | None,
                                    producer_master) -> Optional[CachedImage]:
    """Variant of a deterministic ad-hoc render (no covers_store row backs it).

    Keyed by the album identity: the picture is a pure function of the seed, so
    an evicted entry simply re-renders to the same bytes.
    """
    variant = normalize_variant(variant)
    key = f"genq_{variant}_" + _sha(f"genq-v1:{variant}:{meta_key}")

    async def producer() -> Optional[tuple[bytes, str]]:
        data = await producer_master()
        if not data:
            return None
        return await _encoded_from_raw(data, "image/webp", variant)

    return await _get_or_create(key, "generated", meta_key, producer)


async def get_local_cover(rel_path: str, variant: str | None = "thumb",
                          build: bool = True) -> Optional[CachedImage]:
    variant = normalize_variant(variant)
    base = settings.downloads_dir.resolve()
    target = (base / rel_path).resolve()
    try:
        target.relative_to(base)
    except ValueError:
        return None
    if not target.is_file():
        return None
    stat = target.stat()
    key = f"local_{variant}_" + _sha(f"realcover-v3:{variant}:{rel_path}:{stat.st_mtime_ns}:{stat.st_size}")

    async def producer() -> Optional[tuple[bytes, str]]:
        import library
        result = await library.extract_cover(rel_path)
        if not result:
            return None
        data, mime = result
        return await _encoded_from_raw(data, mime, variant)

    return await _get_or_create(key, "local", rel_path, producer, build=build)


def _local_root_cover_key(variant: str, root_id: int, rel_path: str, target: Path, stat) -> str:
    return f"local_root_{variant}_" + _sha(
        f"realcover-v4:{variant}:{root_id}:{rel_path}:{target}:{stat.st_mtime_ns}:{stat.st_size}"
    )


async def get_local_root_cover(root_id: int, rel_path: str, variant: str | None = "thumb",
                               build: bool = True) -> Optional[CachedImage]:
    variant = normalize_variant(variant)
    import local_library
    target = await local_library.resolve_cover_source(root_id, rel_path)
    if not target or not target.is_file():
        return None
    key = _local_root_cover_key(variant, root_id, rel_path, target, target.stat())

    async def producer() -> Optional[tuple[bytes, str]]:
        result = await local_library.extract_cover(root_id, rel_path)
        if not result:
            return None
        data, mime = result
        return await _encoded_from_raw(data, mime, variant)

    return await _get_or_create(key, "local_root", f"{root_id}:{rel_path}", producer, build=build)


async def warm_local_root_cover_variants(root_id: int, rel_path: str,
                                         variants: tuple[str, ...] = ("thumb", "medium")) -> None:
    """Every served variant of one track's artwork, extracting the source once:
    per-variant calls would run the extractor process per variant."""
    import local_library
    target = await local_library.resolve_cover_source(root_id, rel_path)
    if not target or not target.is_file():
        return
    stat = target.stat()
    raw: dict = {}

    async def _source() -> Optional[tuple[bytes, str]]:
        if "v" not in raw:
            raw["v"] = await local_library.extract_cover(root_id, rel_path)
        return raw["v"]

    for variant in variants:
        variant = normalize_variant(variant)

        async def producer(variant: str = variant) -> Optional[tuple[bytes, str]]:
            result = await _source()
            if not result:
                return None
            data, mime = result
            return await _encoded_from_raw(data, mime, variant)

        key = _local_root_cover_key(variant, root_id, rel_path, target, stat)
        await _get_or_create(key, "local_root", f"{root_id}:{rel_path}", producer)


async def get_external_cover(url: str, variant: str | None = "thumb") -> Optional[CachedImage]:
    variant = normalize_variant(variant)
    url = _normalize_external_url(url)
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return None
    key = f"external_{variant}_" + _sha(f"{variant}:{url}")

    async def producer() -> Optional[tuple[bytes, str]]:
        max_bytes = settings.image_cache_max_file_mb * 1024 * 1024
        client = await _get_client()
        try:
            async with _host_sem(parsed.hostname or ""):
                async with client.stream("GET", url, headers={"Accept": "image/*"}) as resp:
                    if resp.status_code == 429 or resp.status_code >= 500:
                        raise _TransientFetchError(f"HTTP {resp.status_code}")
                    if resp.status_code >= 400:
                        return None
                    mime = resp.headers.get("content-type", "").split(";", 1)[0].strip().lower()
                    if not mime.startswith("image/"):
                        return None
                    total = 0
                    chunks: list[bytes] = []
                    async for chunk in resp.aiter_bytes():
                        total += len(chunk)
                        if total > max_bytes:
                            return None
                        chunks.append(chunk)
                    return await asyncio.to_thread(_encode_variant, b"".join(chunks), mime, variant)
        except _TransientFetchError:
            raise
        except Exception as e:
            # Network errors are transient too — a 15-min negative would stick
            raise _TransientFetchError(str(e))

    return await _get_or_create(key, "external", url, producer)


_stream_inflight: dict[str, asyncio.Future] = {}


async def _finish_stream_cache(key: str, source_ref: str, data: bytes, mime: str, variant: str, fut: asyncio.Future) -> None:
    try:
        encoded, enc_mime = await asyncio.to_thread(_encode_variant, data, mime, variant)
        img = await _write_image(key, "external", source_ref, encoded, enc_mime)
        if not fut.done():
            fut.set_result(img)
    except Exception as exc:
        log.warning("background cover encode failed for %s: %s", source_ref, exc)
        if not fut.done():
            fut.set_result(None)
        await _write_negative(key, "external", source_ref)
    finally:
        _stream_inflight.pop(key, None)


async def get_external_cover_stream(url: str, variant: str | None = "thumb"):
    """Cache-hit path returns the cached webp instantly; a cache miss streams
    the origin bytes straight through to the client (no waiting on a full
    fetch + Pillow encode before the response starts) while filling the webp
    cache in the background for the next request. Concurrent requests for the
    same still-filling key join that background fill instead of each hitting
    the origin separately.

    Returns (kind, payload, mime):
      ("cached", CachedImage, None)   - serve payload.path as before
      ("stream", AsyncIterator, mime) - proxy payload straight to the client
      ("negative", None, None)        - 404
    """
    variant = normalize_variant(variant)
    url = _normalize_external_url(url)
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return "negative", None, None

    key = f"external_{variant}_" + _sha(f"{variant}:{url}")
    now = _utcnow()
    row = await _read_row(key)
    existing = _row_to_image(row) if row else None
    if existing and existing.expires_at > now:
        last_acc = _dt(row["last_accessed_at"]) if row else datetime.fromtimestamp(0, timezone.utc)
        if (now - last_acc).total_seconds() > 3600:
            await _touch(key, now)
        return "cached", existing, None
    if row and not row["file_path"] and _dt(row["expires_at"]) > now:
        return "negative", None, None

    fut = _stream_inflight.get(key)
    if fut is not None:
        img = await fut
        return ("cached", img, None) if img else ("negative", None, None)

    fut = asyncio.get_event_loop().create_future()
    _stream_inflight[key] = fut
    client = await _get_client()
    try:
        req = client.build_request("GET", url, headers={"Accept": "image/*"})
        resp = await client.send(req, stream=True)
    except Exception as exc:
        log.debug("External stream open failed: %s", exc)
        _stream_inflight.pop(key, None)
        fut.set_result(None)
        await _write_negative(key, "external", url)
        return "negative", None, None

    mime = resp.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if resp.status_code >= 400 or not mime.startswith("image/") or mime == "image/svg+xml":
        await resp.aclose()
        _stream_inflight.pop(key, None)
        fut.set_result(None)
        await _write_negative(key, "external", url)
        return "negative", None, None

    max_bytes = settings.image_cache_max_file_mb * 1024 * 1024

    async def _gen():
        chunks: list[bytes] = []
        total = 0
        overflowed = False
        try:
            async for chunk in resp.aiter_bytes():
                total += len(chunk)
                if total > max_bytes:
                    overflowed = True
                    break
                chunks.append(chunk)
                yield chunk
        finally:
            await resp.aclose()
            if overflowed or not chunks:
                _stream_inflight.pop(key, None)
                if not fut.done():
                    fut.set_result(None)
            else:
                asyncio.create_task(_finish_stream_cache(key, url, b"".join(chunks), mime, variant, fut))

    return "stream", _gen(), mime


def _meta_key(artist: str, title: str, variant: str) -> str:
    return f"meta_{variant}_" + _sha(f"{variant}:{artist}\n{title}".lower())


async def meta_cover_missing(artist: str, title: str, variant: str | None = "thumb") -> bool:
    """The lookup ran lately and found no artwork."""
    row = await _read_row(_meta_key((artist or "").strip(), (title or "").strip(), normalize_variant(variant)))
    return bool(row and not row["file_path"] and _dt(row["expires_at"]) > _utcnow())


async def get_meta_cover(artist: str, title: str, variant: str | None = "thumb",
                         build: bool = True) -> Optional[CachedImage]:
    # Resolve a cover by artist/title via metadata sources, then fetch + encode. Cached like external covers.
    variant = normalize_variant(variant)
    artist = (artist or "").strip()
    title = (title or "").strip()
    if not artist and not title:
        return None
    key = _meta_key(artist, title, variant)

    async def producer() -> Optional[tuple[bytes, str]]:
        from providers import registry
        cover_url: Optional[str] = None
        # A provider that answers through a meta_* module names it, so the
        # lookup below doesn't ask the same upstream a second time.
        asked: set[str] = set()
        for p in registry.get_all_raw():
            fn = getattr(p, "find_cover_by_metadata", None)
            if not fn:
                continue
            try:
                cover_url = await fn(artist, title)
            except Exception:
                cover_url = None
            mod = getattr(p, "meta_module", None)
            if mod:
                asked.add(mod)
            if cover_url:
                break
        if not cover_url:
            try:
                from providers import metadata_lookup
                meta = await metadata_lookup(artist, title, skip=asked)
                if meta and meta.get("cover_url"):
                    cover_url = meta["cover_url"]
            except Exception:
                pass
        if not cover_url:
            return None
        max_bytes = settings.image_cache_max_file_mb * 1024 * 1024
        client = await _get_client()
        try:
            async with client.stream("GET", _normalize_external_url(cover_url), headers={"Accept": "image/*"}) as resp:
                if resp.status_code == 429 or resp.status_code >= 500:
                    raise _TransientFetchError(f"HTTP {resp.status_code}")
                if resp.status_code >= 400:
                    return None
                mime = resp.headers.get("content-type", "").split(";", 1)[0].strip().lower()
                if not mime.startswith("image/"):
                    return None
                total = 0
                chunks: list[bytes] = []
                async for chunk in resp.aiter_bytes():
                    total += len(chunk)
                    if total > max_bytes:
                        return None
                    chunks.append(chunk)
                return await asyncio.to_thread(_encode_variant, b"".join(chunks), mime, variant)
        except _TransientFetchError:
            raise
        except Exception as e:
            log.debug("Meta cover fetch failed: %s", e)
            return None

    return await _get_or_create(key, "meta", f"{artist} - {title}", producer, build=build)


async def fetch_bytes(url: Optional[str]) -> Optional[bytes]:
    if not url:
        return None
    url = _normalize_external_url(url)
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return None
    import io
    from PIL import Image
    client = await _get_client()
    try:
        max_bytes = settings.image_cache_max_file_mb * 1024 * 1024
        async with client.stream("GET", url, headers={"Accept": "image/*"}) as resp:
            if resp.status_code >= 400:
                return None
            mime = resp.headers.get("content-type", "").split(";", 1)[0].strip().lower()
            if not mime.startswith("image/"):
                return None
            total = 0
            chunks: list[bytes] = []
            async for chunk in resp.aiter_bytes():
                total += len(chunk)
                if total > max_bytes:
                    return None
                chunks.append(chunk)
        data = b"".join(chunks)
    except Exception as e:
        log.debug("fetch_bytes failed: %s", e)
        return None
    buf = io.BytesIO()
    Image.open(io.BytesIO(data)).convert("RGB").save(buf, format="JPEG", quality=88, optimize=True)
    return buf.getvalue()


_lru_last_run = 0.0
_LRU_MIN_INTERVAL = 300.0


async def clean_lru(force: bool = False) -> int:
    # Full-table scan; on the write path run it at most once per interval —
    # the periodic cleanup loop in main.py calls it with force=True.
    global _lru_last_run
    now_mono = time.monotonic()
    if not force and now_mono - _lru_last_run < _LRU_MIN_INTERVAL:
        return 0
    _lru_last_run = now_mono
    try:
        import cache as settings_cache
        max_gb_raw = await settings_cache.get_setting("image_cache_max_gb", str(settings.image_cache_max_gb))
        max_gb = float(max_gb_raw or settings.image_cache_max_gb)
    except Exception:
        max_gb = settings.image_cache_max_gb
    max_bytes = int(max_gb * 1024 * 1024 * 1024)
    if max_bytes <= 0:
        return 0
    async with _db() as db:
        db.row_factory = aiosqlite.Row
        rows = await (await db.execute(
            "SELECT key, file_path, size FROM image_cache WHERE file_path IS NOT NULL ORDER BY last_accessed_at ASC"
        )).fetchall()
        total = sum(int(r["size"] or 0) for r in rows)
        removed = 0
        for row in rows:
            if total <= max_bytes:
                break
            file_path = row["file_path"]
            path = Path(file_path)
            if not path.is_absolute():
                path = settings.image_cache_dir / file_path
            try:
                ref_count = await (await db.execute(
                    "SELECT COUNT(*) FROM image_cache WHERE file_path=? AND key!=?",
                    (file_path, row["key"]),
                )).fetchone()
                if not ref_count or ref_count[0] == 0:
                    path.unlink(missing_ok=True)
            except Exception:
                pass
            await db.execute("DELETE FROM image_cache WHERE key=?", (row["key"],))
            total -= int(row["size"] or 0)
            removed += 1
        if removed:
            await db.commit()
        return removed


async def clean_expired_negative() -> int:
    async with _db() as db:
        cur = await db.execute(
            "DELETE FROM image_cache WHERE file_path IS NULL AND expires_at < CURRENT_TIMESTAMP"
        )
        await db.commit()
        return cur.rowcount or 0
