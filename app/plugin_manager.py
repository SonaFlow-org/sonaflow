"""Extension (plugin) manager.

A plugin is a zip bundle installed under data/plugins/<id>/:

    manifest.json        {id, name, version, api, min_app?, pip[], capabilities[], client_entry?}
    server/*.py          BaseProvider subclasses (importable as providers.<module>)
    charts/*.py          _ChartSource subclasses (optional)
    static/*.js          client code; client_entry is the dynamic-import entry
    i18n/*.json          translation dicts (optional)

Discovery: each plugin's server/ dir is appended to providers.__path__ and
charts/ to providers.charts.__path__, so the existing registry.discover()
picks up plugin providers with no special-casing. Plugins run arbitrary code
with server privileges — install is admin-only and at the owner's risk.
"""
from __future__ import annotations

import io
import json
import logging
import sys
import re
import shutil
import zipfile
from pathlib import Path
from typing import Any

from config import settings

log = logging.getLogger(__name__)

_ID_RE = re.compile(r"^[a-z0-9_]{2,40}$")
# README.md is generated into every bundle (pack_providers.py) and shipped as
# the plugin's own page; without it here the installer rejects its own zips.
_ALLOWED_TOP = {"manifest.json", "README.md", "server", "charts", "shared", "lib", "static", "i18n"}

# Set by main.py so plugins can register FastAPI routers at runtime.
_app = None

# A plugin's routers are registered right after its bundle lands — before its
# pip deps exist, so a router module that imports one of them fails there by
# construction. Remember both sides: what is already on the app (never include
# a router twice) and what failed and why (so it can be retried and reported).
_registered_routers: set[tuple[str, str]] = set()
_router_errors: dict[str, str] = {}


def set_app(app) -> None:
    global _app
    _app = app
_MANIFEST = "manifest.json"
_CACHE_DIR_RE = re.compile(r"^[a-z0-9_]{2,40}$")


class PluginError(Exception):
    pass


def plugins_dir() -> Path:
    """Where admin-installed plugins live (writable)."""
    d = settings.plugins_dir
    d.mkdir(parents=True, exist_ok=True)
    return d


def bundled_dir() -> Path | None:
    """Plugins shipped with the build (read-only): app/bundled_plugins in an image,
    the repo's plugins-src/ in a source checkout. An installed plugin with the
    same id wins over its bundled copy."""
    import os
    env = os.environ.get("SONAFLOW_BUNDLED_PLUGINS")
    app_dir = Path(__file__).resolve().parent
    for cand in ([Path(env)] if env else []) + [app_dir / "bundled_plugins", app_dir.parent / "plugins-src"]:
        if cand.is_dir():
            return cand
    return None


_index: list[tuple[str, Path, bool]] | None = None
_services: dict[str, str] | None = None
# Plugins whose routes were already on the app when they were replaced or removed:
# FastAPI cannot take routes back, so the switch completes on the next start.
_restart_needed: set[str] = set()


def _invalidate_index() -> None:
    global _index, _services
    _index = _services = None


def restart_required(plugin_id: str) -> bool:
    return plugin_id in _restart_needed


def _is_under(path: str | Path, directory: Path) -> bool:
    try:
        Path(path).resolve().relative_to(directory.resolve())
        return True
    except (ValueError, OSError):
        return False


def _iter_plugins() -> list[tuple[str, Path, bool]]:
    """(id, dir, bundled) for every plugin, installed first, one entry per id."""
    global _index
    if _index is None:
        _index = _scan_plugins()
    return list(_index)


def _scan_plugins() -> list[tuple[str, Path, bool]]:
    out: list[tuple[str, Path, bool]] = []
    seen: set[str] = set()
    roots = [(plugins_dir(), False)]
    b = bundled_dir()
    if b is not None:
        roots.append((b, True))
    for root, bundled in roots:
        for d in sorted(root.iterdir()):
            if not d.is_dir() or not _ID_RE.match(d.name) or not (d / _MANIFEST).exists():
                continue
            if d.name in seen:
                continue
            seen.add(d.name)
            out.append((d.name, d, bundled))
    return out


def _plugin_dir(plugin_id: str) -> Path:
    for pid, d, _ in _iter_plugins():
        if pid == plugin_id:
            return d
    return plugins_dir() / plugin_id


def _roots() -> list[Path]:
    b = bundled_dir()
    return [plugins_dir()] + ([b] if b is not None else [])


def _version_tuple(v: str) -> tuple[int, ...]:
    parts = []
    for p in str(v or "0").split("."):
        m = re.match(r"\d+", p)
        parts.append(int(m.group()) if m else 0)
    return tuple(parts)


