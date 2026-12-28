import asyncio
import importlib
import hashlib
import json
import logging
import sys
import time

if sys.platform == 'win32':
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

import aiosqlite
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from auth import AuthUser, get_session_user, touch_session, ensure_subsonic_tokens
from request_utils import get_client_ip
from config import settings
from db import close_read_db, get_db, init_db
import body_limits
import cache
import edition
import log_redact
import pro_install
import pro_pack
from ingest import manager as download_manager
from providers import registry
from device_bus import device_bus, DeviceInfo, detect_kind

# Ordered list of route modules; missing ones are skipped (edition builds delete files).
_ROUTE_MODULES = [
    "routes.auth",
    "routes.admin",
    "routes.avatars",
    "routes.labels",
    "routes.user_storage",
    "routes.library_api",
    "routes.library_browse",
    "routes.covers",
    "routes.search",
    "routes.providers",
    "routes.charts_api",
    "routes.images",
    "routes.tasks",
    "routes.upload",
    "routes.backups",
    "routes.stream",
    "routes.waveform",
    "routes.system",
    "routes.user_settings",
    "routes.subsonic",
    "routes.embeddings",
    "routes.embeddings_models",
    "routes.devices",
    "routes.shares",
    "routes.license",
    "routes.plugins",
    "routes.demo",
]

try:
    from routes.backups import auto_backup_tick
except ModuleNotFoundError:
    auto_backup_tick = None

logging.basicConfig(
    level=settings.log_level,
    format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
)
log_redact.install()
log = logging.getLogger("sonaflow")


# Public paths accessible without authentication
_PUBLIC_PATHS = frozenset({"/login", "/pair", "/sw.js", "/manifest.json", "/favicon.ico", "/api/health", "/api/edition"})
_PUBLIC_PREFIXES = ("/static/", "/auth/", "/rest/", "/share/", "/api/share/")
_REDIRECT_ON_NO_AUTH = frozenset({"/", "/admin"})
_SESSION_TOUCH_INTERVAL_SEC = 30.0
_session_touch_last: dict[str, float] = {}

# In-memory session cache (token -> (user, cached_at_monotonic))
# Avoids one SQLite connection + SELECT per request — critical for parallel /files/* downloads.
_SESSION_CACHE_TTL_SEC = 60.0
_session_cache: dict[str, tuple["AuthUser", float]] = {}

# Path prefixes gated to licensed installs only (enforcement for the free-mode
# feature locks; client also hides the corresponding UI).
_FREE_MODE_BLOCKED = (
    ("/rest/", "Subsonic API"),
    ("/api/share/", "Sharing"),
    ("/api/search", "Providers"),
    ("/api/embeddings", "Lab"),
)

def _is_public(path: str) -> bool:
    return path in _PUBLIC_PATHS or any(path.startswith(p) for p in _PUBLIC_PREFIXES)

def invalidate_session_cache(token: str | None = None) -> None:
    """Drop cached user(s). Called from logout flow."""
    if token is None:
        _session_cache.clear()
    else:
        _session_cache.pop(token, None)

# Paths whose responses must never go through GZip (media, already-compressed).
# GZip wastes CPU and disables sendfile; on parallel downloads this becomes the bottleneck.
_GZIP_SKIP_PREFIXES = (
    "/files",
    "/files/",
    "/api/stream/",
    # user/storage + device-storage compress themselves off the event loop
    # (see user_storage.py)
    "/api/user/storage",
    "/api/user/device-storage",
    # NDJSON/SSE endpoints — GZipMiddleware buffers each chunk in zlib's window
    # and only flushes once enough data accumulates or the stream closes, so
    # "progressive" results arrive all at once at the end instead of per-event.
    "/api/search/stream",
    "/api/embeddings/generate",
)

def _should_skip_gzip(path: str) -> bool:
    if any(path.startswith(p) for p in _GZIP_SKIP_PREFIXES):
        return True
    if any(path.startswith(p) for p in registry.stream_prefixes()):
        return True
    if "/api/library/roots/" in path and ("/file/" in path or path.endswith("/file") or path.endswith("/scan")):
        return True
    if path.startswith("/api/share/") and "/stream/" in path:
        return True
    return False

# ---------- Lifecycle ----------

async def _kv_cleanup_loop():
    while True:
        try:
            from transcoder import transcoder
            await transcoder.clean_cache()
            count = await cache.clean()
            if count > 0:
                log.info("Cleaned %d expired KV cache entries", count)
            try:
                import image_cache
                removed = await image_cache.clean_expired_negative()
                removed += await image_cache.clean_lru(force=True)
                if removed > 0:
                    log.info("Cleaned %d cover image cache entries", removed)
            except Exception as e:
                log.warning("Error cleaning cover image cache: %s", e)
            try:
                async with aiosqlite.connect(str(settings.database_path)) as db:
                    cur = await db.execute(
                        "DELETE FROM share_tokens "
                        "WHERE expires_at IS NOT NULL AND expires_at < CURRENT_TIMESTAMP"
                    )
                    await db.commit()
                    if cur.rowcount and cur.rowcount > 0:
                        log.info("Removed %d expired share tokens", cur.rowcount)
            except Exception as e:
                log.warning("Error purging expired share_tokens: %s", e)
            if edition.is_demo():
                import demo_access
                removed = await demo_access.remove_idle()
                if removed:
                    log.info("Removed %d idle demo accounts", removed)
        except Exception as e:
            log.warning("Error in cache cleanup loop: %s", e)
        await asyncio.sleep(3600)

