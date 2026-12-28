from pathlib import Path
import asyncio
import hashlib
import json
import logging
import time
import uuid
from typing import AsyncIterator
from urllib.parse import quote, urlencode, unquote
import aiosqlite
from fastapi import APIRouter, Depends, HTTPException, Request, BackgroundTasks, Response
from fastapi.responses import RedirectResponse, StreamingResponse, FileResponse
from ingest.streamer import ffmpeg_proxy_stream
from auth import get_request_user
from config import settings
import cache
import file_access
import tag_skip
import remote_media
import stream_trace as trace
import storage
from db import get_db
from models import Track
log = logging.getLogger(__name__)

router = APIRouter(prefix="", tags=["stream"])

_AUDIO_MIMES = {
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".webm": "audio/webm",
}

_STREAM_CACHE_DEFAULT_MAX_GB = 2.0
_STREAM_CACHE_TMP_TTL_SECONDS = 60 * 60

def _needs_cors_proxy(url: str) -> bool:
    from providers import registry
    low = url.lower()
    return any(d in low for p in registry.get_all_raw() for d in getattr(p, "cors_proxy_domains", []))


def _provider_always_proxies(name: str) -> bool:
    from providers import registry
    p = registry.get(name)
    return bool(p and getattr(p, "always_proxy_stream", False))

def _get_stream_cache_path(provider: str, source_id: str) -> Path:
    """Generates cache file path for a track."""
    key = f"{provider}_{source_id}".encode("utf-8")
    h = hashlib.md5(key).hexdigest()
    return settings.stream_cache_dir / f"{h}.mp3"


def _source_id_variants(source_id: str) -> list[str]:
    variants: list[str] = []
    for value in (source_id, unquote(source_id), quote(source_id, safe="/"), quote(unquote(source_id), safe="/")):
        if value not in variants:
            variants.append(value)
    return variants


def _stream_url(provider: str, source_id: str, playback_source: str | None = None) -> str:
    url = f"/api/stream/{quote(provider, safe='')}/{quote(source_id, safe='/')}"
    if playback_source in storage.playback_keys():
        url += f"?{urlencode({'playback_source': playback_source})}"
    return url


def _cleanup_stream_cache_sync(max_bytes: int) -> int:
    """Remove abandoned temp files and trim oldest published stream cache files."""
    root = settings.stream_cache_dir
    root.mkdir(parents=True, exist_ok=True)
    now = time.time()
    removed = 0

    for tmp in root.glob("*.tmp"):
        try:
            if now - tmp.stat().st_mtime >= _STREAM_CACHE_TMP_TTL_SECONDS:
                tmp.unlink(missing_ok=True)
                removed += 1
        except OSError:
            continue

    files: list[tuple[float, Path, int]] = []
    total = 0
    for path in root.glob("*.mp3"):
        try:
            st = path.stat()
        except OSError:
            continue
        files.append((st.st_mtime, path, st.st_size))
        total += st.st_size

    if total <= max_bytes:
        return removed

    for _, path, size in sorted(files, key=lambda item: item[0]):
        try:
            path.unlink(missing_ok=True)
            total -= size
            removed += 1
        except OSError:
            continue
        if total <= max_bytes:
            break

    return removed


_STREAM_CACHE_SWEEP_MIN_INTERVAL = 60.0
_last_stream_cache_sweep = 0.0


async def _cleanup_stream_cache() -> None:
    # Two full globs with a stat() per file, plus a settings read. Cheap on an
    # empty directory and O(files) on a full one, so it runs on a timer rather
    # than on every publish.
    global _last_stream_cache_sweep
    now = time.monotonic()
    if now - _last_stream_cache_sweep < _STREAM_CACHE_SWEEP_MIN_INTERVAL:
        return
    _last_stream_cache_sweep = now
    try:
        max_gb_raw = await cache.get_setting("stream_cache_max_gb", str(_STREAM_CACHE_DEFAULT_MAX_GB))
        max_gb = float(max_gb_raw or _STREAM_CACHE_DEFAULT_MAX_GB)
        max_bytes = int(max_gb * 1024 * 1024 * 1024)
        if max_bytes <= 0:
            return
        removed = await asyncio.to_thread(_cleanup_stream_cache_sync, max_bytes)
        if removed:
            log.info("stream cache cleanup removed %d files", removed)
    except (ValueError, TypeError) as exc:
        log.warning("invalid stream cache limit: %s", exc)
    except Exception as exc:
        log.warning("stream cache cleanup failed: %s", exc)


