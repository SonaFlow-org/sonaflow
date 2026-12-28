from __future__ import annotations
import asyncio
import json as _json
import time
import logging
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
import aiosqlite

from auth import AuthUser, require_user, require_permission
from security import Permission, filter_tracks
from db import get_db
import cache
import image_cache
from models import SearchRequest, SearchResponse, ProviderSearchResult
from providers import registry
from providers.base import BaseProvider
import re
from ranking import rerank

_URL_RE = re.compile(r"https?://[^\s]+")

def _get_provider_from_url(url: str) -> str | None:
    """Route a pasted URL to the provider that declares its domain (longest match wins)."""
    url = url.lower()
    pairs = [(d, p.name) for p in registry.get_all_raw() for d in getattr(p, "url_domains", [])]
    pairs.sort(key=lambda x: -len(x[0]))
    for domain, provider in pairs:
        if domain in url:
            return provider
    return None

router = APIRouter(prefix="/api/search", tags=["search"])
log = logging.getLogger("sonaflow.search")

async def _search_one(p: BaseProvider, query: str, limit: int, track_cache) -> ProviderSearchResult:
    t0 = time.monotonic()
    try:
        tracks = await asyncio.wait_for(p.search(query, limit), timeout=15.0)
        # A pasted link has no text to rank by: keep the provider's own order (playlist order).
        if not _URL_RE.match(query.strip()):
            tracks = rerank(query, tracks)
        tracks = tracks[:limit]
        if track_cache:
            for t in tracks:
                track_cache.put(t)
        return ProviderSearchResult(
            provider=p.name, ok=True, tracks=tracks,
            elapsed_ms=int((time.monotonic() - t0) * 1000),
        )
    except asyncio.TimeoutError:
        return ProviderSearchResult(
            provider=p.name, ok=False, error="timeout",
            elapsed_ms=int((time.monotonic() - t0) * 1000),
        )
    except Exception as e:
        log.exception("Search error in %s", p.name)
        return ProviderSearchResult(
            provider=p.name, ok=False, error=f"{type(e).__name__}: {e}",
            elapsed_ms=int((time.monotonic() - t0) * 1000),
        )

async def _resolve_active_providers(req: SearchRequest, db: aiosqlite.Connection, user: AuthUser) -> list[BaseProvider]:
    query_clean = req.query.strip().lower()
    allowed_providers = await registry.get_user_providers(db, user.id, user.role)

    target_provider_name = None
    if _URL_RE.match(query_clean):
        target_provider_name = _get_provider_from_url(query_clean)
        if target_provider_name:
            log.info(f"URL detected, routing search to: {target_provider_name}")

    if target_provider_name:
        return [p for p in allowed_providers if p.name == target_provider_name]
    elif req.providers:
        return [p for p in allowed_providers if p.name in set(req.providers)]
    else:
        return [p for p in allowed_providers if not p.hidden]

# Concurrent identical searches (e.g. remote-control controller + target
# both replaying the same query, double-click, multiple tabs) must not
# double-hit the provider. Same per-key lock pattern as image_cache._lock_for.
_search_locks: dict[str, asyncio.Lock] = {}
_search_locks_guard = asyncio.Lock()

async def _search_lock_for(key: str) -> asyncio.Lock:
    async with _search_locks_guard:
        lock = _search_locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            _search_locks[key] = lock
        return lock

def _prefetch_covers(tracks: list) -> None:
    """Background thumb warmup for result covers. The browser tops out at ~6
    same-origin connections and each cache miss costs an origin CDN roundtrip,
    so covers trickled in for seconds after the list rendered. Warming
    server-side the moment results are returned turns most of the browser's
    requests into instant cache hits. get_external_cover coalesces per-URL and
    negative-caches failures, so repeat searches cost one DB read per cover.
    """
    seen: set[str] = set()
    urls: list[str] = []
    for t in tracks[:30]:
        u = getattr(t, "cover_url", None)
        if u and u not in seen:
            seen.add(u)
            urls.append(u)
    if not urls:
        return

    async def _run() -> None:
        sem = asyncio.Semaphore(10)

        async def _one(url: str) -> None:
            async with sem:
                try:
                    await image_cache.get_external_cover(url, "thumb")
                except Exception:
                    pass

        await asyncio.gather(*[_one(u) for u in urls])

    asyncio.create_task(_run())