def _safe_member(name: str) -> bool:
    if not name or name.startswith("/") or name.startswith("\\"):
        return False
    p = Path(name)
    if p.is_absolute() or ".." in p.parts:
        return False
    top = p.parts[0]
    return top in _ALLOWED_TOP


def _validate_manifest(m: dict) -> None:
    if not isinstance(m, dict):
        raise PluginError("manifest.json is not an object")
    pid = m.get("id", "")
    if not _ID_RE.match(str(pid)):
        raise PluginError("manifest.id must be [a-z0-9_], 2-40 chars")
    if int(m.get("api", 0)) != 1:
        raise PluginError("unsupported plugin api version (expected 1)")
    min_app = m.get("min_app")
    if min_app and _version_tuple(min_app) > _version_tuple(settings.app_version):
        raise PluginError(f"plugin requires app >= {min_app} (have {settings.app_version})")
    if not isinstance(m.get("pip", []), list):
        raise PluginError("manifest.pip must be a list")
    for entry in m.get("cache_dirs", []) or []:
        if not isinstance(entry, dict):
            raise PluginError("manifest.cache_dirs entries must be objects")
        # A plain name, never a path: the directory is created under the app's
        # own cache root and must not be able to point anywhere else.
        if not _CACHE_DIR_RE.match(str(entry.get("dir", ""))):
            raise PluginError("manifest.cache_dirs[].dir must be [a-z0-9_], 2-40 chars")
        if not _ID_RE.match(str(entry.get("key", ""))):
            raise PluginError("manifest.cache_dirs[].key must be [a-z0-9_], 2-40 chars")


def cache_dirs() -> list[dict[str, Any]]:
    """Cache directories the installed plugins own.

    The core knows its own caches and nothing else: a plugin that writes to disk
    (a video remuxer, say) declares the directory here, and the admin card and
    the cleaner pick it up without either of them naming the feature.
    """
    from config import settings

    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for pid, d, _ in _iter_plugins():
        try:
            m = read_manifest(pid)
        except Exception:
            continue
        for entry in m.get("cache_dirs", []) or []:
            key = str(entry.get("key", ""))
            name = str(entry.get("dir", ""))
            if not _ID_RE.match(key) or not _CACHE_DIR_RE.match(name) or key in seen:
                continue
            seen.add(key)
            out.append({
                "key": key,
                "label": str(entry.get("label") or key),
                "path": settings.cache_dir / name,
                "plugin": m.get("id", d.name),
            })
    return out


def _core_module_names() -> set[str]:
    # .pyc too: STRIP_SOURCE docker builds ship bytecode without .py sources
    import providers
    core_dir = Path(providers.__file__).parent
    return {p.stem for ext in ("*.py", "*.pyc") for p in core_dir.glob(ext)
            if p.stem not in ("__init__",)}


def _existing_plugin_modules(exclude_id: str = "") -> set[str]:
    names: set[str] = set()
    for pid, d, _ in _iter_plugins():
        if pid == exclude_id:
            continue
        for sub in ("server", "charts"):
            sd = d / sub
            if sd.is_dir():
                names |= {p.stem for p in sd.glob("*.py")}
    return names


def read_manifest(plugin_id: str) -> dict:
    p = _plugin_dir(plugin_id) / _MANIFEST
    return json.loads(p.read_text(encoding="utf-8"))


def install_zip(data: bytes) -> dict:
    """Validate + extract a plugin zip; returns its manifest. Admin-only upstream."""
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise PluginError("not a valid zip file")

    names = zf.namelist()
    if _MANIFEST not in names:
        raise PluginError("manifest.json missing at zip root")
    for n in names:
        if n.endswith("/"):
            continue
        if not _safe_member(n):
            raise PluginError(f"unsafe path in zip: {n}")

    manifest = json.loads(zf.read(_MANIFEST).decode("utf-8"))
    _validate_manifest(manifest)
    pid = manifest["id"]

    # Module-name collision guard (both core and other plugins)
    incoming = {Path(n).stem for n in names if (n.startswith("server/") or n.startswith("charts/")) and n.endswith(".py")}
    clash = incoming & (_core_module_names() | _existing_plugin_modules(exclude_id=pid))
    if clash:
        raise PluginError(f"module name collision: {', '.join(sorted(clash))}")

    base = plugins_dir()
    staging = base / f".staging_{pid}"
    if staging.exists():
        shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    try:
        zf.extractall(staging)
        # Compile server + charts py so a syntax-broken plugin never activates
        import py_compile
        for sub in ("server", "charts"):
            for pyf in (staging / sub).glob("*.py") if (staging / sub).is_dir() else []:
                try:
                    py_compile.compile(str(pyf), doraise=True)
                except py_compile.PyCompileError as e:
                    raise PluginError(f"plugin code failed to compile: {e}")

        target = base / pid
        if target.exists():
            shutil.rmtree(target, ignore_errors=True)
        # A copy of this plugin may be loaded already (bundled or an older install):
        # the new one replaces it; routes already served switch on the next start.
        if any(key[0] == pid for key in _registered_routers):
            _restart_needed.add(pid)
        _unregister_paths(pid)
        staging.rename(target)
        _invalidate_index()
    finally:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)

    register_paths(pid)
    register_routers(pid)
    return manifest


