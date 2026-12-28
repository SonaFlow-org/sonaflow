from __future__ import annotations

import asyncio
import os
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException

from auth import AuthUser, require_admin
import library

router = APIRouter(prefix="/api/library", tags=["library"])

# --- Folder picker for the roots form ---------------------------------------
# Directories only, names only, admin only: it shows nothing the same admin could
# not already type into the path field, and it never follows a symlink.
_BROWSE_SKIP = {"$recycle.bin", "system volume information", "proc", "sys", "dev", "run", "lost+found"}
_BROWSE_MAX = 500          # entries per listing
_BROWSE_PEEK = 60          # files looked at per folder for the "audio" tag
_LINUX_ENTRY_POINTS = ("/music", "/data", "/mnt", "/media", "/srv", "/home", "/")


def _listable(path: str) -> bool:
    """isdir() says yes for a drive letter with no medium; only a listing proves it."""
    try:
        with os.scandir(path):
            return True
    except OSError:
        return False


def _browse_entry_points() -> list[dict]:
    if os.name == "nt":
        import string
        drives = [f"{c}:{os.sep}" for c in string.ascii_uppercase]
        return [{"name": d, "path": d} for d in drives if os.path.isdir(d) and _listable(d)]
    return [{"name": p, "path": p} for p in _LINUX_ENTRY_POINTS if os.path.isdir(p)]


def _default_root(roots: list[dict]) -> str:
    if os.name != "nt":
        return "/"
    system = (os.environ.get("SystemDrive") or "C:") + os.sep
    if any(r["path"].lower() == system.lower() for r in roots):
        return system
    return roots[0]["path"] if roots else ""


def _peek_audio(path: str) -> bool:
    """Whether the folder's own files include audio, from its first entries only."""
    try:
        with os.scandir(path) as it:
            for i, entry in enumerate(it):
                if i >= _BROWSE_PEEK:
                    return False
                try:
                    if entry.is_file(follow_symlinks=False) and os.path.splitext(entry.name)[1].lower() in library._AUDIO_EXT:
                        return True
                except OSError:
                    continue
    except OSError:
        return False
    return False


def _browse_dir(path: str) -> dict:
    entries: list[dict] = []
    truncated = denied = False
    try:
        with os.scandir(path) as it:
            for entry in it:
                name = entry.name
                if name.startswith(".") or name.lower() in _BROWSE_SKIP:
                    continue
                try:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                if len(entries) >= _BROWSE_MAX:
                    truncated = True
                    break
                entries.append({"name": name, "path": entry.path, "has_audio": _peek_audio(entry.path)})
    except PermissionError:
        denied = True
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Folder not found")
    entries.sort(key=lambda e: e["name"].lower())
    return {"entries": entries, "truncated": truncated, "denied": denied}


@router.get("/browse")
async def library_browse(
    path: str = "",
    user: AuthUser = Depends(require_admin),
) -> dict:
    """Server folders for the admin picking a library root. Empty `path` lists
    the entry points (drives on Windows, the usual mount points on Linux)."""
    raw = (path or "").strip()
    roots = _browse_entry_points()
    if not raw:
        # Straight into the root: on Linux "/", on Windows the first drive. The
        # entry points stay one click away as chips.
        raw = _default_root(roots)
        if not raw:
            return {"path": "", "parent": None, "roots": roots, "entries": [], "truncated": False, "denied": False}
    try:
        resolved = Path(raw).expanduser().resolve(strict=True)
    except (OSError, RuntimeError, ValueError):
        # Some Windows volumes (RAM disks, subst drives) refuse realpath() and
        # still list fine; take the absolute path as given when it is a folder.
        if os.path.isdir(raw) and _listable(raw):
            resolved = Path(os.path.abspath(raw))
        else:
            raise HTTPException(status_code=404, detail="Folder not found")
    if not resolved.is_dir():
        raise HTTPException(status_code=400, detail="Not a folder")
    listing = await asyncio.to_thread(_browse_dir, str(resolved))
    parent = str(resolved.parent) if resolved.parent != resolved else None
    return {"path": str(resolved), "parent": parent, "roots": roots, **listing}
