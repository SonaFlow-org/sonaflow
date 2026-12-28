import asyncio
import logging
import hashlib
import aiosqlite
import httpx
from typing import List, Optional
from config import settings
import cache
from models import Track

# Try to import country data
try:
    from providers.countries_data import countries as master_countries_list, CHART_COUNTRIES
except (ImportError, ModuleNotFoundError):
    try:
        from .countries_data import countries as master_countries_list, CHART_COUNTRIES
    except Exception:
        master_countries_list = []
        CHART_COUNTRIES = {}

log = logging.getLogger(__name__)

# The last list outlives its cache entry: shown at once while a new one is fetched.
LAST_LIST_TTL = 60 * 24 * 3600
_refreshing: dict[str, asyncio.Task] = {}
_failed: set[str] = set()  # cache keys whose last request to the source gave no list


def _last_key(cache_key: str) -> str:
    return f"last:{cache_key}"


def _stable_id(s: str) -> str:
    return hashlib.md5(s.lower().encode()).hexdigest()[:10]

def country_flag(code: str) -> str:
    """Regional-indicator flag for an ISO 3166-1 alpha-2 code."""
    c = (code or "").strip().upper()
    if c == "WW":
        return "🌍"
    if len(c) != 2 or not c.isalpha():
        return ""
    return chr(0x1F1E6 + ord(c[0]) - 65) + chr(0x1F1E6 + ord(c[1]) - 65)

