"""Health of the packages installed at runtime into pylibs (AI Core, LM runtime,
plugin dependencies): known vulnerabilities and an outdated AI Core, checked
against OSV/PyPI only when the admin presses Check; Update re-runs the installers."""
from __future__ import annotations

import asyncio
import importlib.metadata as md
import logging
import re
import threading
import time
from typing import Any

from config import RUNTIME_LIBS_DIR, prune_shadowing_runtime_libs

log = logging.getLogger(__name__)

_PYPI = "https://pypi.org/pypi"
_OSV = "https://api.osv.dev/v1"
# Components whose latest release is compared with the installed one
_OUTDATED_CHECK = {"core": "onnxruntime"}

_lock = threading.Lock()
_state: dict[str, Any] = {
    "checked_at": 0.0,
    "checking": False,
    "updating": False,
    "error": "",
    "vulnerable": [],
    "unfixed": [],
    "outdated": [],
}
_update_task: asyncio.Task | None = None


def _norm(n: str) -> str:
    return re.sub(r"[-_.]+", "-", (n or "").lower())


def _ver(v: str):
    from config import _version_key
    return _version_key(v)


def installed() -> dict[str, str]:
    try:
        return {
            _norm(d.metadata["Name"]): d.version
            for d in md.distributions(path=[str(RUNTIME_LIBS_DIR)])
            if d.metadata["Name"]
        }
    except Exception:
        return {}


def _fixed_versions(vuln: dict[str, Any], name: str) -> list[str]:
    out: list[str] = []
    for a in vuln.get("affected") or []:
        pkg = a.get("package") or {}
        if pkg.get("ecosystem") != "PyPI" or _norm(pkg.get("name", "")) != name:
            continue
        for rg in a.get("ranges") or []:
            out.extend(e["fixed"] for e in rg.get("events") or [] if "fixed" in e)
    return out


def _check() -> None:
    import httpx
    vulnerable: list[dict[str, Any]] = []
    unfixed: list[dict[str, Any]] = []
    outdated: list[dict[str, Any]] = []
    error = ""
    pkgs = sorted(installed().items())
    try:
        with httpx.Client(timeout=20.0, follow_redirects=True) as client:
            if pkgs:
                r = client.post(f"{_OSV}/querybatch", json={"queries": [
                    {"package": {"name": n, "ecosystem": "PyPI"}, "version": v} for n, v in pkgs
                ]})
                r.raise_for_status()
                details: dict[str, dict[str, Any]] = {}
                for (name, ver), res in zip(pkgs, r.json().get("results") or []):
                    for ref in res.get("vulns") or []:
                        vid = ref.get("id") or ""
                        if vid not in details:
                            d = client.get(f"{_OSV}/vulns/{vid}")
                            details[vid] = d.json() if d.status_code == 200 else {}
                        vuln = details[vid]
                        iv = _ver(ver)
                        fixed = [f for f in _fixed_versions(vuln, name)
                                 if iv is None or (_ver(f) is not None and _ver(f) > iv)]
                        item = {"package": name, "version": ver, "id": vid,
                                "aliases": vuln.get("aliases") or [], "fixed_in": fixed}
                        (vulnerable if fixed else unfixed).append(item)
            for component, name in _OUTDATED_CHECK.items():
                ver = dict(pkgs).get(_norm(name))
                if not ver:
                    continue
                r = client.get(f"{_PYPI}/{name}/json")
                if r.status_code != 200:
                    continue
                latest = (r.json().get("info") or {}).get("version") or ""
                lv, iv = _ver(latest), _ver(ver)
                if lv is not None and iv is not None and lv > iv:
                    outdated.append({"component": component, "package": name, "version": ver, "latest": latest})
    except Exception as e:
        error = str(e) or e.__class__.__name__
        log.warning("Runtime package check failed: %s", error)
    with _lock:
        _state.update(
            checked_at=time.time(), checking=False, error=error,
            vulnerable=vulnerable, unfixed=unfixed, outdated=outdated,
        )
    log.debug("Runtime package check: %d vulnerable, %d unfixed, %d outdated",
              len(vulnerable), len(unfixed), len(outdated))


def start_check() -> bool:
    with _lock:
        if _state["checking"] or _state["updating"]:
            return False
        if not installed():
            _state.update(checked_at=time.time(), error="", vulnerable=[], unfixed=[], outdated=[])
            return False
        _state["checking"] = True
    threading.Thread(target=_check, name="runtime-libs-check", daemon=True).start()
    return True


def status() -> dict[str, Any]:
    with _lock:
        s = dict(_state)
    s["needs_update"] = bool(s["vulnerable"] or s["outdated"])
    return s


async def _run_update() -> None:
    import ai_core
    import text_embed
    try:
        if ai_core._deps_ready():
            ai_core.start_install(force=True)
            if ai_core._CORE_TASK is not None:
                await ai_core._CORE_TASK
        if text_embed.runtime_ready():
            text_embed.start_runtime_install(force=True)
            if text_embed._RUNTIME_TASK is not None:
                await text_embed._RUNTIME_TASK
        # Whatever is still vulnerable came from elsewhere (a plugin's dependency): upgrade it directly
        with _lock:
            _state["checking"] = True
        await asyncio.to_thread(_check)
        with _lock:
            left = sorted({v["package"] for v in _state["vulnerable"]})
        if left:
            import dep_installer
            dep_installer.start("runtime-libs", left)
            task = dep_installer._job("runtime-libs").task
            if task is not None:
                await task
        await asyncio.to_thread(prune_shadowing_runtime_libs)
    except Exception as e:
        log.error("Runtime package update failed: %s", e)
        with _lock:
            _state["error"] = str(e)
    finally:
        with _lock:
            _state["updating"] = False
        start_check()


def start_update() -> dict[str, Any]:
    global _update_task
    with _lock:
        if _state["updating"]:
            return {"ok": True, "started": False, "updating": True}
        _state["updating"] = True
    _update_task = asyncio.create_task(_run_update())
    return {"ok": True, "started": True}