async def _find_local_playback(track: Track, request: Request):
    """The library copy of a provider track, if this listener may open it."""
    import library as _lib

    local = await _lib.find_by_source(track.provider, track.source_id)
    if not local and track.provider == "top_charts":
        local = await _lib.find_by_metadata(track.artist, track.title)
    if local and not await file_access.may_open(
        file_access.subject(request), local.library_root_id, local.library_rel_path or local.rel_path,
    ):
        return None
    if local and not local.storage_refs:
        try:
            async with aiosqlite.connect(str(settings.database_path)) as db:
                local.storage_refs = await storage.refs_for_file_path(db, local.rel_path)
        except Exception as exc:
            log.debug("stream: storage refs lookup failed for %s: %s", local.rel_path, exc)
    return local


def _local_playback_url(local, *, transcode: bool = False) -> str:
    rel_path = getattr(local, "library_rel_path", None) or getattr(local, "rel_path", "")
    if getattr(local, "library_root_id", None):
        url = f"/api/library/roots/{local.library_root_id}/file?path={quote(rel_path)}"
    else:
        url = f"/files?path={quote(rel_path)}"
    if transcode:
        url += "&transcode=1"
    return url


async def _get_user_playback_source(db: aiosqlite.Connection, request: Request) -> str | None:
    user = get_request_user(request)
    if not user:
        return None
    try:
        row = await (await db.execute(
            "SELECT data FROM user_storage WHERE user_id = ?",
            (user.id,),
        )).fetchone()
        if not row or not row["data"]:
            return None
        data = json.loads(row["data"])
        value = data.get("preferences", {}).get("sf_playback_source")
        return value if value in storage.playback_keys() else None
    except Exception as exc:
        log.debug("stream: user playback source lookup failed: %s", exc)
        return None


async def _resolve_playback_source(
    db: aiosqlite.Connection,
    request: Request,
    playback_source: str | None = None,
) -> str:
    if playback_source in storage.playback_keys():
        return playback_source
    user_value = await _get_user_playback_source(db, request)
    if user_value:
        return user_value
    return await cache.get_setting("playback_source", "local")


async def _prefer_storage_playback(
    local,
    db: aiosqlite.Connection,
    request: Request,
    playback_source: str | None = None,
) -> tuple[str, str] | None:
    """(url, storage) when the user plays from a storage holding this file."""
    if not local or not local.storage_refs:
        return None
    prov = storage.for_playback(await _resolve_playback_source(db, request, playback_source))
    ref = local.storage_refs.get(prov.name) if prov else None
    if not ref:
        return None
    url = await prov.stream_url(ref)
    return (url, prov.name) if url else None


async def _get_track(provider: str, source_id: str) -> Track | None:
    """Return a track from cache or registry, or rehydrate chart tracks after a reload."""
    from track_cache import track_cache

    source_ids = _source_id_variants(source_id)
    # RAM cache, then the durable registry: the browser's queue outlives the
    # process, so a restart must not make a restored track unplayable.
    track = await track_cache.resolve(provider, source_ids)
    if track:
        return track

    from providers import registry
    prov = registry.get(provider)
    if prov and getattr(prov, "rehydrate_track", None):
        rehydrated = prov.rehydrate_track(source_id)
        if rehydrated:
            return rehydrated

    if provider != "top_charts":
        return None

    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT value FROM kv_cache WHERE key LIKE 'charts:%' AND expires_at > datetime('now')"
            ) as cursor:
                rows = await cursor.fetchall()

        for row in rows:
            try:
                items = json.loads(row["value"])
            except Exception:
                continue
            if not isinstance(items, list):
                continue

            for item in items:
                try:
                    candidate = Track.model_validate(item)
                except Exception:
                    continue
                if candidate.provider == provider and candidate.source_id in source_ids:
                    track_cache.put(candidate)
                    return candidate
    except Exception as exc:
        log.warning("stream: failed to rehydrate %s/%s from cache: %s", provider, source_id, exc)

    return None