def _shared_version(entry: str) -> tuple[int, ...]:
    try:
        return _version_tuple(json.loads((Path(entry).parent / _MANIFEST).read_text(encoding="utf-8"))["engine_version"])
    except (OSError, ValueError, KeyError):
        return (0,)


def _is_shared_dir(entry: str) -> bool:
    return bool(entry) and Path(entry).name == "shared" and any(_is_under(entry, r) for r in _roots())


def _order_shared_paths() -> None:
    """Newest copy wins.

    Bundles carry the packages they share (shared/) each in its own copy, and Python
    would import whichever came first. Sorted by the version in the manifest, updating
    one plugin updates the code all of them use.
    """
    shared = sorted((p for p in sys.path if _is_shared_dir(p)), key=_shared_version, reverse=True)
    sys.path[:] = [p for p in sys.path if p not in shared] + shared
    # Drop what was imported from the old order; the next call re-resolves.
    packages = {p.stem for entry in shared for p in Path(entry).iterdir()}
    for name in [n for n in sys.modules if n.partition(".")[0] in packages]:
        sys.modules.pop(name, None)
    if shared:
        log.info("Shared plugin code %s from plugin %s",
                 ".".join(map(str, _shared_version(shared[0]))), Path(shared[0]).parent.name)


def _declared_services() -> dict[str, str]:
    global _services
    if _services is None:
        found: dict[str, str] = {}
        for pid, _d, _b in _iter_plugins():
            try:
                found.update(read_manifest(pid).get("services") or {})
            except Exception as e:
                log.debug("services of %s: %s", pid, e)
        _services = found
    return _services


def service(name: str):
    """The module installed plugins bring for a point the core leaves open, or None."""
    import importlib
    module = _declared_services().get(name)
    if not module:
        return None
    try:
        return importlib.import_module(module)
    except Exception as e:
        log.error("Plugin service %s (%s) failed to load: %s", name, module, e)
        return None


def _register_service_routers() -> None:
    """Once per service: several bundles carry the same one, and replacing one of
    them needs no restart."""
    if _app is None:
        return
    for name in _declared_services():
        key = (f"service:{name}", "")
        router = getattr(service(name), "router", None)
        if router is not None and key not in _registered_routers:
            _app.include_router(router)
            _registered_routers.add(key)


def register_paths(plugin_id: str) -> None:
    """Extend core packages with this plugin's modules:
      server/     -> providers.__path__        (BaseProvider subclasses)
      charts/     -> providers.charts.__path__ (chart source subclasses)
      shared/     -> sys.path                  (packages several bundles carry)
    """
    import sys
    import providers
    import providers.charts as charts_pkg
    pdir = _plugin_dir(plugin_id)
    mapping = (
        (pdir / "server", providers.__path__),
        (pdir / "charts", charts_pkg.__path__),
    )
    for sub, path_list in mapping:
        if sub.is_dir() and str(sub) not in path_list:
            path_list.append(str(sub))
    # lib/ holds bundled top-level packages (e.g. a video-playback module)
    lib = pdir / "lib"
    if lib.is_dir() and str(lib) not in sys.path:
        sys.path.append(str(lib))
    shared = pdir / "shared"
    if shared.is_dir():
        if str(shared) not in sys.path:
            sys.path.append(str(shared))
        _order_shared_paths()


def register_provider_routers(providers) -> None:
    """Include the routers providers declare (BaseProvider.routers), once each."""
    if _app is None:
        return
    for p in providers:
        for i, router in enumerate(getattr(p, "routers", None) or []):
            key = (f"provider:{p.name}", str(i))
            if key in _registered_routers:
                continue
            try:
                _app.include_router(router)
                _registered_routers.add(key)
                log.info("Provider %s registered router #%d", p.name, i)
            except Exception as e:
                log.error("Provider %s router #%d failed: %s", p.name, i, e)


