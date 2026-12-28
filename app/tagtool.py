"""Audio tags through the `tagtool` binary — one process, JSON out.

Kept out of the app on purpose: a tag library linked into the code decides the
licence of the whole build, and a separate process does not. Found the same way
ffmpeg is (next to the app, else on PATH), so a Windows checkout and a container
behave alike.

Reading takes a list of paths per call: a library scan would otherwise pay one
process per file.
"""
from __future__ import annotations

import json
import logging
import subprocess
from pathlib import Path
from typing import Any, Iterable

from config import BASE_DIR

log = logging.getLogger("sonaflow.tagtool")

_TIMEOUT_SECONDS = 60
_READ_CHUNK = 200
# Windows caps a command line at 32 767 characters; long NAS paths blow through
# a fixed file count, so chunks are cut by length as well (WinError 206).
_READ_CMDLINE_MAX = 28000


def binary_path() -> str:
    # Next to this module first (that is /app in the image), then the repo root
    # (where a Windows checkout keeps its binaries beside ffmpeg.exe), then PATH.
    for folder in (Path(__file__).resolve().parent, BASE_DIR):
        for name in ("tagtool.exe", "tagtool"):
            candidate = folder / name
            if candidate.exists():
                return str(candidate)
    return "tagtool"


def _run(args: list[str], timeout: int = _TIMEOUT_SECONDS) -> subprocess.CompletedProcess:
    return subprocess.run(
        [binary_path(), *args],
        capture_output=True,
        timeout=timeout,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def _chunks(todo: list[str]) -> Iterable[list[str]]:
    chunk: list[str] = []
    length = 0
    for item in todo:
        cost = len(item) + 3
        if chunk and (len(chunk) >= _READ_CHUNK or length + cost > _READ_CMDLINE_MAX):
            yield chunk
            chunk, length = [], 0
        chunk.append(item)
        length += cost
    if chunk:
        yield chunk


def read(paths: Iterable[str | Path]) -> dict[str, dict[str, Any]]:
    """Metadata per file, keyed by the path as given. Unreadable files are absent."""
    todo = [str(p) for p in paths]
    out: dict[str, dict[str, Any]] = {}
    for chunk in _chunks(todo):
        try:
            proc = _run(["read", *chunk])
            rows = json.loads(proc.stdout.decode("utf-8", "replace") or "[]")
        except Exception as e:
            log.warning("tagtool read failed for %d files: %s", len(chunk), e)
            continue
        for row in rows:
            if row.get("ok"):
                out[row["path"]] = row
            else:
                log.debug("tagtool: %s: %s", row.get("path"), row.get("error"))
    return out


def read_one(path: str | Path) -> dict[str, Any] | None:
    return read([path]).get(str(path))


def write_tags(
    path: str | Path,
    *,
    title: str | None = None,
    artist: str | None = None,
    album: str | None = None,
    year: int | str | None = None,
    track: int | str | None = None,
    source: str | None = None,
    cover_path: str | Path | None = None,
) -> bool:
    args: list[str] = ["tags-set", str(path)]
    for flag, value in (
        ("--title", title), ("--artist", artist), ("--album", album),
        ("--year", year), ("--track", track), ("--source", source),
    ):
        if value is not None and str(value) != "":
            args += [flag, str(value)]
    if cover_path is not None:
        args += ["--cover", str(cover_path)]
    if len(args) == 2:
        return True  # nothing to write is not a failure
    try:
        proc = _run(args)
    except Exception as e:
        log.warning("tagtool write failed for %s: %s", path, e)
        return False
    if proc.returncode != 0:
        log.warning("tagtool write failed for %s: %s", path, proc.stderr.decode("utf-8", "replace").strip())
        return False
    return True


def set_cover(path: str | Path, cover_path: str | Path) -> bool:
    try:
        proc = _run(["cover-set", str(path), str(cover_path)])
    except Exception as e:
        log.warning("tagtool cover-set failed for %s: %s", path, e)
        return False
    if proc.returncode != 0:
        log.warning("tagtool cover-set failed for %s: %s", path, proc.stderr.decode("utf-8", "replace").strip())
        return False
    return True


def get_cover(path: str | Path, out_path: str | Path) -> str | None:
    """Extract the embedded picture to out_path; returns its mime, or None."""
    try:
        proc = _run(["cover-get", str(path), str(out_path)])
    except Exception as e:
        log.warning("tagtool cover-get failed for %s: %s", path, e)
        return None
    if proc.returncode == 3:
        return None  # no picture in the file — not an error
    if proc.returncode != 0:
        log.debug("tagtool cover-get failed for %s: %s", path, proc.stderr.decode("utf-8", "replace").strip())
        return None
    return proc.stdout.decode("utf-8", "replace").strip() or "image/jpeg"


def available() -> bool:
    try:
        return _run(["read"], timeout=10).returncode == 0
    except Exception:
        return False