async def _cached_streaming_generator(source_url: str, cache_path: Path) -> AsyncIterator[bytes]:
    """Streams from FFmpeg while writing to cache asynchronously.

    Some CDNs intermittently refuse ffmpeg's first TCP connect (error -138); a
    fresh attempt usually clears it, so retry while no audio has been produced.
    Once bytes are flowing the response can't restart, so stop retrying then.
    """
    tmp_path = cache_path.with_name(f"{cache_path.name}.{uuid.uuid4().hex}.tmp")
    attempts = 3
    try:
        for attempt in range(attempts):
            produced = False
            try:
                cache_path.parent.mkdir(parents=True, exist_ok=True)
                with open(tmp_path, "wb") as f:
                    async for chunk in ffmpeg_proxy_stream(source_url):
                        produced = True
                        await asyncio.to_thread(f.write, chunk)
                        yield chunk
                # Finished without error — publish the cache file
                if tmp_path.exists() and not cache_path.exists():
                    try:
                        tmp_path.replace(cache_path)
                        await _cleanup_stream_cache()
                    except OSError as e:
                        log.debug("streaming cache publish skipped for %s: %s", cache_path, e)
                return
            except Exception as e:
                if produced or attempt == attempts - 1:
                    log.warning("streaming cache failed for %s: %s", source_url, e)
                    return
                log.warning("stream attempt %d/%d failed before output for %s (%s), retrying",
                            attempt + 1, attempts, source_url[:80], e)
                try:
                    if tmp_path.exists():
                        tmp_path.unlink()
                except OSError:
                    pass
                await asyncio.sleep(0.5)
    finally:
        # On error, don't persist a partial cache file
        if tmp_path.exists():
            try: tmp_path.unlink()
            except: pass

async def _background_cache_track(provider: str, source_id: str, direct: str):
    """Background task to populate track stream cache."""
    await _cleanup_stream_cache()
    cache_path = _get_stream_cache_path(provider, source_id)
    if cache_path.exists() or direct.startswith("/files/"):
        return
    if ".m3u8" in direct or _provider_always_proxies(provider) or _needs_cors_proxy(direct):
        log.info("Starting background preload for %s/%s", provider, source_id)
        async for _ in _cached_streaming_generator(direct, cache_path):
            pass

# Declared before the GET so it wins the HEAD match: the player asks whether a
# track exists at all before the browser blames the codec, and that question
# must not start a resolve or an ffmpeg process.
@router.head("/api/stream/{provider}/{source_id:path}")
async def stream_exists(provider: str, source_id: str):
    if not await _get_track(provider, source_id):
        raise HTTPException(404, "Track not found in cache")
    return Response(status_code=204)


@router.get("/api/stream/{provider}/{source_id:path}")
async def stream(
    provider: str,
    source_id: str,
    request: Request,
    playback_source: str | None = None,
    db: aiosqlite.Connection = Depends(get_db),
):
    t0 = time.monotonic()
    tkey = f"{provider}/{source_id}"
    dup = trace.begin(tkey)
    trace.dlog("GET %s dup=%d range=%s %s", tkey, dup, request.headers.get("range") or "-", trace.pool_state())
    try:
        return await _stream(provider, source_id, request, playback_source, db, t0, tkey)
    finally:
        trace.end(tkey)


