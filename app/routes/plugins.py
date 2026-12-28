from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse

import edition
import plugin_manager
import dep_installer
from auth import AuthUser, require_admin, require_user
from providers import registry

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/extensions", tags=["extensions"])

_MAX_ZIP = 20 * 1024 * 1024  # 20 MB

_MIME = {
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webp": "image/webp",
}


def _guard() -> None:
    # Extensions are a licensed feature; free mode returns 402 so the client
    # can show the Pro upsell instead of a raw error.
    if not edition.feature("plugins"):
        raise HTTPException(402, "plugins_locked")


def _refresh_registry() -> None:
    tc = registry.get("top_charts")
    before = len(getattr(tc, "_sources", [])) if tc else -1
    registry.rediscover()
    plugin_manager.register_provider_routers(registry.get_all_raw())
    tc2 = registry.get("top_charts")
    after = len(getattr(tc2, "_sources", [])) if tc2 else -1
    log.info("plugin refresh: chart sources %s -> %s, providers now %s",
             before, after, sorted(registry._providers.keys()))


@router.get("")
@router.get("/")
async def list_extensions(user: AuthUser = Depends(require_user)) -> list[dict]:
    _guard()
    return plugin_manager.list_plugins()


@router.post("/install")
async def install_extension(
    file: UploadFile = File(...),
    user: AuthUser = Depends(require_admin),
) -> dict:
    _guard()
    data = await file.read()
    if len(data) > _MAX_ZIP:
        raise HTTPException(413, "Extension bundle too large")
    try:
        manifest = plugin_manager.install_zip(data)
    except plugin_manager.PluginError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        log.exception("extension install failed")
        raise HTTPException(500, f"install failed: {e}")
    _refresh_registry()
    # Routers declared in the manifest used to appear only after a restart:
    # the provider searched fine, its playback routes answered 404.
    plugin_manager.register_routers(manifest["id"])
    await plugin_manager.run_migrations()
    return {"ok": True, "manifest": manifest, "restart_required": plugin_manager.restart_required(manifest["id"])}


@router.delete("/{plugin_id}")
async def remove_extension(plugin_id: str, user: AuthUser = Depends(require_admin)) -> dict:
    _guard()
    try:
        plugin_manager.remove(plugin_id)
    except plugin_manager.PluginError as e:
        raise HTTPException(400, str(e))
    _refresh_registry()
    return {"ok": True, "restart_required": plugin_manager.restart_required(plugin_id)}


@router.post("/{plugin_id}/install-deps")
async def install_deps(plugin_id: str, user: AuthUser = Depends(require_admin)) -> dict:
    _guard()
    try:
        manifest = plugin_manager.read_manifest(plugin_id)
    except Exception:
        raise HTTPException(404, "Extension not found")
    pkgs = manifest.get("pip", []) or []

    async def _retry_registration() -> None:
        # Modules that import a freshly installed package can load now — and not
        # only this plugin's: dependencies are shared, so a package installed
        # here may be exactly what another plugin's routers were waiting for,
        # and that plugin gets no callback of its own.
        plugin_manager.register_paths(plugin_id)
        plugin_manager.register_routers(plugin_id)
        plugin_manager.retry_failed_routers()
        _refresh_registry()
        await plugin_manager.run_migrations()

    return dep_installer.start(f"ext:{plugin_id}", pkgs, on_done=_retry_registration)


def _dist_name(spec: str) -> str:
    import re
    return re.split(r"[<>=!~;\[ ]", spec.strip(), 1)[0]


@router.get("/{plugin_id}/deps-check")
async def deps_check(plugin_id: str, user: AuthUser = Depends(require_admin)) -> dict:
    """Installed vs latest on PyPI, for the plugin's declared packages.

    The only place that talks to PyPI, and only when an admin asks: nothing here
    runs on a timer or at boot.
    """
    _guard()
    try:
        manifest = plugin_manager.read_manifest(plugin_id)
    except Exception:
        raise HTTPException(404, "Extension not found")

    import asyncio
    from importlib import metadata
    import httpx

    names = [_dist_name(p) for p in (manifest.get("pip", []) or [])]
    if not names:
        return {"ok": True, "packages": []}

    def installed(name: str) -> str:
        try:
            return metadata.version(name)
        except Exception:
            return ""

    async def latest(client: httpx.AsyncClient, name: str) -> str:
        try:
            r = await client.get(f"https://pypi.org/pypi/{name}/json", timeout=10.0)
            if r.status_code != 200:
                return ""
            return str(r.json().get("info", {}).get("version", ""))
        except Exception as e:
            log.debug("pypi check for %s failed: %s", name, e)
            return ""

    async with httpx.AsyncClient(follow_redirects=True) as client:
        latests = await asyncio.gather(*[latest(client, n) for n in names])

    packages = []
    for name, newest in zip(names, latests):
        have = installed(name)
        packages.append({
            "name": name,
            "installed": have,
            "latest": newest,
            "update": bool(have and newest and have != newest),
        })
    return {"ok": True, "packages": packages}


@router.get("/{plugin_id}/deps-status")
async def deps_status(plugin_id: str, user: AuthUser = Depends(require_user)) -> dict:
    _guard()
    return dep_installer.status(f"ext:{plugin_id}")


@router.post("/{plugin_id}/stop-deps")
async def stop_deps(plugin_id: str, user: AuthUser = Depends(require_admin)) -> dict:
    _guard()
    return dep_installer.stop(f"ext:{plugin_id}")


@router.get("/{plugin_id}/static/{path:path}")
async def extension_static(plugin_id: str, path: str, user: AuthUser = Depends(require_user)):
    _guard()
    f = plugin_manager.static_file(plugin_id, path)
    if not f:
        raise HTTPException(404, "Not found")
    media = _MIME.get(f.suffix.lower(), "application/octet-stream")
    return FileResponse(f, media_type=media, headers={"Cache-Control": "no-cache"})