class _ChartSource:
    name: str = ""
    slug: str = ""
    supports_country: bool = False
    # Source exposes its own short, static list in the country dropdown
    # (rows from charts_provider_countries used as chart-type switch).
    # Such a source must keep refresh_countries network-free.
    restrict_countries: bool = False
    # Dropdown shows exactly the countries this source stored, not the master list.
    countries_from_db: bool = False
    # Id to fetch with when the database holds none yet — a source's own business.
    default_provider_id: str = ""

    @classmethod
    def get_settings_schema(cls) -> list[dict]:
        """
        Returns the description of settings required by the chart source.
        [{'key':..., 'label':..., 'type':..., 'placeholder':...}]
        """
        return []

    @classmethod
    def get_required_settings(cls) -> list[str]:
        """Returns the list of setting keys required by this chart source."""
        return [s["key"] for s in cls.get_settings_schema()]

    async def is_available(self) -> bool:
        """Checks actual availability (e.g. whether an API key is present)."""
        return True

    async def refresh_countries(self, db: aiosqlite.Connection) -> None:
        """Refresh the list of countries in the DB."""
        pass

    async def resolve_country(self, country_code: str) -> Optional[str]:
        """
        Dynamic (lazy) resolution of a country ID with the provider.
        Returns provider_id or None.
        """
        return None

    async def get_countries(self, db: aiosqlite.Connection) -> List[str]:
        """ISO codes for this provider."""
        rows = await db.execute(
            "SELECT country_code FROM charts_provider_countries WHERE provider = ?",
            (self.slug,)
        )
        return [r[0] for r in await rows.fetchall()]

    async def _fetch(self, limit: int, country: str, provider_id: str) -> List[Track]:
        return []

    async def _ensure_countries(self, db: aiosqlite.Connection) -> None:
        """Fill this source's country table once, if it is empty.

        A source installed as a plugin after the table already had rows from
        another one was never refreshed: the check was "is the table empty",
        not "does this source have anything in it". Result — no provider_id,
        no request, an empty chart forever.
        """
        if getattr(self, "_countries_checked", False):
            return
        self._countries_checked = True
        row = await (await db.execute(
            "SELECT 1 FROM charts_provider_countries WHERE provider = ? LIMIT 1", (self.slug,)
        )).fetchone()
        if row:
            return
        try:
            await self.refresh_countries(db)
            log.info("[Charts/%s] countries filled on first use", self.slug)
        except Exception as e:
            log.warning("[Charts/%s] country refresh failed: %s", self.slug, e)

    async def get(self, limit: int = 100, country: str = "WW", db: Optional[aiosqlite.Connection] = None, force: bool = False) -> List[Track]:
        if not db:
            async with aiosqlite.connect(str(settings.database_path)) as conn:
                return await self.get(limit, country, conn, force)

        cache_key = f"charts:{self.slug}:{country.upper()}"
        if not force:
            tracks = await cache.get_tracks(cache_key, limit=limit)
            if tracks:
                log.info("[Charts/%s] Cache HIT for %s (%d tracks)", self.slug, country.upper(), len(tracks))
                return tracks
            last = await cache.get_tracks(_last_key(cache_key), limit=limit)
            if last:
                log.info("[Charts/%s] Expired for %s: serving the last list, fetching behind it", self.slug, country.upper())
                self._refresh_behind(limit, country, cache_key)
                return last
            log.info("[Charts/%s] Cache MISS for %s, fetching fresh...", self.slug, country.upper())
        else:
            log.info("[Charts/%s] Forced refresh for %s, ignoring cache...", self.slug, country.upper())
        fetched = await self._fetch_and_store(limit, country, db, cache_key)
        return fetched or await cache.get_tracks(_last_key(cache_key), limit=limit)

    def fetch_failed(self, country: str) -> bool:
        return f"charts:{self.slug}:{country.upper()}" in _failed

    def is_refreshing(self, country: str) -> bool:
        return f"charts:{self.slug}:{country.upper()}" in _refreshing

    def _refresh_behind(self, limit: int, country: str, cache_key: str) -> None:
        if cache_key in _refreshing:
            return

        async def run() -> None:
            try:
                async with aiosqlite.connect(str(settings.database_path)) as db:
                    await self._fetch_and_store(limit, country, db, cache_key)
            except Exception as exc:
                log.warning("[Charts/%s] refresh failed: %r", self.slug, exc)
            finally:
                _refreshing.pop(cache_key, None)

        _refreshing[cache_key] = asyncio.create_task(run())

    async def _fetch_and_store(self, limit: int, country: str, db: aiosqlite.Connection, cache_key: str) -> List[Track]:
        await self._ensure_countries(db)
        query = "SELECT provider_id FROM charts_provider_countries WHERE provider = ? AND country_code = ?"
        res = await db.execute(query, (self.slug, country.upper()))
        row = await res.fetchone()
        
        provider_id = row[0] if row else None
        
        # Lazy country resolution if it's not found in the DB
        if not provider_id and country.upper() != "WW" and self.supports_country:
            log.info("[Charts/%s] Resolving country %s dynamically...", self.slug, country.upper())
            provider_id = await self.resolve_country(country.upper())
            if provider_id:
                # Save it to the DB so we don't need to look it up again
                country_name = CHART_COUNTRIES.get(country.upper(), country.upper())
                await db.execute(
                    "INSERT OR REPLACE INTO charts_provider_countries (provider, country_code, provider_id, name) VALUES (?, ?, ?, ?)",
                    (self.slug, country.upper(), provider_id, country_name)
                )
                await db.commit()

        if not provider_id and (country.upper() == "WW" or not self.supports_country):
            # Try to grab any first available ID for this provider from the DB
            res = await db.execute("SELECT provider_id FROM charts_provider_countries WHERE provider = ? LIMIT 1", (self.slug,))
            row = await res.fetchone()
            if row:
                provider_id = row[0]
            else:
                # Each source names its own fallback id; the engine knows none.
                provider_id = getattr(self, "default_provider_id", "")
        
        if not provider_id: return []

        try:
            fetched = await self._fetch(limit, country.upper(), provider_id)
        except Exception as exc:
            log.warning("[Charts/%s] %s: the source is down or refuses: %r", self.slug, country.upper(), exc)
            fetched = []
        else:
            if not fetched:
                log.warning("[Charts/%s] %s: the source answered without tracks, its page may have changed", self.slug, country.upper())

        if not fetched:
            _failed.add(cache_key)
        else:
            _failed.discard(cache_key)
            # Add a timestamp to every track for display in the UI
            import time
            now = int(time.time())
            for t in fetched:
                if not t.extra: t.extra = {}
                t.extra["charts_fetched_at"] = now
                
            await cache.set_tracks(cache_key, fetched, ttl_key="charts_cache_ttl", default_ttl=172800)
            await cache.set_tracks(_last_key(cache_key), fetched, default_ttl=LAST_LIST_TTL)
        return fetched[:limit]