def _finalize_tracks(tracks: list, user: AuthUser, track_cache, provider_name: str, from_cache: bool) -> list:
    tracks = filter_tracks(user, tracks)
    for t in tracks:
        image_cache.normalize_track_cover(t)
    for t in tracks:
        label = "From cache" if from_cache else "Found track"
        log.info(f"[Search] [{provider_name}] {label}: {t.artist} - {t.title} (ID: {t.source_id})")
        track_cache.put(t)
    _prefetch_covers(tracks)
    return tracks

async def _process_provider(
    p: BaseProvider,
    req: SearchRequest,
    query_clean: str,
    refresh: bool,
    user: AuthUser,
    track_cache,
) -> ProviderSearchResult:
    # Link ids are case-sensitive inside, so links keep their case in the key.
    q = req.query.strip()
    cache_key = f"search:{q if _URL_RE.match(q) else query_clean}:{p.name}"

    async def _try_cache() -> ProviderSearchResult | None:
        if refresh:
            return None
        cached_tracks = await cache.get_tracks(cache_key, limit=req.limit_per_provider)
        if len(cached_tracks) < req.limit_per_provider:
            return None
        tracks = _finalize_tracks(cached_tracks, user, track_cache, p.name, from_cache=True)
        return ProviderSearchResult(provider=p.name, ok=True, tracks=tracks)

    hit = await _try_cache()
    if hit:
        return hit

    async with await _search_lock_for(cache_key):
        # Re-check: whoever held the lock first may have already filled the cache.
        hit = await _try_cache()
        if hit:
            return hit

        res = await _search_one(p, req.query, req.limit_per_provider, track_cache)

        if res.ok:
            merged = await cache.merge_tracks(cache_key, res.tracks, ttl_key="search_cache_ttl", default_ttl=172800)
            res.tracks = _finalize_tracks(merged[:req.limit_per_provider], user, track_cache, p.name, from_cache=False)

        return res

@router.post("")
async def search(
    req: SearchRequest,
    refresh: bool = False,
    user: AuthUser = Depends(require_permission(Permission.SEARCH_MUSIC)),
    db: aiosqlite.Connection = Depends(get_db)
) -> SearchResponse:
    from track_cache import track_cache

    if not req.query.strip():
        raise HTTPException(400, "Empty query")

    query_clean = req.query.strip().lower()
    active = await _resolve_active_providers(req, db, user)

    if not active:
        return SearchResponse(query=req.query, results=[])

    results = await asyncio.gather(*[
        _process_provider(p, req, query_clean, refresh, user, track_cache)
        for p in active
    ])
    order_map = {p.name: i for i, p in enumerate(active)}
    sorted_results = sorted(results, key=lambda r: order_map.get(r.provider, 9999))

    return SearchResponse(query=req.query, results=sorted_results)

@router.post("/stream")
async def search_stream(
    req: SearchRequest,
    refresh: bool = False,
    user: AuthUser = Depends(require_permission(Permission.SEARCH_MUSIC)),
    db: aiosqlite.Connection = Depends(get_db),
):
    from track_cache import track_cache

    if not req.query.strip():
        raise HTTPException(400, "Empty query")

    query_clean = req.query.strip().lower()
    active = await _resolve_active_providers(req, db, user)

    async def _generate():
        # First line — list of responding providers
        yield _json.dumps({
            "type": "start",
            "query": req.query,
            "providers": [p.name for p in active],
        }) + "\n"

        if not active:
            yield _json.dumps({"type": "done"}) + "\n"
            return

        result_queue: asyncio.Queue[ProviderSearchResult] = asyncio.Queue()

        async def _run(p: BaseProvider) -> None:
            result = await _process_provider(p, req, query_clean, refresh, user, track_cache)
            await result_queue.put(result)

        tasks = [asyncio.create_task(_run(p)) for p in active]
        try:
            for _ in active:
                result = await result_queue.get()
                yield _json.dumps({
                    "type": "result",
                    **result.model_dump(),
                }) + "\n"
        finally:
            for t in tasks:
                if not t.done():
                    t.cancel()

        yield _json.dumps({"type": "done"}) + "\n"

    return StreamingResponse(
        _generate(),
        media_type="application/x-ndjson",
        headers={"X-Accel-Buffering": "no", "Cache-Control": "no-cache"},
    )