async def _provider_health_loop():
    """Background health check loop for all providers (Smart TTL)."""
    try:
        async for db in get_db():
            rows = await (await db.execute(
                "SELECT provider_name, last_healthy, last_health_err, last_health_auth, last_health_ts FROM provider_configs WHERE scope='system'"
            )).fetchall()
            for r in rows:
                if r["last_health_ts"]:
                    try:
                        from datetime import datetime, timezone
                        ts_str = r["last_health_ts"]
                        if ' ' in ts_str: ts_str = ts_str.replace(' ', 'T')
                        if 'T' in ts_str and '+' not in ts_str and 'Z' not in ts_str:
                            ts_str += 'Z'
                        dt = datetime.fromisoformat(ts_str.replace('Z', '+00:00')).replace(tzinfo=timezone.utc)
                        ts = dt.timestamp()
                    except Exception:
                        ts = 0
                    
                    registry._health_cache[r["provider_name"]] = {
                        "ok": bool(r["last_healthy"]) if r["last_healthy"] is not None else None,
                        "err": r["last_health_err"],
                        "auth": bool(r["last_health_auth"]) if r["last_health_auth"] is not None else None,
                        "ts": ts
                    }
            break
    except Exception as e:
        log.error("Error initializing provider health cache: %s", e)

    await asyncio.sleep(3.0)
    TTL = 3600
    
    while True:
        try:
            all_p = registry.get_all_raw()
            async for db in get_db():
                rows = await (await db.execute(
                    "SELECT provider_name, is_enabled FROM provider_configs WHERE scope='system' AND scope_id=''"
                )).fetchall()
                sys_configs = {r["provider_name"]: bool(r["is_enabled"]) for r in rows}

                async def check_one(p):
                    try:
                        if not registry.is_health_stale(p.name, TTL):
                            return
                        ok, err = await asyncio.wait_for(p.health(), timeout=10.0)
                        auth = await asyncio.wait_for(p.has_auth(), timeout=5.0)
                        await registry.update_health(p.name, ok, err, auth, db=db)
                    except Exception as e:
                        await registry.update_health(p.name, False, f"Check error: {str(e)}", False, db=db)

                # Skip providers disabled system-wide by the admin — no reason to ping a dead-for-us service
                enabled_p = [
                    p for p in all_p
                    if p.name != "top_charts" and sys_configs.get(p.name, p.default_enabled)
                ]
                await asyncio.gather(*[check_one(p) for p in enabled_p])
                break
        except Exception as e:
            log.error("Error in provider health check loop: %s", e)
        await asyncio.sleep(TTL)

        await asyncio.sleep(60)

async def _database_backup_loop():
    if auto_backup_tick is None:
        return
    await asyncio.sleep(10.0)
    while True:
        try:
            backup = await auto_backup_tick()
            if backup:
                log.info("Created automated database backup: %s", backup.name)
        except Exception as e:
            log.warning("Automated database backup failed: %s", e)
        await asyncio.sleep(60)


async def _auto_discover_roots():

    """Auto-detect directories specified in MUSIC_DIRS at boot."""
    if not settings.music_dirs:
        return

    import local_library
    from db import get_db

    paths = settings.music_dirs.split(":")
    if sys.platform == "win32" and ";" in settings.music_dirs:
        paths = settings.music_dirs.split(";")

    async for db in get_db():
        for p_str in paths:
            p_str = p_str.strip()
            if not p_str:
                continue
            p = Path(p_str)
            if p.exists() and p.is_dir():
                try:
                    root_path = str(p.resolve())
                    row = await (await db.execute(
                        """SELECT id, last_scanned_at, track_count
                           FROM local_library_roots
                           WHERE path = ?""",
                        (root_path,),
                    )).fetchone()
                    scan = not row or not row["last_scanned_at"]
                    if scan:
                        log.info("Auto-discovered directory: %s", p_str)
                    else:
                        log.info("Auto-discovered directory (skipping repeat scan): %s", p_str)
                    res = await local_library.add_root(db, path=root_path, name=None, owner_id=None, scan=False)
                    if scan:
                        # Off the startup path: a first scan of a big folder must
                        # not keep the whole app from answering requests.
                        asyncio.create_task(_scan_root_bg(int(res["id"]), p_str))
                except Exception as e:
                    log.warning("Failed to auto-discover directory %s: %s", p_str, e)
        break


async def _scan_root_bg(root_id: int, label: str) -> None:
    import local_library
    try:
        async for db in get_db():
            res = await local_library.scan_root(db, root_id)
            log.info("Root %s indexed: %d tracks", label, res.get("track_count", 0))
            break
    except Exception as e:
        log.warning("Background scan of %s failed: %s", label, e)


async def _ensure_downloads_indexed():
    """Make downloads_dir a normal indexed root; first run scans it in background."""
    import local_library
    async for db in get_db():
        try:
            root_id = await local_library.ensure_downloads_root(db)
            row = await (await db.execute(
                "SELECT last_scanned_at FROM local_library_roots WHERE id = ?", (root_id,)
            )).fetchone()
            if not row or not row["last_scanned_at"]:
                asyncio.create_task(_scan_downloads_bg(root_id))
        except Exception as e:
            log.warning("ensure_downloads_root failed: %s", e)
        break


async def _scan_downloads_bg(root_id: int):
    import local_library
    try:
        async for db in get_db():
            res = await local_library.scan_root(db, root_id)
            log.info("Downloads root indexed: %d tracks", res.get("track_count", 0))
            break
    except Exception as e:
        log.warning("Downloads root scan failed: %s", e)


def _seed_asset_dir() -> Path:
    cands = [Path(__file__).parent / "seed"]
    mp = getattr(sys, "_MEIPASS", None)
    if mp:
        cands.append(Path(mp) / "seed")
    for c in cands:
        if c.exists():
            return c
    return cands[0]


async def _seed_demo_track():
    """Once, on a fresh install, drop a demo track into the library so a new user
    has something to play right away. Guarded by a flag: if they delete it, it
    never comes back — including across version updates."""
    import shutil
    import cache
    import local_library
    async for db in get_db():
        try:
            if await cache.get_setting("demo_track_seeded", ""):
                break
            # Only seed into a fresh, empty library — never clutter an existing one.
            row = await (await db.execute(
                "SELECT COUNT(*) AS n FROM local_library_tracks"
            )).fetchone()
            if row and row["n"] and int(row["n"]) > 0:
                await cache.set_setting("demo_track_seeded", "1")
                break
            src = _seed_asset_dir() / "demo.mp3"
            if not src.exists():
                break  # asset not shipped — retry next boot, don't burn the flag
            settings.downloads_dir.mkdir(parents=True, exist_ok=True)
            dst = settings.downloads_dir / "Sonaflow Drive.mp3"
            if not dst.exists():
                await asyncio.to_thread(shutil.copyfile, src, dst)
            root_id = await local_library.ensure_downloads_root(db)
            await local_library.upsert_one(db, root_id, dst)
            await db.commit()
            await cache.set_setting("demo_track_seeded", "1")
            log.info("Seeded first-run demo track")
        except Exception as e:
            log.warning("Demo track seeding failed: %s", e)
        break


def _quiet_client_resets(loop: asyncio.AbstractEventLoop) -> None:
    """Windows proactor: a client that drops a Range request mid-transfer makes the
    transport's close() raise ConnectionResetError (WinError 10054) inside
    _call_connection_lost, and the loop's default handler logs it as an ERROR
    traceback. Nothing is wrong on our side, so that one exception is dropped."""
    previous = loop.get_exception_handler()

    def handler(loop, context):
        if isinstance(context.get("exception"), ConnectionResetError):
            return
        if previous:
            previous(loop, context)
        else:
            loop.default_exception_handler(context)

    loop.set_exception_handler(handler)