async def _stream(
    provider: str,
    source_id: str,
    request: Request,
    playback_source: str | None,
    db: aiosqlite.Connection,
    t0: float,
    tkey: str,
):
    track = await _get_track(provider, source_id)
    if not track:
        raise HTTPException(404, "Track not found in cache")
    source_id = track.source_id

    # 1. If the user plays from a storage that holds this download, serve it
    # before the server stream cache and /files.
    local = await _find_local_playback(track, request)
    if local:
        hit = await _prefer_storage_playback(local, db, request, playback_source)
        if hit:
            trace.dlog("%s -> %s redirect in %.0fms", tkey, hit[1], trace.ms(t0))
            return RedirectResponse(hit[0], status_code=302)

    # 2. Check local stream cache
    cache_path = _get_stream_cache_path(provider, source_id)
    if cache_path.exists():
        trace.dlog("%s -> stream-cache hit in %.0fms", tkey, trace.ms(t0))
        return FileResponse(
            cache_path, 
            media_type="audio/mpeg", 
            headers={
                "X-Cache-Status": "HIT", 
                "Accept-Ranges": "bytes",
                "Access-Control-Allow-Origin": "*"
            }
        )

    # 3. If track is downloaded but no storage copy is preferred — stream from disk.
    if local:
        trace.dlog("%s -> local redirect in %.0fms", tkey, trace.ms(t0))
        return RedirectResponse(
            _local_playback_url(local, transcode=request.query_params.get("transcode") == "1"),
            status_code=302,
        )

    # 3b. Provider self-contained streaming: a provider that ships its own
    # proxy (e.g. audio that ffmpeg can't reach) returns a Response directly.
    from providers import registry as _reg
    _prov = _reg.get(track.provider)
    if _prov is not None and getattr(_prov, "stream_response", None):
        checker = getattr(_prov, "playback_block", None)
        if checker:
            try:
                block = await checker(track)
            except Exception as e:
                log.debug("playback_block check failed for %s: %s", track.provider, e)
                block = None
            if block:
                raise HTTPException(451, detail={"reason": block})
        t_prov = time.monotonic()
        try:
            resp = await _prov.stream_response(track, request)
            if resp is not None:
                trace.dlog("%s -> provider %s answered in %.0fms status=%s %s",
                           tkey, track.provider, trace.ms(t_prov), getattr(resp, "status_code", "?"), trace.pool_state())
                if trace.enabled() and hasattr(resp, "body_iterator"):
                    resp.body_iterator = trace.traced_body(resp.body_iterator, tkey, "provider body", t0)
                return resp
            trace.dlog("%s provider %s gave nothing in %.0fms, generic resolve", tkey, track.provider, trace.ms(t_prov))
        except Exception as e:
            log.warning("provider stream_response failed for %s: %s", track.provider, e)

    # 4. Resolve direct URL
    t_res = time.monotonic()
    direct, eff_prov = await remote_media.resolve(track, provider, request, db)
    trace.dlog("%s resolved via %s in %.0fms -> %s %s", tkey, eff_prov, trace.ms(t_res),
               "nothing" if not direct else ("local file" if direct.startswith("/files/") else "remote"), trace.pool_state())
    if not direct:
        raise HTTPException(502, "Failed to resolve direct URL")

    # 5. If local file (in library) — RedirectResponse
    if direct.startswith("/files/"):
        transcode_q = "?transcode=1" if request.query_params.get("transcode") == "1" else ""
        return RedirectResponse(f"{direct}{transcode_q}", status_code=302)

    # 6. Stream via FFmpeg while caching for remote resources. Guarantees CORS headers for visualizers.
    body = _cached_streaming_generator(direct, cache_path)
    if trace.enabled():
        body = trace.traced_body(body, tkey, "ffmpeg body", t0)
    return StreamingResponse(
        body,
        media_type="audio/mpeg",
        headers={
            "Cache-Control": "no-cache", 
            "Accept-Ranges": "none",
            "X-Cache-Status": "MISS",
            "Access-Control-Allow-Origin": "*"
        },
    )

@router.get("/api/stream-info/{provider}/{source_id:path}")
async def stream_info(
    provider: str,
    source_id: str,
    background_tasks: BackgroundTasks,
    request: Request,
    preload: bool = False,
    playback_source: str | None = None,
    db: aiosqlite.Connection = Depends(get_db),
):
    t0 = time.monotonic()
    info = await _stream_info(provider, source_id, background_tasks, request, preload, playback_source, db)
    if trace.enabled():
        url = str(info.get("url") or "")
        kind = ("proxy" if "/api/stream/" in url else "storage" if storage.get(info.get("real_provider") or "")
                else "local" if (url.startswith("/files") or "/api/library/roots/" in url) else "direct")
        trace.dlog("INFO %s/%s -> %s via %s cached=%s preload=%s in %.0fms %s", provider, source_id, kind,
                   info.get("real_provider"), info.get("is_cached"), preload, trace.ms(t0), trace.pool_state())
    return info


