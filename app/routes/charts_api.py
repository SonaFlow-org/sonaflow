from __future__ import annotations
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException
import aiosqlite

from auth import AuthUser, require_user, require_permission
from security import Permission, filter_tracks
from db import get_db
from providers import registry
from providers.charts import TopChartsProvider
import image_cache

router = APIRouter(prefix="/api/charts", tags=["charts"])

@router.get("/sources")
async def chart_sources(
    country: str = "WW",
    user: AuthUser = Depends(require_permission(Permission.VIEW_CHARTS)),
    db: aiosqlite.Connection = Depends(get_db)
) -> list[dict]:
    p = registry.get("top_charts")
    # Match by name, not isinstance: a plugin install triggers a module reload
    # that mints a new TopChartsProvider class, so an identity check would fail
    # and silently blank the charts after any provider is installed.
    if not p or getattr(p, "name", None) != "top_charts":
        return []
    
    allowed_p = await registry.get_user_providers(db, user.id, user.role)
    allowed_names = {pr.name for pr in allowed_p}
    
    return await p.list_sources(country.upper(), allowed_names=allowed_names, db=db, user_id=user.id)

@router.get("/countries")
async def chart_countries(
    source: Optional[str] = None,
    user: AuthUser = Depends(require_permission(Permission.VIEW_CHARTS)),
    db: aiosqlite.Connection = Depends(get_db)
) -> list[dict]:
    p = registry.get("top_charts")
    # Match by name, not isinstance: a plugin install triggers a module reload
    # that mints a new TopChartsProvider class, so an identity check would fail
    # and silently blank the charts after any provider is installed.
    if not p or getattr(p, "name", None) != "top_charts":
        return []
    
    allowed_p = await registry.get_user_providers(db, user.id, user.role)
    allowed_names = {pr.name for pr in allowed_p}
    
    return await p.list_countries(source, allowed_names=allowed_names, db=db, user_id=user.id)

@router.get("")
@router.get("/")
async def chart_tracks(
    source: str = "",
    country: str = "WW",
    limit: int = 100,
    force: bool = False,
    user: AuthUser = Depends(require_permission(Permission.VIEW_CHARTS)),
    db: aiosqlite.Connection = Depends(get_db)
) -> dict:
    from track_cache import track_cache
    p = registry.get("top_charts")
    if not p or getattr(p, "name", None) != "top_charts":
        raise HTTPException(503, "Charts provider not loaded")

    if not source:
        srcs = getattr(p, "_sources", [])
        if not srcs:
            return {"source": "", "country": country, "tracks": []}
        source = srcs[0].slug

    tracks = await p.get_source_tracks(source, limit, country.upper(), force=force)
    stale = p.is_refreshing(source, country)
    source_failed = (force or not tracks) and p.fetch_failed(source, country)
    # Filter explicit (18+) tracks for restricted users
    tracks = filter_tracks(user, tracks)
    for t in tracks:
        image_cache.normalize_track_cover(t)
        # A source that ships no artwork of its own carries a metadata-resolved
        # cover URL. Start building those here, a few at a time, so the rows
        # fill in instead of a hundred browser requests racing the audio the
        # user is about to ask for.
        if (t.cover_url or "").startswith("/api/images/cover-meta"):
            image_cache.warm_meta_cover(t.artist or "", t.title or "", "thumb")
    for t in tracks:
        track_cache.put(t)
    return {"source": source, "country": country, "stale": stale, "source_failed": source_failed, "tracks": [t.model_dump() for t in tracks]}