@asynccontextmanager
async def lifespan(app: FastAPI):
    log.info("Starting SonaFlow v%s", settings.app_version)
    _quiet_client_resets(asyncio.get_running_loop())
    await init_db()
    async with aiosqlite.connect(str(settings.database_path)) as db:
        await ensure_subsonic_tokens(db)
    await _auto_discover_roots()
    await _ensure_downloads_indexed()
    await _seed_demo_track()
    try:
        import plugin_manager
        plugin_manager.load_all()  # append plugin dirs to providers.__path__ before discovery
        plugin_manager.set_app(app)
        plugin_manager.register_all_routers()  # plugin-declared FastAPI routers
    except Exception as e:
        log.warning("Plugin load failed: %s", e)
    registry.discover()
    try:
        import plugin_manager
        plugin_manager.register_provider_routers(registry.get_all_raw())
    except Exception as e:
        log.warning("Provider routers failed: %s", e)
    import plugin_manager as _pm
    await _pm.run_migrations()

    
    try:
        p = registry.get("top_charts")
        if p:
            async with aiosqlite.connect(str(settings.database_path)) as db:
                # Populate each source's country list per-source: refresh a source
                # that has no countries yet (not only when the whole table is empty —
                # one source filling it must not starve the rest forever), and always
                # refresh sources that keep a static, network-free list.
                rows = await db.execute(
                    "SELECT provider, COUNT(*) FROM charts_provider_countries GROUP BY provider"
                )
                have = {r[0]: r[1] for r in await rows.fetchall()}
                for s in getattr(p, "_sources", []):
                    if getattr(s, "restrict_countries", False) or not have.get(s.slug):
                        try:
                            await s.refresh_countries(db)
                        except Exception as e:
                            log.warning("[Charts] refresh_countries(%s) failed: %s", s.slug, e)
    except Exception as e:
        log.error("Charts auto-initialization error: %s", e)

    # The demo has no downloads and no server-side embeddings: neither loop runs.
    demo = edition.is_demo()
    if not demo:
        await download_manager.start()
    import track_registry
    await track_registry.start()
    cleanup_task = asyncio.create_task(_kv_cleanup_loop())
    health_task = asyncio.create_task(_provider_health_loop())
    backup_task = asyncio.create_task(_database_backup_loop())
    try:
        if not demo:
            from routes.embeddings import start_auto_embed_sweep
            start_auto_embed_sweep()
    except ModuleNotFoundError:
        log.debug("No embeddings in this build")
    except Exception as e:
        log.warning("Auto-embed sweep not started: %s", e)
    try:
        import covers_job
        covers_job.start_variant_warmup()
    except Exception as e:
        log.warning("Cover variant warmup not started: %s", e)
    try:
        import local_library
        asyncio.create_task(local_library.auto_scan_loop())
        asyncio.create_task(local_library.reread_empty_covers())
    except Exception as e:
        log.warning("Auto scan loop not started: %s", e)
    try:
        import folder_watch
        asyncio.create_task(folder_watch.loop())
    except ModuleNotFoundError:
        log.debug("No folder watch in this build")
    except Exception as e:
        log.warning("Folder watch not started: %s", e)
    license_task = None
    if edition.licensing_on():
        try:
            import licensing
            license_task = asyncio.create_task(licensing.refresh_loop(pro_install.keep_up))
        except Exception as e:
            log.warning("License refresh loop not started: %s", e)

    yield

    log.info("Shutting down")
    cleanup_task.cancel()
    health_task.cancel()
    backup_task.cancel()
    try:
        from routes.embeddings import stop_auto_embed_sweep
        stop_auto_embed_sweep()
    except Exception:
        pass
    if license_task:
        license_task.cancel()
    # Plugins stop whatever they started (streaming sessions, clients).
    try:
        import plugin_manager
        for coro in plugin_manager.shutdown_all():
            await coro
    except Exception as e:
        log.warning("Plugin shutdown failed: %s", e)
    await download_manager.stop()
    await track_registry.stop()
    await close_read_db()
    pro_install.finish_restart()

app = FastAPI(title="SonaFlow", version=settings.app_version, lifespan=lifespan)


# Selective GZip: skip media/file routes to keep sendfile + zero-CPU streaming.
class SelectiveGZipMiddleware:
    def __init__(self, app, minimum_size: int = 512):
        self._gzip = GZipMiddleware(app, minimum_size=minimum_size)
        self._app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http" and _should_skip_gzip(scope.get("path", "")):
            await self._app(scope, receive, send)
            return
        await self._gzip(scope, receive, send)


# Added first so it sits inside gzip and hashes the uncompressed JSON body.
from json_etag import JsonETagMiddleware
from audio_activity import AudioActivityMiddleware
app.add_middleware(JsonETagMiddleware)
app.add_middleware(SelectiveGZipMiddleware, minimum_size=512)


# Transparently decompress request bodies sent with Content-Encoding: gzip, so
# any JSON POST/PATCH endpoint (batch id lists, etc.) can accept a client-side
# gzipped body without decompressing manually — Starlette/FastAPI don't do this
# for incoming requests (GZipMiddleware only covers responses).
# /api/user/storage and /api/user/device-storage handle their own request/
# response compression directly (see user_storage.py) and are skipped here to
# avoid double-decompressing.
# Public paths reach this middleware unauthenticated, so inflation is bounded:
# a small gzip bomb must end in 413, not in the container's OOM kill.
_gunzip_capped = body_limits.gunzip_capped


async def _send_json_error(send, status: int, detail: str) -> None:
    body = json.dumps({"detail": detail}).encode()
    await send({"type": "http.response.start", "status": status, "headers": [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(body)).encode()),
    ]})
    await send({"type": "http.response.body", "body": body})


class GZipRequestMiddleware:
    def __init__(self, app):
        self._app = app

    async def __call__(self, scope, receive, send):
        _p = scope.get("path", "")
        if scope.get("type") != "http" or _p in ("/api/user/storage", "/api/user/device-storage"):
            await self._app(scope, receive, send)
            return
        headers = dict(scope.get("headers") or [])
        if headers.get(b"content-encoding", b"").decode("latin-1").lower() != "gzip":
            await self._app(scope, receive, send)
            return

        body = bytearray()
        more_body = True
        while more_body:
            message = await receive()
            body += message.get("body", b"")
            if len(body) > body_limits.max_raw():
                await _send_json_error(send, 413, "Request body too large")
                return
            more_body = message.get("more_body", False)
        try:
            body = await asyncio.to_thread(_gunzip_capped, bytes(body))
        except ValueError:
            await _send_json_error(send, 413, "Decompressed request body too large")
            return
        except Exception:
            body = bytes(body)  # let the route's JSON parsing fail with a clean 400

        sent = False

        async def receive_wrapper():
            nonlocal sent
            if sent:
                return {"type": "http.disconnect"}
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}

        await self._app(scope, receive_wrapper, send)


