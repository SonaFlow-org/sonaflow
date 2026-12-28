"""
Automatic discovery and registry for providers.

Scans this directory, imports all modules except base.py and __init__.py,
discovers subclasses of BaseProvider, and constructs the registry.
Config state (enabled/order) is persisted in database and configurable from UI.
"""
import importlib
import logging
import pkgutil
import aiosqlite
from pathlib import Path
from typing import Optional, Any

from config import settings
from providers.base import BaseProvider

log = logging.getLogger(__name__)


class ProviderRegistry:
    def __init__(self) -> None:
        self._providers: dict[str, BaseProvider] = {}
        # Engines behind core features (charts). Reachable by name, invisible to
        # every list that answers "where does music come from".
        self._engines: dict[str, BaseProvider] = {}
        # Health status cache: { "name": {"ok": bool, "err": str, "auth": bool, "ts": float} }
        self._health_cache: dict[str, dict] = {}

    def get_cached_health(self, name: str) -> dict:
        """Return last known health status or default 'Checking...'."""
        return self._health_cache.get(name, {"ok": None, "err": "Checking...", "auth": None, "ts": 0})

    def is_health_stale(self, name: str, ttl: int = 3600) -> bool:
        """Check if provider health status is stale."""
        import time
        cached = self.get_cached_health(name)
        if cached["ts"] == 0:
            return True
        effective_ttl = ttl
        return (time.time() - cached["ts"]) > effective_ttl

    async def update_health(self, name: str, ok: bool, err: Optional[str], auth: Optional[bool] = None, db: Optional[aiosqlite.Connection] = None) -> None:
        """Update provider health status in cache and database."""
        import time
        now = time.time()
        
        if auth is None:
            prev = self._health_cache.get(name, {})
            auth = prev.get("auth")
            if auth is None:
                p = self.get(name)
                auth = not p.requires_auth if p else True

        self._health_cache[name] = {
            "ok": ok,
            "err": err,
            "auth": auth,
            "ts": now
        }

        # Persist health check to DB across service restarts
        if db:
            p = self.get(name)
            default_order = p.default_order if p else 100
            await db.execute(
                """
                INSERT INTO provider_configs 
                (scope, scope_id, provider_name, is_enabled, sort_order, last_healthy, last_health_err, last_health_auth, last_health_ts)
                VALUES ('system', '', ?, 1, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(scope, scope_id, provider_name) DO UPDATE SET
                last_healthy=excluded.last_healthy,
                last_health_err=excluded.last_health_err,
                last_health_auth=excluded.last_health_auth,
                last_health_ts=excluded.last_health_ts
                """,
                (name, default_order, ok, err, auth)
            )
            await db.commit()


    # ---------- Discovery ----------

    def discover(self) -> None:
        """Find and instantiate all BaseProvider subclasses in the package.

        Scans every entry in providers.__path__, so plugin server dirs appended
        by plugin_manager are discovered alongside the core providers.
        """
        import providers as _pkg
        search_paths = [str(p) for p in _pkg.__path__]
        log.debug("Scanning providers in %s", search_paths)

        found: dict[str, BaseProvider] = {}
        engines: dict[str, BaseProvider] = {}
        for mod_info in pkgutil.iter_modules(search_paths):
            if mod_info.name == "base":
                continue

            try:
                module = importlib.import_module(f"providers.{mod_info.name}")
            except Exception as e:
                log.error("Critical error importing provider module %s: %s", mod_info.name, e)
                continue

            for attr_name in dir(module):
                attr = getattr(module, attr_name)
                # Match by class-hierarchy NAME, not identity: a runtime
                # importlib.reload() can mint a second BaseProvider identity, and
                # an identity-based issubclass would then match nothing and drop
                # every provider process-wide until restart.
                if not isinstance(attr, type) or attr.__name__ == "BaseProvider":
                    continue
                if any(c.__name__ == "BaseProvider" for c in attr.__mro__):
                    try:
                        instance = attr()
                        if not instance.name:
                            log.warning("Provider %s in %s has no name, skipping", attr.__name__, mod_info.name)
                            continue
                        target = engines if getattr(instance, "is_engine", False) else found
                        target[instance.name] = instance
                        log.debug("Registered %s: %s (%s)",
                                  "engine" if target is engines else "provider",
                                  instance.name, instance.__class__.__name__)
                    except Exception as e:
                        log.error("Failed to instantiate %s in %s: %s", attr.__name__, mod_info.name, e)

        # Atomic swap: in-flight requests keep a consistent view, never an empty registry.
        self._providers = found
        self._engines = engines
        log.info("registry.discover: %d providers %s, %d engines %s (BaseProvider id=%s)",
                 len(found), sorted(found), len(engines), sorted(engines), id(BaseProvider))

    def rediscover(self) -> None:
        """Refresh the registry after plugin files were added or removed.

        Never importlib.reload() modules. reload() mutates a module in place and
        can leave it half-updated or mint a DUPLICATE base-class identity, which
        silently breaks discovery — charts/providers then vanish process-wide
        until a restart (exactly the "install a plugin and charts disappear" bug).
        Instead: drop removed and plugin-owned modules so discover() re-imports
        them clean; untouched core modules keep their stable classes.
        """
        import sys
        import plugin_manager
        importlib.invalidate_caches()
        roots = plugin_manager._roots()
        dropped = []
        for mod_name in list(sys.modules):
            if not mod_name.startswith("providers.") or mod_name.endswith(".base"):
                continue
            mod = sys.modules.get(mod_name)
            file = getattr(mod, "__file__", None)
            gone = not file or not Path(file).exists()
            owned_by_plugin = bool(file) and any(plugin_manager._is_under(file, r) for r in roots)
            if gone or owned_by_plugin:
                sys.modules.pop(mod_name, None)
                dropped.append(mod_name)
        log.info("registry.rediscover: dropped=%s (no reload of core modules)", dropped)
        self.discover()

    # ---------- DB State Management ----------

    async def get_user_providers(self, db: aiosqlite.Connection, user_id: int, role: str) -> list[BaseProvider]:
        """
        Return ordered provider list for a specific user considering hierarchy:
        System (Admin) -> Role (Group) -> User (Personal)
        """
        # Fetch configuration overrides from DB
        rows = await (await db.execute(
            "SELECT scope, scope_id, provider_name, is_enabled, sort_order FROM provider_configs"
        )).fetchall()

        data = {}
        for r in rows:
            sc, sid, p, en, ord = r["scope"], r["scope_id"], r["provider_name"], r["is_enabled"], r["sort_order"]
            data.setdefault(sc, {}).setdefault(sid, {})[p] = {"enabled": bool(en), "order": ord}

        res = []
        for p in self._providers.values():
            sys_cfg = data.get("system", {}).get("", {}).get(p.name, {})
            role_cfg = data.get("role", {}).get(role, {}).get(p.name, {})
            user_cfg = data.get("user", {}).get(str(user_id), {}).get(p.name, {})

            # 1. System level override
            is_enabled = sys_cfg.get("enabled", p.default_enabled)
            
            # 2. Role level override
            if is_enabled and role_cfg:
                is_enabled = role_cfg.get("enabled", True)
            
            # 3. User level override
            if is_enabled and user_cfg:
                 is_enabled = user_cfg.get("enabled", True)

            # 4. Sorting order resolution
            order = user_cfg.get("order")
            if order is None:
                order = sys_cfg.get("order")
            if order is None:
                order = p.default_order

            if is_enabled:
                res.append((order, p))

        res.sort(key=lambda x: (x[0] if x[0] is not None else 999))
        return [x[1] for x in res]

    async def set_state(self, db: aiosqlite.Connection, scope: str, scope_id: str, provider: str, enabled: bool, order: Optional[int] = None) -> None:
        """Save provider configuration state for given scope."""
        if order is not None:
            await db.execute(
                "INSERT OR REPLACE INTO provider_configs (scope, scope_id, provider_name, is_enabled, sort_order) "
                "VALUES (?, ?, ?, ?, ?)",
                (scope, scope_id, provider, enabled, order)
            )
        else:
            await db.execute(
                "INSERT INTO provider_configs (scope, scope_id, provider_name, is_enabled) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(scope, scope_id, provider_name) DO UPDATE SET is_enabled=excluded.is_enabled",
                (scope, scope_id, provider, enabled)
            )
        await db.commit()

    def stream_prefixes(self) -> tuple[str, ...]:
        """URL prefixes providers serve media on (kept out of GZip)."""
        return tuple(p for prov in self._providers.values() for p in getattr(prov, "stream_prefixes", ()))

    def get_all_raw(self) -> list[BaseProvider]:
        """Return all discovered provider instances regardless of settings."""
        return list(self._providers.values())

    def get(self, name: str) -> Optional[BaseProvider]:
        # Engines answer here too: a chart track names its engine as its provider
        # and streaming resolves it through this lookup.
        return self._providers.get(name) or self._engines.get(name)

    def get_settings_schema(self) -> list[dict]:
        """Collect schema definitions from all discovered providers."""
        res = []
        seen_keys = set()
        # Engines carry settings of their own (chart sources ask for API keys).
        for p in (*self._providers.values(), *self._engines.values()):
            for item in p.get_settings_schema():
                if item["key"] not in seen_keys:
                    item["group_icon"] = getattr(p, "icon", "")
                    res.append(item)
                    seen_keys.add(item["key"])
        return res

    def get_required_settings(self) -> set[str]:
        """Collect all required setting keys across providers."""
        return {s["key"] for s in self.get_settings_schema()}


registry = ProviderRegistry()


async def metadata_lookup(artist: str, title: str, skip: Optional[set[str]] = None) -> Optional[dict]:
    """Year and cover art for a track, from whichever metadata module is installed.

    Convention over names: any providers/meta_*.py exposing
    `async fetch_metadata(artist, title) -> {"year": int|None, "cover_url": str|None}`
    answers. The core ships none — a plugin brings one, and its server/ dir joins
    this package's __path__ the same way provider modules do.
    """
    import importlib
    import pkgutil
    if not artist or not title:
        return None
    for mod_info in pkgutil.iter_modules(list(__path__)):
        if not mod_info.name.startswith("meta_"):
            continue
        if skip and mod_info.name in skip:
            continue
        try:
            mod = importlib.import_module(f".{mod_info.name}", __package__)
            fn = getattr(mod, "fetch_metadata", None)
            if fn is None:
                continue
            meta = await fn(artist, title)
            if meta:
                return meta
        except Exception as e:
            log.debug("metadata lookup via %s failed: %s", mod_info.name, e)
    return None