def register_routers(plugin_id: str) -> None:
    """Include FastAPI routers a plugin declares in manifest.routers.

    Each entry is "module.path:attr". Requires set_app() to have been called.
    Routes stay until a restart if the plugin is later removed (acceptable).
    """
    if _app is None:
        return
    _register_service_routers()
    try:
        manifest = read_manifest(plugin_id)
    except Exception:
        return
    import importlib
    failures: list[str] = []
    for spec in manifest.get("routers", []) or []:
        if (plugin_id, spec) in _registered_routers:
            continue
        try:
            mod_name, _, attr = spec.partition(":")
            # A previous attempt may have left a half-imported module behind.
            importlib.invalidate_caches()
            mod = importlib.import_module(mod_name)
            router = getattr(mod, attr or "router")
            _app.include_router(router)
            _registered_routers.add((plugin_id, spec))
            log.info("Plugin %s registered router %s", plugin_id, spec)
        except Exception as e:
            failures.append(f"{spec}: {e}")
            log.error("Plugin %s router %s failed: %s", plugin_id, spec, e)
    if failures:
        _router_errors[plugin_id] = "; ".join(failures)
    else:
        _router_errors.pop(plugin_id, None)


def retry_failed_routers() -> None:
    """Re-attempt every plugin whose routers never loaded.

    Deps are shared: installing them for one plugin can be exactly what another
    was missing, and that other plugin gets no callback of its own.
    """
    for plugin_id in list(_router_errors):
        register_routers(plugin_id)


async def run_migrations() -> None:
    """Let providers and installed plugins' router modules bring their own data up
    to date: any of them may define `async migrate(db)` (idempotent, cheap).
    Runs at startup and after an install; nothing here knows a plugin by name."""
    import importlib
    import sys
    import aiosqlite
    from providers import registry
    hooks: list[tuple[str, Any]] = [(getattr(p, "name", "?"), getattr(p, "migrate", None)) for p in registry.get_all_raw()]
    for pid, _d, _b in _iter_plugins():
        try:
            manifest = read_manifest(pid)
        except Exception:
            continue
        for spec in manifest.get("routers", []) or []:
            mod_name = spec.partition(":")[0]
            mod = sys.modules.get(mod_name)
            if mod is None:
                try:
                    mod = importlib.import_module(mod_name)
                except Exception:
                    continue  # its routers did not load either (missing deps)
            hooks.append((mod_name, getattr(mod, "migrate", None)))
    seen = set()
    async with aiosqlite.connect(str(settings.database_path)) as db:
        await db.execute("PRAGMA busy_timeout=30000")
        for name, hook in hooks:
            if hook is None or id(hook) in seen:
                continue
            seen.add(id(hook))
            try:
                await hook(db)
                await db.commit()
            except Exception as e:
                log.warning("migrate %s failed: %s", name, e)


def shutdown_all() -> None:
    """Let every installed plugin stop what it started.

    A plugin declares its routers; a router module may expose `shutdown()`.
    Nothing here knows a plugin by name.
    """
    import asyncio
    import importlib
    for pid, _d, _b in _iter_plugins():
        try:
            manifest = read_manifest(pid)
        except Exception:
            continue
        for spec in manifest.get("routers", []) or []:
            mod_name = spec.partition(":")[0]
            try:
                fn = getattr(importlib.import_module(mod_name), "shutdown", None)
                if fn is None:
                    continue
                res = fn()
                if asyncio.iscoroutine(res):
                    yield res
            except Exception as e:
                log.warning("Plugin %s shutdown failed: %s", pid, e)


def load_all() -> None:
    """Register every installed plugin's paths — call BEFORE registry.discover().
    Call again (or rely on register_routers) after the app is created for routers."""
    for pid, _d, bundled in _iter_plugins():
        try:
            register_paths(pid)
            log.info("Plugin %s loaded (%s)", pid, "bundled" if bundled else "installed")
        except Exception as e:
            log.error("Plugin path register failed for %s: %s", pid, e)


def register_all_routers() -> None:
    """Register routers for every installed plugin — call after set_app()."""
    for pid, _d, _b in _iter_plugins():
        try:
            register_routers(pid)
        except Exception as e:
            log.error("Plugin router register failed for %s: %s", pid, e)