app.add_middleware(GZipRequestMiddleware)
app.add_middleware(AudioActivityMiddleware)

# The pack must be importable before the first import of a Pro module.
if pro_install.catch_up():
    edition.reload()
pro_pack.extend_python()

try:
    from routes.subsonic import (SubsonicAuthError, SubsonicFormPostMiddleware,
                                 SubsonicResponse, subsonic_auth_error_handler)
    app.add_middleware(SubsonicFormPostMiddleware)
    app.add_exception_handler(SubsonicAuthError, subsonic_auth_error_handler)
    _subsonic_error = SubsonicResponse.error
except ModuleNotFoundError:
    _subsonic_error = None

# ---------- Middleware ----------

@app.middleware("http")
async def auth_middleware(request: Request, call_next):
    path = request.url.path

    # CSRF Check for state-changing methods (exclude API and auth)
    if request.method in ("POST", "PUT", "DELETE", "PATCH"):
        if not path.startswith(("/rest/", "/api/", "/auth/")):
            csrf_cookie = request.cookies.get("sf_csrf")
            csrf_header = request.headers.get("X-CSRF-Token")
            if not csrf_cookie or csrf_cookie != csrf_header:
                log.warning("CSRF validation failed for %s from %s", path, get_client_ip(request))
                return JSONResponse({"detail": "CSRF validation failed"}, status_code=403)

    # Free mode (unlicensed Pro): block features that require a license.
    # Playback stays local-only — sharing, remote control and Subsonic are off
    # until activation; plugin routes gate themselves (edition.licensed).
    if edition.EDITION.get("requires_license") and not edition._license_ok():
        for _prefix, _feat in _FREE_MODE_BLOCKED:
            if path.startswith(_prefix):
                if _prefix == "/rest/" and _subsonic_error:
                    # Subsonic clients only read errors in their own envelope
                    return _subsonic_error(60, f"'{_feat}' requires an active license",
                                           request.query_params.get("f", "xml"))
                return JSONResponse(
                    {"detail": f"'{_feat}' requires an active license"}, status_code=402
                )

    if _is_public(path):
        return await call_next(request)

    token = request.cookies.get("sf_session")
    user: Optional[AuthUser] = None

    if token:
        # Fast path: in-memory session cache
        cached = _session_cache.get(token)
        now_mono = time.monotonic()
        if cached and now_mono - cached[1] < _SESSION_CACHE_TTL_SEC:
            user = cached[0]

        if not user:
            # Slow path: SQLite lookup + cache it
            async with aiosqlite.connect(str(settings.database_path)) as db:
                db.row_factory = aiosqlite.Row
                await db.execute("PRAGMA foreign_keys=ON")
                await db.execute("PRAGMA busy_timeout=5000")
                user = await get_session_user(token, db)
                if user:
                    _session_cache[token] = (user, now_mono)
                    last_touch = _session_touch_last.get(token, 0.0)
                    if (now_mono - last_touch) >= _SESSION_TOUCH_INTERVAL_SEC:
                        await touch_session(
                            token,
                            db,
                            ip=get_client_ip(request),
                            user_agent=request.headers.get("user-agent", ""),
                        )
                        _session_touch_last[token] = now_mono

    if not user:
        if path in _REDIRECT_ON_NO_AUTH:
            return RedirectResponse("/login")
        return JSONResponse({"detail": "Unauthorized"}, status_code=401)

    request.state.user = user
    if edition.is_demo():
        import demo_access  # demo builds only; other editions never reach this line
        ended = await demo_access.gate(token, bool(user.is_admin), request.headers.get("user-agent", ""))
        if ended:
            invalidate_session_cache(token)
            return JSONResponse({"detail": "demo_ended", "reason": ended}, status_code=401)
    return await call_next(request)


# Registered after auth_middleware, so it wraps it and also stamps 401/403 responses.
_SECURITY_HEADERS = {
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
}


@app.middleware("http")
async def demo_guard(request: Request, call_next):
    # The demo shows these features but its server never serves them.
    if edition.demo_refused(request.method, request.url.path):
        return JSONResponse({"error": "demo", "detail": "Not available in the demo"}, status_code=403)
    if edition.is_demo() and request.method in ("POST", "PUT", "PATCH", "DELETE"):
        # A body is read whole by the route: refuse a big or unsized one before it is.
        size = request.headers.get("content-length")
        if size is None and request.headers.get("transfer-encoding"):
            return JSONResponse({"detail": "Length required"}, status_code=411)
        if size and (not size.isdigit() or int(size) > body_limits.DEMO_MAX_RAW_BYTES):
            return JSONResponse({"detail": "Request body too large"}, status_code=413)
    # Keyed by session: forwarded-IP headers come from the client and rotate freely.
    # A made-up cookie passes here and is then refused by auth, at no cost.
    client = request.cookies.get("sf_session") or get_client_ip(request)
    if edition.demo_rate_limited(request.url.path, client):
        return JSONResponse({"detail": "Too many requests"}, status_code=429, headers={"Retry-After": "60"})
    return await call_next(request)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    for name, value in _SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)
    return response

# ---------- Routers ----------

_routers_in, _routers_skipped = 0, []
for _mod_name in _ROUTE_MODULES:
    try:
        _mod = importlib.import_module(_mod_name)
    except ModuleNotFoundError:
        _routers_skipped.append(_mod_name)
        continue
    app.include_router(_mod.router)
    _routers_in += 1
log.info("Routers: %d included, skipped=%s", _routers_in, _routers_skipped)

# ---------- WebSocket ----------

def _ws_origin_ok(websocket: WebSocket) -> bool:
    """Same-origin gate: WebSockets bypass CORS, so a cross-site page could
    otherwise ride the session cookie. No Origin = non-browser client."""
    origin = websocket.headers.get("origin")
    if not origin:
        return True
    try:
        netloc = urlparse(origin).netloc.lower()
    except ValueError:
        return False
    if not netloc:
        return False
    allowed = {
        (websocket.headers.get("host") or "").lower(),
        (websocket.headers.get("x-forwarded-host") or "").lower(),
    }
    return netloc in allowed


