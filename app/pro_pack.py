"""Pro pack: the closed parts, installed into the data folder and laid over the free build.

load() runs once, from edition.py, before anything reads the edition. It checks the
installed pack against this exact build (core_hash), its signature and every file, and
returns the manifest or None; a pack that fails any check is ignored and the server runs
as the free build. Python modules of a pack are appended to existing packages (they can
add modules, never shadow the core); its static files are looked up before the core's.
"""
from __future__ import annotations

import hashlib
import importlib
import json
import logging
import re
import sys
from pathlib import Path, PurePosixPath

log = logging.getLogger(__name__)

FORMAT = 1
_SAFE_PATH = re.compile(r"^app/[A-Za-z0-9_.\-/]+$")

_state: dict = {"state": "none", "reason": "", "version": "", "dir": None, "manifest": None, "tag": ""}


def root() -> Path:
    from config import settings
    return settings.cache_dir.parent / "pro-pack"


def is_safe_path(path: str) -> bool:
    return bool(_SAFE_PATH.match(path)) and ".." not in PurePosixPath(path).parts


def _reject(reason: str) -> None:
    _state.update(state="rejected", reason=reason)
    log.warning("Pro pack ignored: %s", reason)


def _listed_files(manifest: dict) -> dict[str, dict] | None:
    files = {}
    for entry in manifest.get("files") or []:
        path = str(entry.get("path") or "")
        if not is_safe_path(path):
            return None
        files[path] = entry
    return files


def _on_disk(pack_dir: Path) -> set[str]:
    app = pack_dir / "app"
    return {
        "app/" + p.relative_to(app).as_posix()
        for p in app.rglob("*") if p.is_file() and "__pycache__" not in p.parts
    } if app.is_dir() else set()


def check(edition: dict, pack_dir: Path) -> tuple[dict | None, str]:
    """(manifest, "") of a pack in this folder that fits the build and is intact, else (None, reason)."""
    pubkey, core_hash = str(edition.get("pack_pubkey") or ""), str(edition.get("core_hash") or "")
    try:
        manifest_bytes = (pack_dir / "manifest.json").read_bytes()
        manifest = json.loads(manifest_bytes)
        signature = bytes.fromhex((pack_dir / "manifest.sig").read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None, "unreadable manifest or signature"
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(pubkey)).verify(signature, manifest_bytes)
    except Exception:  # noqa: BLE001
        return None, "bad signature"
    if manifest.get("format") != FORMAT:
        return None, f"unknown format {manifest.get('format')!r}"
    if manifest.get("core_hash") != core_hash:
        return None, f"built for another build of the app ({manifest.get('version')})"
    files = _listed_files(manifest)
    if files is None or not isinstance(manifest.get("edition"), dict):
        return None, "malformed manifest"
    if _on_disk(pack_dir) != set(files):
        return None, "files do not match the manifest"
    for path, entry in files.items():
        data = (pack_dir / path).read_bytes()
        if len(data) != entry.get("size") or hashlib.sha256(data).hexdigest() != entry.get("sha256"):
            return None, f"{path} was changed"
    return manifest, ""


def load(edition: dict, base: Path | None = None) -> dict | None:
    """The manifest of the installed pack when check() accepts it, else None."""
    _state.update(state="none", reason="", version="", dir=None, manifest=None, tag="")
    if not edition.get("pack_pubkey") or not edition.get("core_hash"):
        return None
    pack_dir = (base or root()) / "current"
    if not (pack_dir / "manifest.json").is_file():
        return None
    manifest, reason = check(edition, pack_dir)
    if not manifest:
        _reject(reason)
        return None
    tag_ = hashlib.sha256((pack_dir / "manifest.json").read_bytes()).hexdigest()[:8]
    _state.update(state="active", version=str(manifest.get("version") or ""), dir=pack_dir,
                  manifest=manifest, tag=tag_)
    log.info("Pro pack %s active (%d files)", _state["version"], len(manifest["files"]))
    return manifest


def status() -> dict:
    return {k: _state[k] for k in ("state", "reason", "version")}


def tag() -> str:
    """Short id of the active pack: part of the build version, so installing one busts the caches."""
    return _state["tag"]


def static_dir() -> Path | None:
    pack_dir = _state["dir"]
    static = pack_dir / "app" / "static" if pack_dir else None
    return static if static and static.is_dir() else None


def extend_python() -> list[str]:
    """Makes the pack's Python modules importable; returns the packages it added to."""
    pack_dir, manifest = _state["dir"], _state["manifest"]
    if not pack_dir or not manifest:
        return []
    app = pack_dir / "app"
    parents = sorted({PurePosixPath(f["path"]).parent for f in manifest["files"] if f["path"].endswith((".py", ".pyc"))})
    added = []
    for parent in parents:
        parts = parent.parts[1:]
        if not parts:
            if str(app) not in sys.path:
                sys.path.append(str(app))
            added.append("")
            continue
        name = ".".join(parts)
        try:
            package = importlib.import_module(name)
        except ModuleNotFoundError:
            log.warning("Pro pack: no package %s in this build, its modules are skipped", name)
            continue
        folder = str(app.joinpath(*parts))
        if folder not in package.__path__:
            package.__path__.append(folder)
        added.append(name)
    return added