def _unregister_paths(plugin_id: str) -> None:
    """Take every copy of this plugin (any root) off the package paths and sys.path,
    and forget its imported modules so the next import finds the copy that wins."""
    import providers
    import providers.charts as charts_pkg
    dirs = [r / plugin_id for r in _roots()]
    owned = lambda p: any(_is_under(p, d) for d in dirs)
    for path_list in (providers.__path__, charts_pkg.__path__):
        path_list[:] = [p for p in path_list if not owned(p)]
    sys.path[:] = [p for p in sys.path if not (p and owned(p))]
    for name, mod in list(sys.modules.items()):
        file = getattr(mod, "__file__", None)
        if file and owned(file):
            sys.modules.pop(name, None)
    # Removing the plugin whose copy was in use hands the job to the next best.
    _order_shared_paths()


def remove(plugin_id: str) -> None:
    if not _ID_RE.match(plugin_id):
        raise PluginError("bad plugin id")
    installed = plugins_dir() / plugin_id
    if not installed.exists() and any(pid == plugin_id and bundled for pid, _, bundled in _iter_plugins()):
        raise PluginError("built-in plugin: it can be replaced by installing a newer zip, not removed")
    if any(key[0] == plugin_id for key in _registered_routers):
        _restart_needed.add(plugin_id)
    _unregister_paths(plugin_id)
    # Its routes stay on the app until a restart, but a gone plugin must not be
    # retried forever, and a reinstall must be free to register again.
    _router_errors.pop(plugin_id, None)
    _registered_routers.difference_update(
        {key for key in _registered_routers if key[0] == plugin_id}
    )
    if installed.exists():
        shutil.rmtree(installed, ignore_errors=True)
    _invalidate_index()
    # Its bundled copy, if the build ships one, takes over again.
    if any(pid == plugin_id for pid, _, _ in _iter_plugins()):
        register_paths(plugin_id)
        register_routers(plugin_id)


def list_plugins() -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for _pid, d, bundled in _iter_plugins():
        try:
            m = read_manifest(d.name)
        except Exception as e:
            out.append({"id": d.name, "name": d.name, "error": f"bad manifest: {e}"})
            continue
        prov_names = [p.stem for p in (d / "server").glob("*.py")] if (d / "server").is_dir() else []
        out.append({
            "id": m.get("id", d.name),
            "name": m.get("name", d.name),
            "version": m.get("version", ""),
            "engine_version": m.get("engine_version", ""),
            "capabilities": m.get("capabilities", []),
            "pip": m.get("pip", []),
            "client_entry": m.get("client_entry", ""),
            "modules": prov_names,
            "deps_ready": deps_ready(m),
            "bundled": bundled,
            # Half-loaded is not a state the log should keep to itself: the
            # provider searches fine while its own routes answer 404.
            "routers_error": _router_errors.get(m.get("id", d.name), ""),
        })
    return out


def _pip_import_name(pkg: str) -> str:
    base = re.split(r"[<>=!~;\[ ]", pkg.strip(), 1)[0]
    return base.replace("-", "_").lower()


def deps_ready(manifest: dict) -> bool:
    """True if the plugin's declared pip deps are importable."""
    import importlib.util
    pip = manifest.get("pip", []) or []
    if not pip:
        return True
    names = manifest.get("imports") or [_pip_import_name(p) for p in pip]
    for name in names:
        try:
            if importlib.util.find_spec(name) is None:
                return False
        except (ImportError, ValueError):
            return False
    return True


def plugin_id_for_file(file_path: str | None) -> str:
    """Return the plugin id whose dir contains file_path, or '' for core."""
    if not file_path:
        return ""
    try:
        p = Path(file_path).resolve()
    except OSError:
        return ""
    for root in _roots():
        try:
            rel = p.relative_to(root.resolve())
        except ValueError:
            continue
        return rel.parts[0] if rel.parts else ""
    return ""


def plugin_info_for_provider(provider) -> dict:
    """{'plugin_id','has_deps','deps_ready'} for a provider instance."""
    import sys
    mod = sys.modules.get(type(provider).__module__)
    pid = plugin_id_for_file(getattr(mod, "__file__", None))
    if not pid:
        return {"plugin_id": "", "has_deps": False, "deps_ready": True}
    try:
        m = read_manifest(pid)
    except Exception:
        return {"plugin_id": pid, "has_deps": False, "deps_ready": True}
    has = bool(m.get("pip"))
    return {"plugin_id": pid, "has_deps": has, "deps_ready": deps_ready(m) if has else True}


def static_file(plugin_id: str, rel: str) -> Path | None:
    """Resolve a file under the plugin's static/ dir, guarding traversal."""
    if not _ID_RE.match(plugin_id):
        return None
    base = (_plugin_dir(plugin_id) / "static").resolve()
    target = (base / rel).resolve()
    try:
        target.relative_to(base)
    except ValueError:
        return None
    return target if target.is_file() else None