@app.websocket("/api/ws")
async def ws(websocket: WebSocket) -> None:
    # HTTP auth middleware does not run for WebSockets — authenticate here.
    if not _ws_origin_ok(websocket):
        await websocket.close(code=1008)
        return
    user, token = await _ws_dev_resolve_user(websocket)
    if user and edition.is_demo():
        import demo_access  # demo builds only
        if await demo_access.gate(token, bool(user.is_admin), websocket.headers.get("user-agent", "")):
            user = None
    if not user:
        await websocket.close(code=1008)
        return
    await websocket.accept()
    queue = download_manager.subscribe(user.id)
    try:
        for t in download_manager.tasks_of(user.id):
            if t.status in ("queued", "downloading", "tagging"):
                await websocket.send_json(t.model_dump())
        while True:
            try:
                payload = await asyncio.wait_for(queue.get(), timeout=30.0)
            except asyncio.TimeoutError:
                await websocket.send_json({"type": "ping"})
                continue
            await websocket.send_json(payload)
    except WebSocketDisconnect:
        pass
    except Exception as e:
        log.warning("WS error: %s", e)
    finally:
        download_manager.unsubscribe(queue)


# ---------- WebSocket: Device Remote Control ----------

_WS_DEV_RATE_CMD = 60          # ≤60 commands/sec (live ui_* stream: typing + scroll)
_WS_DEV_RATE_STATE = 200       # ≤200 state-frames/sec
_WS_DEV_RATE_SYNC = 30         # ≤30 clock/anchor frames/sec (1 Hz anchor + probe burst)
_WS_DEV_HEARTBEAT_SEC = 25.0
_WS_DEV_DEAD_SEC = 65.0        # no frame (not even a pong) for this long: the peer is gone
_WS_DEV_FLOOD = 10             # over the limit commands are refused, over limit × this the socket closes
_WS_DEV_CAPS = ("play", "control", "sync")

# Monotonic shared clock for audio sync. NOT time.time(): an NTP step on the
# server would jerk every follower mid-track. Only the scale is shared, the
# absolute value never matters.
_T0_WALL = time.time()
_T0_MONO = time.monotonic()


def _server_clock_ms() -> float:
    return (_T0_WALL + (time.monotonic() - _T0_MONO)) * 1000.0


async def _ws_dev_resolve_user(websocket: WebSocket) -> tuple[Optional[AuthUser], Optional[str]]:
    """Extract user + token from sf_session cookie. Return None if unauthenticated."""
    token = websocket.cookies.get("sf_session")
    if not token:
        return None, None
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        await db.execute("PRAGMA foreign_keys=ON")
        user = await get_session_user(token, db)
    return user, token


@app.websocket("/api/ws/devices")
async def ws_devices(websocket: WebSocket) -> None:
    if not _ws_origin_ok(websocket) or edition.demo_refused("GET", "/api/ws/devices"):
        await websocket.close(code=1008)
        return
    user, token = await _ws_dev_resolve_user(websocket)
    if not user or not token:
        await websocket.close(code=1008)
        return

    await websocket.accept()
    user_agent = websocket.headers.get("user-agent", "")
    kind_guess = detect_kind(user_agent)

    # Seed caps from DB so a reconnect doesn't degrade the device to
    # ["control"] until hello arrives.
    stored_caps: list[str] = []
    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            async with db.execute("SELECT caps FROM sessions WHERE token = ?", (token,)) as cur:
                row = await cur.fetchone()
        parsed = json.loads(row[0]) if row and row[0] else []
        if isinstance(parsed, list):
            stored_caps = [c for c in parsed if c in _WS_DEV_CAPS]
    except Exception:
        stored_caps = []

    info = DeviceInfo(token=token, device_kind=kind_guess, caps=stored_caps or ["control"])
    first_tab = not device_bus.is_online(user.id, token)
    tab = (websocket.query_params.get("tab") or "")[:32]
    q = device_bus.register(user.id, token, info, tab)
    try:
        await _ws_dev_serve(websocket, user, token, q, kind_guess, first_tab)
    finally:
        was_active = device_bus.is_active(user.id, token, q)
        if device_bus.unregister(user.id, token, queue=q):
            device_bus.broadcast_user(user.id, {"type": "device_offline", "token_short": token[:16]})
        elif was_active:
            device_bus.broadcast_user(user.id, {"type": "target_ready", "token_short": token[:16]},
                                      exclude_token=token)