async def _stream_info(
    provider: str,
    source_id: str,
    background_tasks: BackgroundTasks,
    request: Request,
    preload: bool,
    playback_source: str | None,
    db: aiosqlite.Connection,
):
    track = await _get_track(provider, source_id)
    if not track:
        raise HTTPException(404, "Track not found in cache")
    source_id = track.source_id

    # Fast path 1: a storage copy takes precedence over server cache and /files when it is the chosen source.
    local = await _find_local_playback(track, request)
    if local:
        hit = await _prefer_storage_playback(local, db, request, playback_source)
        if hit:
            return {
                "url": hit[0],
                "is_hls": False,
                "duration": track.duration,
                "is_cached": False,
                "real_provider": hit[1],
            }

    # Fast path 2: Stream already cached — serve proxy URL instantly
    cache_path = _get_stream_cache_path(provider, source_id)
    if cache_path.exists():
        return {
            "url": _stream_url(provider, source_id, playback_source),
            "is_hls": False,
            "duration": track.duration,
            "is_cached": True,
            "real_provider": track.extra.get("real_provider") or track.provider,
        }

    # Fast path 3: Track downloaded to library — serve local file instantly
    if local:
        return {
            "url": _local_playback_url(local, transcode=request.query_params.get("transcode") == "1"),
            "is_hls": False,
            "duration": track.duration,
            "is_cached": False,
            "real_provider": "local",
        }

    log.info(f"[StreamInfo] Request for {provider}:{source_id} (Track: {track.artist} - {track.title})")

    # Provider self-contained streaming: point playback at the proxy endpoint
    # (the provider's stream_response serves it) without resolving here.
    from providers import registry as _reg
    _p = _reg.get(track.provider)
    if _p is not None and getattr(_p, "stream_response", None):
        # A provider that can tell in advance that a track will not play says so
        # here: the media element would only report it as an unsupported source.
        checker = getattr(_p, "playback_block", None)
        if checker:
            try:
                block = await checker(track)
            except Exception as e:
                log.debug("playback_block check failed for %s: %s", track.provider, e)
                block = None
            if block:
                raise HTTPException(451, detail={"reason": block})
        # A delegating provider (e.g. charts) can name the source that actually
        # serves the audio so the UI lights up the real provider, not the shell.
        real = track.provider
        _eff = getattr(_p, "effective_stream_provider", None)
        if _eff:
            try:
                real = _eff(track) or track.provider
            except Exception:
                real = track.provider
        return {
            "url": _stream_url(provider, source_id, playback_source),
            "is_hls": False,
            "duration": track.duration,
            "is_cached": False,
            "real_provider": real,
        }

    # Resolve direct stream link
    direct, eff_prov = await remote_media.resolve(track, provider, request, db)
    if not direct:
        raise HTTPException(502, "Failed to resolve direct URL")

    is_hls = ".m3u8" in direct

    if preload:
        background_tasks.add_task(_background_cache_track, provider, source_id, direct)

    real_prov = eff_prov
    if eff_prov == "top_charts" and track.extra.get("real_provider"):
        real_prov = track.extra["real_provider"]

    if _provider_always_proxies(track.provider) or _needs_cors_proxy(direct):
        return {
            "url": _stream_url(provider, source_id, playback_source),
            "is_hls": False,
            "duration": track.duration,
            "is_cached": False,
            "real_provider": real_prov,
        }

    return {
        "url": direct,
        "is_hls": is_hls,
        "duration": track.duration,
        "is_cached": False,
        "real_provider": real_prov,
    }

