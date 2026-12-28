"""
Global charts — an aggregator of top tracks from multiple sources.
The system is modular: sources are loaded dynamically from the charts/ folder.
"""

import logging
import pkgutil
import time
import importlib
import aiosqlite
from pathlib import Path
from typing import Optional, List

from config import settings
import cache
import remote_media
from models import Track
from providers.base import BaseProvider
from .base import _ChartSource, CHART_COUNTRIES

log = logging.getLogger(__name__)

_CHART_TRIGGERS = frozenset({
    "top", "chart", "charts", "hit", "hits", "trending",
    "топ", "чарт", "чарты", "хиты", "хит", "тренд",
})


class TopChartsProvider(BaseProvider):
    name = "top_charts"
    display_name = "Top Charts"
    requires_auth = False
    can_download = False
    default_order = 5
    # Internal engine behind the Charts view — not a user-facing provider pill
    # and not a search source. The Charts tab is an edition feature, not this.
    hidden = True
    # The Charts view is core, not a source you install: this engine never counts
    # as a music provider (registry keeps it aside, see providers/__init__.py).
    is_engine = True
    provides_search = False
    icon = ""

    def __init__(self) -> None:
        super().__init__()
        self._sources: List[_ChartSource] = []
        self._scanned: List[str] = []
        self._discover_sources()

    def _discover_sources(self, _clean_retry: bool = True):
        """Dynamically discover chart sources across all charts package paths
        (core folder + plugin charts dirs appended to the package __path__)."""
        import providers.charts as _charts_pkg
        # Always include this package's own dir (the core sources) even if
        # __path__ got mangled by plugin path (un)registration; then add any
        # plugin charts dirs, deduped.
        core_dir = str(Path(__file__).resolve().parent)
        search_paths = list(dict.fromkeys([core_dir] + [str(p) for p in _charts_pkg.__path__]))

        base_id = id(_ChartSource)
        scanned = []
        for mod_info in pkgutil.iter_modules(search_paths):
            if mod_info.name in ("base", "__init__"):
                continue
            scanned.append(mod_info.name)
            try:
                # Import the module relative to the current package
                module_name = f".{mod_info.name}"
                module = importlib.import_module(module_name, package=__package__)

                for attr_name in dir(module):
                    attr = getattr(module, attr_name)
                    if not isinstance(attr, type) or attr.__name__ == "_ChartSource":
                        continue
                    # Match by class-hierarchy NAME, not identity. A runtime
                    # importlib.reload() (plugin install/remove) can create a
                    # second _ChartSource identity; an identity-based issubclass
                    # check then silently matches nothing and every chart source
                    # vanishes process-wide until restart.
                    if any(c.__name__ == "_ChartSource" for c in attr.__mro__):
                        self._sources.append(attr())
                        log.debug("[Charts] Loaded source: %s", attr.__name__)
            except Exception as e:
                log.error("[Charts] Failed to load module %s: %s", mod_info.name, e)

        self._scanned = scanned
        found = [s.slug for s in self._sources]
        if not scanned:
            # No chart source installed (they come with plugins): nothing to heal.
            log.debug("[Charts] no chart sources installed, paths=%s", search_paths)
            return
        log.info("[Charts] _discover_sources: found=%s scanned=%s paths=%s _ChartSource id=%s",
                 found, scanned, search_paths, base_id)
        if not found and _clean_retry:
            # A half-reloaded chart-source module cached in sys.modules yields no
            # matching class. Drop the cached source modules and re-import clean
            # once — a fresh import always resolves (proven), so this self-heals
            # whatever a plugin install/rediscover did to the module cache.
            import sys
            dropped = [n for n in list(sys.modules)
                       if n.startswith("providers.charts.") and not n.endswith(".base")]
            for n in dropped:
                sys.modules.pop(n, None)
            log.error("[Charts] DISCOVERY EMPTY — retrying with clean re-import, dropped=%s scanned=%s",
                      dropped, scanned)
            self._sources = []
            self._discover_sources(_clean_retry=False)
        elif not found:
            log.error("[Charts] DISCOVERY STILL EMPTY after clean re-import — scanned=%s paths=%s",
                      scanned, search_paths)

    def _ensure_sources(self) -> None:
        """Self-heal: if a runtime reload/rediscover ever left the source list
        empty, re-discover before serving so charts never silently vanish for the
        whole process (a restart used to be the only recovery)."""
        if not self._sources and self._scanned:
            self._discover_sources()

    def effective_stream_provider(self, track) -> Optional[str]:
        """The provider that will serve this chart track, for the UI."""
        svc = remote_media.service()
        return svc.chart_provider() if svc else None

    async def stream_response(self, track, request):
        """A chart entry is only an artist and a title: playing it is up to a plugin."""
        svc = remote_media.service()
        return await svc.chart_response(track, request) if svc else None

    async def list_sources(self, country: str = "WW", allowed_names: Optional[set[str]] = None, ignore_allowed: bool = False, db: Optional[aiosqlite.Connection] = None, user_id: Optional[int] = None, include_disabled: bool = False) -> List[dict]:
        self._ensure_sources()
        res = []
        from providers import registry
        
        # Load chart-specific settings from the DB
        chart_configs = {}

        async def _process(conn: aiosqlite.Connection):
            # 1. Load chart configs (System + User)
            conn.row_factory = aiosqlite.Row
            rows = await conn.execute(
                "SELECT scope, scope_id, provider_name, is_enabled FROM provider_configs "
                "WHERE (scope='charts') OR (scope='user' AND scope_id=? AND provider_name NOT LIKE '%.js')",
                (str(user_id) if user_id else "-1",)
            )
            for r in await rows.fetchall():
                sc, p_name, is_en = r["scope"], r["provider_name"], bool(r["is_enabled"])
                if sc == 'user':
                    chart_configs[p_name] = is_en
                elif p_name not in chart_configs:
                    chart_configs[p_name] = is_en

            # 2. Get the effective-country mapping for all providers in one query
            eff_rows = await conn.execute("SELECT provider, country_code FROM charts_provider_countries GROUP BY provider")
            eff_map = {r["provider"]: r["country_code"] for r in await eff_rows.fetchall()}

            for s in self._sources:
                # Explicitly disabled: gone from the Charts tab, but the admin
                # list must keep it or it could never be switched back on.
                if not include_disabled and s.slug in chart_configs and not chart_configs[s.slug]:
                    continue

                # Check the link to the search provider
                if not ignore_allowed and allowed_names is not None:
                    p_in_registry = registry.get(s.slug)
                    if p_in_registry and s.slug not in allowed_names and s.slug not in chart_configs:
                        continue

                available = await s.is_available()
                
                # 3. Determine the "effective" country for this source
                effective_country = country.upper()
                if not s.supports_country:
                    effective_country = eff_map.get(s.slug, effective_country)

                # 4. Check the cache specifically for this effective country
                cache_key = f"charts:{s.slug}:{effective_country}"
                cached = await cache.get_tracks(cache_key)
                count = len(cached) if cached else 0

                # 5. If it's empty for the effective country (e.g. WW in the admin panel),
                # try to find any other cached country for this provider
                if count == 0:
                    count = await cache.get_any_cached_tracks_count(f"charts:{s.slug}")
                
                res.append({
                    "slug": s.slug, 
                    "name": s.name, 
                    "available": available, 
                    "supports_country": s.supports_country,
                    "effective_country": effective_country,
                    "cached_count": count
                })

        if db:
            await _process(db)
        else:
            async with aiosqlite.connect(str(settings.database_path)) as conn:
                await _process(conn)

        log.info("[Charts] list_sources: returned=%d of _sources=%d (allowed=%s ignore_allowed=%s)",
                 len(res), len(self._sources),
                 sorted(allowed_names) if allowed_names else allowed_names, ignore_allowed)
        return res

    async def list_countries(self, source_slug: Optional[str] = None, allowed_names: Optional[set[str]] = None, db: Optional[aiosqlite.Connection] = None, user_id: Optional[int] = None) -> List[dict]:
        self._ensure_sources()
        try:
            from providers import registry
            
            async def _process(conn: aiosqlite.Connection):
                conn.row_factory = aiosqlite.Row
                
                # 1. Load chart settings
                chart_configs = {}
                rows = await conn.execute(
                    "SELECT scope, provider_name, is_enabled FROM provider_configs "
                    "WHERE (scope='charts') OR (scope='user' AND scope_id=? AND provider_name NOT LIKE '%.js')",
                    (str(user_id) if user_id else "-1",)
                )
                for r in await rows.fetchall():
                    sc, p_name, is_en = r["scope"], r["provider_name"], bool(r["is_enabled"])
                    if sc == 'user':
                        chart_configs[p_name] = is_en
                    elif p_name not in chart_configs:
                        chart_configs[p_name] = is_en

                if source_slug and allowed_names is not None:
                    if source_slug in chart_configs and not chart_configs[source_slug]:
                        return []
                    p_in_registry = registry.get(source_slug)
                    if p_in_registry and source_slug not in allowed_names and source_slug not in chart_configs:
                        return []

                # 2. Check the age of the records
                check = await conn.execute(
                    "SELECT COUNT(*) as cnt, MIN(updated_at) as oldest FROM charts_provider_countries"
                )
                row = await check.fetchone()
                
                needs_refresh = False
                # Per source, not per table: a source installed later finds the
                # table already populated by another one and never refreshes.
                known = {r[0] for r in await (await conn.execute(
                    "SELECT DISTINCT provider FROM charts_provider_countries")).fetchall()}
                if any(s.slug not in known for s in self._sources):
                    needs_refresh = True
                elif not row or row["cnt"] == 0:
                    needs_refresh = True
                elif row["oldest"]:
                    from datetime import datetime, timedelta, timezone
                    try:
                        ts_str = row["oldest"].replace(' ', 'T')
                        if 'T' in ts_str and '+' not in ts_str and 'Z' not in ts_str: ts_str += 'Z'
                        oldest_dt = datetime.fromisoformat(ts_str.replace('Z', '+00:00')).replace(tzinfo=timezone.utc)
                        if (datetime.now(timezone.utc) - oldest_dt) > timedelta(days=7):
                            needs_refresh = True
                    except Exception as e:
                        log.warning("[Charts] Failed to parse updated_at: %s", e)
                        needs_refresh = True

                if needs_refresh:
                    log.info("[Charts] Country data is missing or stale. Starting background refresh...")
                    import asyncio
                    asyncio.create_task(self.refresh_all())

                if source_slug:
                    source = next((s for s in self._sources if s.slug == source_slug), None)
                    if source and getattr(source, "restrict_countries", False):
                        # A source with its own short list (used as a chart-type switch)
                        rows = await conn.execute(
                            "SELECT country_code, name FROM charts_provider_countries WHERE provider = ? ORDER BY rowid",
                            (source_slug,),
                        )
                        return [{"code": r[0], "label": r[1] or r[0]} for r in await rows.fetchall()]
                    if source and getattr(source, "countries_from_db", False):
                        # The source owns its country list: show exactly what it stored.
                        # Empty means it has not refreshed yet — fall through to the master list.
                        from .base import country_flag
                        own = sorted(
                            ((r[0], r[1] or r[0]) for r in await (await conn.execute(
                                "SELECT country_code, name FROM charts_provider_countries WHERE provider = ?",
                                (source_slug,),
                            )).fetchall()),
                            key=lambda x: (x[0] != "WW", x[1]),
                        )
                        if own:
                            return [{"code": c, "label": f"{country_flag(c)} {n}".strip()} for c, n in own]
                    if source and source.supports_country:
                        # If the provider supports countries, give it the full list
                        from .base import CHART_COUNTRIES
                        return [{"code": c, "label": n} for c, n in sorted(CHART_COUNTRIES.items(), key=lambda x: (x[0] != "WW", x[1]))]

                    rows = await conn.execute("SELECT country_code FROM charts_provider_countries WHERE provider = ?", (source_slug,))
                else:
                    # For the general list (WW), also give everything
                    from .base import CHART_COUNTRIES
                    return [{"code": c, "label": n} for c, n in sorted(CHART_COUNTRIES.items(), key=lambda x: (x[0] != "WW", x[1]))]
                
                res_rows = await rows.fetchall()
                allowed_codes = {r[0] for r in res_rows}
                return [{"code": c, "label": CHART_COUNTRIES.get(c, c)} for c in sorted(allowed_codes)]


            if db:
                return await _process(db)
            else:
                async with aiosqlite.connect(str(settings.database_path)) as conn:
                    return await _process(conn)

        except Exception as e:
            log.error("list_countries error: %s", e)
            return []

    async def get_source_tracks(self, slug: str, limit: int = 100, country: str = "WW", force: bool = False) -> List[Track]:
        source = next((s for s in self._sources if s.slug == slug), None)
        if source and await source.is_available():
            async with aiosqlite.connect(str(settings.database_path)) as db:
                return await source.get(limit=limit, country=country, db=db, force=force)
        return []

    def is_refreshing(self, slug: str, country: str) -> bool:
        """The list just served is the last saved one; a new one is on its way."""
        source = next((s for s in self._sources if s.slug == slug), None)
        return bool(source and source.is_refreshing(country))

    def fetch_failed(self, slug: str, country: str) -> bool:
        """The last request to the source gave no list."""
        source = next((s for s in self._sources if s.slug == slug), None)
        return bool(source and source.fetch_failed(country))

    async def refresh_all(self) -> dict:
        stats = {}
        async with aiosqlite.connect(str(settings.database_path)) as db:
            for s in self._sources:
                try:
                    await s.refresh_countries(db)
                    r = await db.execute("SELECT COUNT(*) FROM charts_provider_countries WHERE provider = ?", (s.slug,))
                    stats[s.slug] = (await r.fetchone())[0]
                except Exception as e:
                    log.error("Failed to refresh %s: %s", s.slug, e)
                    stats[s.slug] = -1
        return stats

    def get_settings_schema(self) -> list[dict]:
        """Collects the full settings description from all chart sources."""
        res = []
        seen_keys = set()
        for s in self._sources:
            for item in s.get_settings_schema():
                if item["key"] not in seen_keys:
                    item["group_icon"] = getattr(s, "icon", self.icon)
                    res.append(item)
                    seen_keys.add(item["key"])
        return res

    def get_required_settings(self) -> set[str]:
        """Collects all setting keys required by the loaded chart sources."""
        return {s["key"] for s in self.get_settings_schema()}

    async def health(self) -> tuple[bool, Optional[str]]:
        avail = []
        for s in self._sources:
            if await s.is_available():
                avail.append(s.name)
        return (bool(avail), f"Available: {', '.join(avail)}" if avail else "No sources")

    async def search(self, query: str, limit: int = 10) -> List[Track]:
        if not any(t in query.lower() for t in _CHART_TRIGGERS): return []
        all_tracks = []
        for s in self._sources:
            if await s.is_available(): all_tracks.extend(await s.get(limit=100, country="WW"))
        seen, result = set(), []
        for t in all_tracks:
            key = f"{t.artist.lower()}|{t.title.lower()}"
            if key not in seen:
                seen.add(key)
                result.append(t)
        return result[:limit]