async def _ws_dev_serve(websocket: WebSocket, user: AuthUser, token: str, q: asyncio.Queue,
                        kind_guess: str, first_tab: bool) -> None:
    # Authoritative self-identification: the client uses this to find its own
    # row in device_list broadcasts (which carry no is_self marker).
    try:
        await websocket.send_json({"type": "welcome", "token_short": token[:16]})
    except Exception:
        return

    # Broadcast initial presence event
    if first_tab:
        device_bus.broadcast_user(user.id, {
            "type": "device_online",
            "token_short": token[:16],
        }, exclude_token=token)
    elif device_bus.is_active(user.id, token, q):
        device_bus.broadcast_user(user.id, {
            "type": "target_ready",
            "token_short": token[:16],
        }, exclude_token=token)

    # Send initial device list
    try:
        devices = await device_bus.list_devices(user.id, current_token=token)
        await websocket.send_json({"type": "device_list", "devices": devices})
    except Exception as e:
        log.warning("ws_devices: initial list failed: %s", e)
        return

    # Update last_online_at in DB
    try:
        async with aiosqlite.connect(str(settings.database_path)) as db:
            await db.execute(
                "UPDATE sessions SET last_online_at = CURRENT_TIMESTAMP WHERE token = ?",
                (token,),
            )
            await db.commit()
    except Exception:
        pass

    rate_window_t = time.monotonic()
    rate_cmd_count = 0
    rate_state_count = 0
    rate_sync_count = 0
    last_rx = time.monotonic()
    stop = asyncio.Event()

    async def writer() -> None:
        """Forward messages from bus queue → websocket client."""
        next_ping = time.monotonic() + _WS_DEV_HEARTBEAT_SEC
        try:
            while not stop.is_set():
                now = time.monotonic()
                if now - last_rx > _WS_DEV_DEAD_SEC:
                    stop.set()
                    return
                if now >= next_ping:
                    next_ping = now + _WS_DEV_HEARTBEAT_SEC
                    await websocket.send_json({"type": "ping"})
                try:
                    msg = await asyncio.wait_for(q.get(), timeout=max(0.05, next_ping - now))
                except asyncio.TimeoutError:
                    continue
                if msg.get("type") == "_kick":
                    await websocket.close(code=1000)
                    stop.set()
                    return
                await websocket.send_json(msg)
        except WebSocketDisconnect:
            stop.set()
        except Exception:
            stop.set()

    async def reader() -> None:
        """Receive messages from client and route via bus."""
        nonlocal rate_window_t, rate_cmd_count, rate_state_count, rate_sync_count, last_rx
        try:
            while not stop.is_set():
                msg = await websocket.receive_json()
                last_rx = time.monotonic()
                if not isinstance(msg, dict):
                    continue
                mtype = msg.get("type")

                # Free mode: device list/presence stay, remote-control routing is Pro.
                # time_req stays out of the gate — a clock probe routes nothing.
                if mtype in ("command", "take_control", "release_control", "request_state", "target_ready",
                             "sync_anchor", "sync_ctl") \
                        and edition.EDITION.get("requires_license") and not edition._license_ok():
                    continue

                # Rate-limit per second
                now = time.monotonic()
                if now - rate_window_t >= 1.0:
                    rate_window_t = now
                    rate_cmd_count = 0
                    rate_state_count = 0
                    rate_sync_count = 0

                if mtype == "hello":
                    device_name = str(msg.get("device_name") or "").strip()[:64] or None
                    device_kind = str(msg.get("device_kind") or kind_guess)[:16]
                    device_id = str(msg.get("device_id") or "").strip()[:64] or None
                    caps = msg.get("caps")
                    caps = [c for c in caps if c in _WS_DEV_CAPS] if isinstance(caps, list) else []
                    caps = caps or ["control"]
                    device_bus.update_info(user.id, token,
                                           device_name=device_name,
                                           device_kind=device_kind,
                                           caps=caps)
                    # Persist to DB. Retain duplicate device_ids as multiple sessions
                    # per device are allowed. Visual deduplication handled in list_devices.
                    try:
                        async with aiosqlite.connect(str(settings.database_path)) as db:
                            await db.execute(
                                "UPDATE sessions SET device_name = COALESCE(?, device_name), "
                                "       device_kind = ?, device_id = COALESCE(?, device_id), "
                                "       caps = ? "
                                "WHERE token = ?",
                                (device_name, device_kind, device_id, json.dumps(caps), token),
                            )
                            await db.commit()
                    except Exception:
                        pass
                    # Broadcast updated list to all user sessions
                    devices_after = await device_bus.list_devices(user.id, current_token=None)
                    device_bus.broadcast_user(user.id, {
                        "type": "device_list", "devices": devices_after,
                    })

                elif mtype == "pong":
                    pass

                elif mtype == "active":
                    # Playback started in this tab: commands go here from now on
                    if device_bus.set_active(user.id, token, q):
                        device_bus.broadcast_user(user.id, {
                            "type": "target_ready", "token_short": token[:16],
                        }, exclude_token=token)

                elif mtype == "target_ready":
                    if device_bus.is_active(user.id, token, q):
                        device_bus.broadcast_user(user.id, {
                            "type": "target_ready", "token_short": token[:16],
                        }, exclude_token=token)

                elif mtype == "state":
                    rate_state_count += 1
                    if rate_state_count > _WS_DEV_RATE_STATE:
                        log.warning("ws_devices: state rate-limit hit user=%s", user.id)
                        await websocket.close(code=1008)
                        stop.set()
                        return
                    if not device_bus.is_active(user.id, token, q):
                        continue
                    # Broadcast state to ALL user sessions except sender
                    payload = {
                        "type": "state",
                        "from_token": token[:16],
                        "v": msg.get("v"),
                        "snapshot": msg.get("snapshot"),
                        "delta": msg.get("delta"),
                    }
                    device_bus.broadcast_user(user.id, payload, exclude_token=token)

                elif mtype == "command":
                    rate_cmd_count += 1
                    if rate_cmd_count > _WS_DEV_RATE_CMD:
                        if rate_cmd_count == _WS_DEV_RATE_CMD + 1:
                            log.warning("ws_devices: cmd rate-limit hit user=%s", user.id)
                        if rate_cmd_count > _WS_DEV_RATE_CMD * _WS_DEV_FLOOD:
                            await websocket.close(code=1008)
                            stop.set()
                            return
                        await websocket.send_json({
                            "type": "ack",
                            "cmd_id": msg.get("cmd_id"),
                            "ok": False,
                            "error": "rate_limited",
                        })
                        continue
                    target_short = (msg.get("target_token") or "")[:16]
                    if not target_short:
                        continue
                    full_target = device_bus.resolve_full_token(user.id, target_short)
                    if not full_target:
                        await websocket.send_json({
                            "type": "ack",
                            "cmd_id": msg.get("cmd_id"),
                            "ok": False,
                            "error": "target_offline",
                        })
                        continue
                    routed = device_bus.route_to_token(user.id, full_target, {
                        "type": "command",
                        "from_token": token[:16],
                        "action": msg.get("action"),
                        "payload": msg.get("payload"),
                        "cmd_id": msg.get("cmd_id"),
                    })
                    if not routed:
                        await websocket.send_json({
                            "type": "ack",
                            "cmd_id": msg.get("cmd_id"),
                            "ok": False,
                            "error": "queue_full",
                        })

                elif mtype == "ack":
                    # Forward target ack to controlling session
                    to_short = (msg.get("to_token") or "")[:16]
                    if to_short:
                        full_to = device_bus.resolve_full_token(user.id, to_short)
                        if full_to:
                            device_bus.route_to_tabs(user.id, full_to, {
                                "type": "ack",
                                "cmd_id": msg.get("cmd_id"),
                                "ok": msg.get("ok", True),
                                "error": msg.get("error"),
                                "from_token": token[:16],
                            })

                elif mtype == "take_control":
                    target_short = (msg.get("target_token") or "")[:16]
                    full_target = device_bus.resolve_full_token(user.id, target_short)
                    if full_target:
                        device_bus.route_to_token(user.id, full_target, {
                            "type": "controller_attached",
                            "controller_token": token[:16],
                        })

                elif mtype == "release_control":
                    target_short = (msg.get("target_token") or "")[:16]
                    full_target = device_bus.resolve_full_token(user.id, target_short)
                    if full_target:
                        device_bus.route_to_token(user.id, full_target, {
                            "type": "controller_detached",
                            "controller_token": token[:16],
                        })

                elif mtype == "request_state":
                    target_short = (msg.get("target_token") or "")[:16]
                    full_target = device_bus.resolve_full_token(user.id, target_short)
                    if full_target:
                        device_bus.route_to_token(user.id, full_target, {
                            "type": "request_state",
                            "from_token": token[:16],
                        })

                elif mtype == "time_req":
                    rate_sync_count += 1
                    if rate_sync_count > _WS_DEV_RATE_SYNC:
                        continue
                    t0 = msg.get("t0")
                    if not isinstance(t0, (int, float)) or isinstance(t0, bool):
                        continue
                    # Answered inline, never through the bus queue: that queue is a
                    # shared FIFO behind the writer task, and a state broadcast sitting
                    # ahead adds exactly the jitter this probe exists to measure.
                    await websocket.send_json({
                        "type": "time_res",
                        "id": msg.get("id"),
                        "t0": t0,
                        "t1": _server_clock_ms(),
                    })

                elif mtype in ("sync_anchor", "sync_ctl"):
                    rate_sync_count += 1
                    if rate_sync_count > _WS_DEV_RATE_SYNC:
                        # Drop the frame, do NOT close(1008) like the cmd/state paths:
                        # killing the bus over a sync burst takes remote control down
                        # with it, which is a far worse trade than a lost anchor.
                        if rate_sync_count == _WS_DEV_RATE_SYNC + 1:
                            log.warning("ws_devices: sync rate-limit hit user=%s", user.id)
                        continue
                    if mtype == "sync_anchor":
                        payload = {
                            "type": "sync_anchor",
                            "from_token": token[:16],
                            "seq": msg.get("seq"),
                            "epoch": msg.get("epoch"),
                            "trackKey": msg.get("trackKey"),
                            "trackRef": msg.get("trackRef"),
                            "mediaTime": msg.get("mediaTime"),
                            "atClock": msg.get("atClock"),
                            "rate": msg.get("rate"),
                            "paused": msg.get("paused"),
                            "dur": msg.get("dur"),
                            "outLat": msg.get("outLat"),
                        }
                    else:
                        payload = {
                            "type": "sync_ctl",
                            "from_token": token[:16],
                            "op": msg.get("op"),
                            "payload": msg.get("payload"),
                        }
                    target_short = (msg.get("target_token") or "")[:16]
                    if target_short:
                        full_target = device_bus.resolve_full_token(user.id, target_short)
                        if full_target:
                            device_bus.route_to_token(user.id, full_target, payload)
                    else:
                        device_bus.broadcast_user(user.id, payload, exclude_token=token)
        except WebSocketDisconnect:
            stop.set()
        except Exception as e:
            log.warning("ws_devices reader error: %s", e)
            stop.set()

    # Whichever side ends first ends the other: a writer left waiting kept the device online
    tasks = [asyncio.create_task(writer()), asyncio.create_task(reader())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


# ---------- Static (SPA) ----------

STATIC_DIR = Path(__file__).parent / "static"
class CachedStaticFiles(StaticFiles):
    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        scope = kwargs.get("scope")
        if scope is None and len(args) > 2:
            scope = args[2]
        query_string = ""
        path = ""
        if scope:
            query_string = scope.get("query_string", b"").decode("utf-8")
            path = scope.get("path", "")
        ext = path.split(".")[-1].lower() if "." in path else ""
        if "v=" in query_string or ext in ("woff", "woff2", "png", "jpg", "jpeg", "webp", "ico", "svg"):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        else:
            response.headers["Cache-Control"] = "no-cache"
        return response

@app.get("/static/js/burger-menu.js", include_in_schema=False)
async def burger_menu_js() -> HTMLResponse:
    return HTMLResponse(_burger_menu_js(), media_type="application/javascript", headers={"Cache-Control": "no-cache"})

_static_app = CachedStaticFiles(directory=STATIC_DIR)
if pro_pack.static_dir():
    _static_app.all_directories.insert(0, str(pro_pack.static_dir()))
app.mount("/static", _static_app, name="static")

def _build_version() -> str:
    # Frozen per process from settings.build_id (git SHA baked at build time),
    # so backend build / SW VERSION / injected browser build all agree and stay
    # stable across requests. See config._resolve_build_id for the fallback chain.
    ver = f"{settings.app_version}.{settings.build_id}"
    return f"{ver}.p{pro_pack.tag()}" if pro_pack.tag() else ver

app.state.build_version = _build_version

# SW precache list is generated from the filesystem, so edition builds that
# delete files stay correct; add/delete auto-busts the SW cache when build_id changes.
_SHELL_EXCLUDE = {"sw.js", "index.html", "login.html", "pair.html"}
# Developer-only pages are served but never precached: they are not part of the app.
_SHELL_EXCLUDE_DIRS = ("dev/",)
_SHELL_EXTS = {".js", ".css", ".html", ".webmanifest", ".webp", ".png", ".ico", ".svg",
               ".wasm"}
_shell_cache: Optional[tuple[str, str, str]] = None


def _burger_menu_js() -> str:
    content = (STATIC_DIR / "js" / "burger-menu.js").read_text(encoding="utf-8")
    return content.replace('"0.0.0"', f'"{settings.app_version}"')


def _served_bytes(path: Path, rel: str) -> bytes:
    # Exactly what /static/<rel> sends: the one file the server rewrites is hashed rewritten.
    if rel == "js/burger-menu.js":
        return _burger_menu_js().encode("utf-8")
    return path.read_bytes()


def _app_shell(ver: str) -> tuple[str, str]:
    """(url list, hashes in the same order) as JSON. The service worker re-downloads on an
    update only the files whose hash changed; the rest it copies from the old cache."""
    global _shell_cache
    if _shell_cache and _shell_cache[0] == ver:
        return _shell_cache[1], _shell_cache[2]
    urls: dict[str, str] = {}
    served: dict[str, Path] = {}
    # The same order the static mount answers in: a Pro pack's file wins over the core's.
    for folder in (STATIC_DIR, pro_pack.static_dir()):
        if folder:
            served.update({p.relative_to(folder).as_posix(): p for p in folder.rglob("*") if p.is_file()})
    for rel, p in sorted(served.items()):
        if rel in _SHELL_EXCLUDE or p.suffix.lower() not in _SHELL_EXTS:
            continue
        if rel.startswith(_SHELL_EXCLUDE_DIRS):
            continue
        try:
            digest = hashlib.blake2b(_served_bytes(p, rel), digest_size=8).hexdigest()
        except OSError:
            continue  # unreadable: left out of the list, as if it were not there
        urls[f"/static/{rel}"] = digest
    shell = json.dumps(sorted(urls), separators=(",", ":"))
    hashes = json.dumps([urls[u] for u in sorted(urls)], separators=(",", ":"))
    _shell_cache = (ver, shell, hashes)
    return shell, hashes


def _app_shell_json(ver: str) -> str:
    return _app_shell(ver)[0]

_STATIC_ASSETS = [
    '/manifest.json',
    '/sw.js',
    '/static/css/app.css',
    '/static/js/app.js',
    '/static/js/i18n-boot.js',
    '/static/js/charts-ui.js',
    '/static/js/hls.min.js',
    '/static/js/player/media.js',
    '/static/js/player/session.js',
    '/static/js/player/source-resolver.js',
]

def _inject_version(html: str, ver: str) -> str:
    for asset in _STATIC_ASSETS:
        html = html.replace(f'"{asset}"', f'"{asset}?v={ver}"')
    return html

@app.get("/login", include_in_schema=False)
async def login_page():
    if edition.is_demo():
        # Marked before the first paint: the demo shows its mailed-link form, never a password form.
        page = (STATIC_DIR / "login.html").read_text(encoding="utf-8").replace(
            "<html", '<html class="sf-demo"', 1)
        return HTMLResponse(page, headers={"Cache-Control": "no-cache"})
    return FileResponse(STATIC_DIR / "login.html")

@app.get("/pair", include_in_schema=False)
async def pair_page() -> FileResponse:
    # QR-approve page opened by the phone camera; checks auth client-side.
    return FileResponse(STATIC_DIR / "pair.html",
                        headers={"Cache-Control": "no-cache"})

@app.get("/admin", include_in_schema=False)
async def admin_page() -> RedirectResponse:
    return RedirectResponse("/#/admin")

@app.get("/sw.js", include_in_schema=False)
async def service_worker() -> HTMLResponse:
    if not edition.feature("pwa"):
        return HTMLResponse("Not found", status_code=404)
    sw_path = STATIC_DIR / "sw.js"
    content = sw_path.read_text(encoding="utf-8")
    import re
    ver = _build_version()
    # Whitespace-tolerant and punctuation-agnostic: esbuild minifies the source
    # to `const VERSION="..."` and merges declarations (trailing comma, not `;`),
    # so a fixed-spacing pattern silently failed and shipped the raw literal.
    content, n_ver = re.subn(r'const\s+VERSION\s*=\s*"[^"]*"',
                             f'const VERSION = "sf-pwa-{ver}"', content, count=1)
    shell, hashes = _app_shell(ver)
    content, n_shell = re.subn(r'self\.__SF_SHELL__\s*=\s*\[\s*\]',
                               lambda _m: f'self.__SF_SHELL__ = {shell}', content, count=1)
    # No hashes (older sw.js) just means every file is fetched on an update.
    content = re.sub(r'self\.__SF_HASHES__\s*=\s*\[\s*\]',
                     lambda _m: f'self.__SF_HASHES__ = {hashes}', content, count=1)
    if not n_ver or not n_shell:
        log.warning("sw.js token injection failed (ver=%s shell=%s) — build id not applied", n_ver, n_shell)
    return HTMLResponse(content, media_type="application/javascript", headers={"Cache-Control": "no-cache"})


@app.get("/api/edition", include_in_schema=False)
async def get_edition() -> JSONResponse:
    # Public (the login page needs the feature flags). The licence block carries
    # the buyer's email and key prefix, so it never goes out unauthenticated —
    # the boot payload in index.html keeps it, and that needs a session.
    payload = {k: v for k, v in edition.client_payload().items() if k != "license"}
    return JSONResponse(payload)


@app.get("/api/version", include_in_schema=False)
async def get_version() -> JSONResponse:
    # Live backend version. no-store so the browser never shows a cached value —
    # the whole point is to compare against the cached PWA/tab versions.
    return JSONResponse(
        {"app_version": settings.app_version, "build": _build_version()},
        headers={
            "Cache-Control": "no-store, max-age=0, must-revalidate",
            "Pragma": "no-cache",
        },
    )


@app.get("/static/site.webmanifest", include_in_schema=False)
@app.get("/manifest.json", include_in_schema=False)
async def get_manifest():
    if not edition.feature("pwa"):
        return HTMLResponse("Not found", status_code=404)
    return FileResponse(
        STATIC_DIR / "site.webmanifest",
        media_type="application/manifest+json",
        headers={
            "Cache-Control": "no-store, max-age=0, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


@app.get("/favicon.ico", include_in_schema=False)
async def favicon() -> FileResponse:
    return FileResponse(STATIC_DIR / "img" / "favicon.ico", media_type="image/x-icon",
                        headers={"Cache-Control": "public, max-age=86400"})


@app.get("/")
async def root() -> HTMLResponse:
    html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    # Domain -> provider maps for client-side playback detection and CORS routing
    cdn_map: dict[str, str] = {}
    cors_domains: list[str] = []
    for p in registry.get_all_raw():
        for d in (*getattr(p, "cors_proxy_domains", []), *getattr(p, "direct_url_domains", []), *getattr(p, "url_domains", [])):
            cdn_map.setdefault(d, p.name)
        cors_domains.extend(getattr(p, "cors_proxy_domains", []))
    link_params = list(dict.fromkeys(k for p in registry.get_all_raw() for k in getattr(p, "url_id_params", [])))
    boot = (
        f'<head><script>window.APP_VERSION = "{settings.app_version}";'
        f'window.APP_BUILD = "{_build_version()}";'
        f'window.SF_EDITION = {json.dumps(edition.client_payload(), separators=(",", ":"))};'
        f'window.SF_PROVIDER_CDN = {json.dumps(cdn_map, separators=(",", ":"))};'
        f'window.SF_LINK_PARAMS = {json.dumps(link_params, separators=(",", ":"))};'
        f'window.SF_CORS_DOMAINS = {json.dumps(sorted(set(cors_domains)), separators=(",", ":"))};</script>'
    )
    html = html.replace("<head>", boot, 1)
    # The header tabs are the one gated thing visible at first paint, so they are
    # decided in the markup rather than by a script: CSS hides what this lists.
    caps = edition.client_payload().get("capabilities", {})
    off = [name for name in ("search", "charts") if not caps.get(name)]
    if not edition.feature("charts_ui") and "charts" not in off:
        off.append("charts")
    if off:
        html = html.replace('<html lang="en">', f'<html lang="en" data-sf-off="{" ".join(off)}">', 1)
    if not edition.feature("pwa"):
        html = html.replace('<link rel="manifest" href="/manifest.json">', "", 1)
    if not edition.feature("charts_ui"):
        html = html.replace('<script type="module" src="/static/js/charts-ui.js"></script>', "", 1)
    html = _inject_version(html, _build_version())
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})