@router.get("/files", dependencies=[Depends(file_access.guard())])
@router.get("/files/{rel_path:path}", dependencies=[Depends(file_access.guard())])
async def serve_file(request: Request, rel_path: str = "", path: str | None = None, start: float | None = None):
    import local_library
    base = settings.downloads_dir.resolve()
    actual_path = path if path is not None else rel_path
    target = local_library.robust_resolve(base, actual_path)
    if not target:
        raise HTTPException(404, "File not found")

    mime = _AUDIO_MIMES.get(target.suffix.lower(), "application/octet-stream")
    
    # Strict transcoding rules:
    # 1. Browser formats: mp3, flac, m4a, aac, opus, ogg, wav, webm.
    # 2. Lightweight formats (never compress): mp3, opus, ogg.
    
    supported_by_browser = {".mp3", ".flac", ".m4a", ".aac", ".opus", ".ogg", ".wav", ".webm"}
    lightweight_formats = {".mp3", ".opus", ".ogg"}
    
    ext = target.suffix.lower()
    is_supported = ext in supported_by_browser
    is_lightweight = ext in lightweight_formats
    
    force_transcode = request.query_params.get("transcode") == "1"
    
    # Transcode if: format unsupported by browser OR (transcoder forced AND format is NOT lightweight)
    should_transcode = (not is_supported) or (force_transcode and not is_lightweight)

    if should_transcode:
        target_format = await cache.get_setting("default_download_format", "mp3")
        target_bitrate = "320k" if target_format == "mp3" else "128k"

        from transcoder import transcoder

        media_type = _AUDIO_MIMES.get(f".{target_format}", "audio/mpeg")
        try:
            cached_path = transcoder._get_cache_path(target, target_format, target_bitrate)
        except FileNotFoundError:
            raise HTTPException(404, "Source file disappeared during transcode")

        # Seeking a live transcode: the client cannot jump inside a stream served
        # without ranges, so ffmpeg restarts at the target instead.
        start_seconds = max(0.0, float(start or 0.0))
        if start_seconds > 0:
            return StreamingResponse(
                transcoder.stream_transcoded_from(
                    target, start_seconds, format=target_format, bitrate=target_bitrate
                ),
                media_type=media_type,
                headers={
                    "Accept-Ranges": "none",
                    "Access-Control-Allow-Origin": "*",
                    "Cache-Control": "no-store",
                    "Content-Disposition": f'inline; filename="{quote(target.stem)}.{target_format}"',
                },
            )

        # Warm cache: seekable file with ranges.
        cached_response = await transcoder.file_response(
            cached_path,
            media_type=media_type,
            headers={
                "Accept-Ranges": "bytes",
                "Access-Control-Allow-Origin": "*",
                "Content-Disposition": f'inline; filename="{quote(target.stem)}.{target_format}"',
            },
        )

        if cached_response is not None:
            return cached_response

        # Cold cache: stream from ffmpeg as it encodes instead of blocking until
        # the whole file is done; stream_transcoded warms the disk cache in the
        # background so the next request hits the seekable path above.
        log.info(f"Serving via live transcode stream: {target.name} -> {target_format} ({target_bitrate})")
        return StreamingResponse(
            transcoder.stream_transcoded(target, format=target_format, bitrate=target_bitrate),
            media_type=media_type,
            headers={
                "Accept-Ranges": "none",
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "no-store",
                "Content-Disposition": f'inline; filename="{quote(target.stem)}.{target_format}"',
            },
        )

    if force_transcode and ext == ".mp3":
        from transcoder import transcoder
        try:
            return await transcoder.remux_response(
                target,
                start_seconds=max(0.0, float(start or 0.0)),
                media_type=mime,
                headers={
                    "Accept-Ranges": "bytes",
                    "Access-Control-Allow-Origin": "*"
                }
            )
        except Exception as e:
            log.warning(f"Remux failed, serving original: {target.name}: {e}")

    response = FileResponse(
        target,
        media_type=mime,
        headers={
            "Accept-Ranges": "bytes",
            "Access-Control-Allow-Origin": "*"
        }
    )
    await tag_skip.apply(request, response)
    return response

def _safe_download_name(name: str | None, fallback: str) -> str:
    """Sanitize a client-supplied download filename; fall back to the real name."""
    import re
    if not name:
        return fallback
    n = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "", name).strip()
    n = re.sub(r"\s+", " ", n)
    if len(n) > 180:
        stem, dot, ext = n.rpartition(".")
        keep = 180 - len(ext) - 1
        n = (stem[:keep] + dot + ext) if (dot and keep > 0) else n[:180]
    return n or fallback


@router.get("/files-dl", dependencies=[Depends(file_access.guard())])
@router.get("/files-dl/{rel_path:path}", dependencies=[Depends(file_access.guard())])
async def serve_file_download(rel_path: str = "", path: str | None = None, name: str | None = None):
    import local_library
    base = settings.downloads_dir.resolve()
    actual_path = path if path is not None else rel_path
    target = local_library.robust_resolve(base, actual_path)
    if not target:
        raise HTTPException(404, "File not found")
    dl_name = _safe_download_name(name, target.name)
    return FileResponse(target, filename=dl_name, media_type="application/octet-stream")

