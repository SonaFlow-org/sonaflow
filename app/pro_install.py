"""Fetches the Pro pack of this exact build and puts it into the data folder.

The pack lives in the image registry of the paid edition under the tag core_hash; the
registry lets in the buyer's email + license key. Nothing here runs without an active
license, so a free server never calls out.

catch_up()  at boot, before the routes are built: a new image has no pack yet; the pack of a
            license that is over is deleted and the server runs as the free build
install()   after an activation; the caller then restarts the process
keep_up()   from the license loop: retries what could not be fetched before, and restarts
            the server without Pro, in a silent moment, once the license is over
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import os
import re
import shutil
import signal
import sys
import threading
import zipfile
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

import httpx

import edition
import pro_pack

log = logging.getLogger(__name__)

_MAX_BYTES = 32 * 1024 * 1024
_MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json"
_RESTART_DEADLINE_SEC = 3.0
_QUIET_SEC = 600.0
_QUIET_POLL_SEC = 60.0

_lock = threading.Lock()
_restart = False
_leaving = None
_undeletable = False


class PackError(RuntimeError):
    """str() is a code for the license panel: network, not_found, refused, bad_pack, disk."""


def _source() -> tuple[str, str]:
    from config import settings
    baked = edition.EDITION.get("pack_source") or {}
    registry = str(settings.pack_registry or baked.get("registry") or "").rstrip("/")
    return registry, str(baked.get("repo") or "")


def _supported() -> bool:
    ed = edition.EDITION
    return bool(ed.get("pack_pubkey") and ed.get("core_hash") and all(_source()))


def pending() -> str:
    """What stands between this process and Pro: "" (nothing), "download" or "restart"."""
    if not _supported() or pro_pack.status()["state"] == "active":
        return ""
    manifest, _ = pro_pack.check(edition.EDITION, pro_pack.root() / "current")
    return "restart" if manifest else "download"


# ---- registry ----

def _token(client: httpx.Client, registry: str, repo: str, challenge: str, email: str, key: str) -> str:
    params = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
    realm = urlsplit(params.get("realm", ""))
    # The key goes only over TLS (plain http is a local test registry).
    if realm.scheme != "https" and urlsplit(registry).scheme == "https":
        raise PackError("network")
    basic = base64.b64encode(f"{email}:{key}".encode("utf-8")).decode("ascii")
    res = client.get(realm.geturl(), headers={"Authorization": "Basic " + basic},
                     params={"service": params.get("service", ""), "scope": f"repository:{repo}:pull"})
    if res.status_code in (401, 403):
        raise PackError("refused")
    res.raise_for_status()
    return str(res.json()["token"])


def _download(client: httpx.Client, email: str, key: str) -> bytes:
    registry, repo = _source()
    base = f"{registry}/v2/{repo}"
    url = f"{base}/manifests/{edition.EDITION['core_hash']}"
    headers = {"Accept": _MANIFEST_TYPE}
    res = client.get(url, headers=headers)
    if res.status_code == 401:
        headers["Authorization"] = "Bearer " + _token(
            client, registry, repo, res.headers.get("WWW-Authenticate", ""), email, key)
        res = client.get(url, headers=headers)
    if res.status_code == 404:
        raise PackError("not_found")
    if res.status_code in (401, 403):
        raise PackError("refused")
    res.raise_for_status()
    layer = res.json()["layers"][0]
    digest, size = str(layer["digest"]), int(layer["size"])
    if not 0 < size <= _MAX_BYTES or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise PackError("bad_pack")
    data = bytearray()
    with client.stream("GET", f"{base}/blobs/{digest}", headers=headers) as blob:
        blob.raise_for_status()
        for chunk in blob.iter_bytes():
            data += chunk
            if len(data) > size:
                raise PackError("bad_pack")
    if len(data) != size or "sha256:" + hashlib.sha256(data).hexdigest() != digest:
        raise PackError("bad_pack")
    return bytes(data)


# ---- data folder ----

def _unpack(data: bytes, target: Path) -> None:
    shutil.rmtree(target, ignore_errors=True)
    total = 0
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        for info in zf.infolist():
            name = info.filename
            total += info.file_size
            safe = name in ("manifest.json", "manifest.sig") or (
                pro_pack.is_safe_path(name) and not info.is_dir())
            if not safe or total > _MAX_BYTES:
                raise PackError("bad_pack")
            out = target.joinpath(*PurePosixPath(name).parts)
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(zf.read(info))


def _swap(fresh: Path, current: Path) -> None:
    """current is always a whole pack: the old one steps aside and comes back if the move fails."""
    old = current.with_name("old")
    shutil.rmtree(old, ignore_errors=True)
    if current.exists():
        current.rename(old)
    try:
        fresh.rename(current)
    except OSError:
        if old.exists():
            old.rename(current)
        raise
    shutil.rmtree(old, ignore_errors=True)


def install(timeout: float = 60.0) -> None:
    """Downloads, checks and installs the pack; PackError when it cannot. Needs an active license."""
    import licensing
    with _lock:
        if pending() != "download":
            return
        who = licensing.credentials()
        if not who:
            raise PackError("refused")
        root = pro_pack.root()
        fresh = root / "new"
        try:
            with httpx.Client(timeout=httpx.Timeout(timeout, connect=min(timeout, 10.0))) as client:
                data = _download(client, *who)
            _unpack(data, fresh)
            manifest, reason = pro_pack.check(edition.EDITION, fresh)
            if not manifest:
                log.warning("Downloaded Pro pack refused: %s", reason)
                raise PackError("bad_pack")
            _swap(fresh, root / "current")
        except httpx.HTTPError as e:
            log.info("Pro pack download failed: %s", type(e).__name__)
            raise PackError("network") from None
        except (KeyError, IndexError, TypeError, ValueError, zipfile.BadZipFile) as e:
            log.warning("Pro pack answer not understood: %s", type(e).__name__)
            raise PackError("bad_pack") from None
        except OSError as e:
            log.warning("Pro pack cannot be written: %s", e)
            raise PackError("disk") from None
        finally:
            shutil.rmtree(fresh, ignore_errors=True)
        log.info("Pro pack %s installed", manifest.get("version"))


def _remove() -> bool:
    """Deletes the pack of a license that is over. The database is not touched."""
    global _undeletable
    try:
        shutil.rmtree(pro_pack.root())
    except OSError as e:
        _undeletable = True
        log.warning("Pro pack cannot be deleted: %s", e)
        return False
    log.info("The license is over: Pro pack deleted, running as the free build")
    return True


def catch_up() -> bool:
    """Before the app is built: a licensed server on a new image fetches its pack, a server whose
    license is over drops it. True = the edition changed."""
    from config import settings
    if not _supported() or not Path(settings.database_path).exists():
        return False
    try:
        import licensing
        if (pro_pack.root() / "current").exists() and licensing.over():
            return _remove()
        if pending() != "download" or not licensing.credentials():
            return False
        install(timeout=15.0)
        return True
    except PackError as e:
        log.warning("Pro pack not fetched at start (%s): running as the free build, will retry", e)
    except Exception as e:  # noqa: BLE001
        log.warning("Pro pack check failed at start: %s", e)
    return False


async def keep_up() -> None:
    """The license loop calls this: a pack missed at start is fetched later, then the process restarts.
    A license that is over: the process restarts without the pack once nothing plays."""
    import asyncio
    import licensing
    global _leaving
    if not _supported():
        return
    if pro_pack.status()["state"] == "active" and await asyncio.to_thread(licensing.over):
        if not _undeletable and can_restart() and (_leaving is None or _leaving.done()):
            _leaving = asyncio.create_task(_leave_when_quiet())
        return
    if not licensing.credentials() or pending() != "download":
        return
    try:
        await asyncio.to_thread(install)
    except PackError as e:
        log.info("Pro pack still missing (%s)", e)
        return
    request_restart()


def _busy() -> bool:
    import audio_activity
    import local_library
    from ingest import manager as download_manager
    return (audio_activity.quiet_for() < _QUIET_SEC or bool(local_library._SCAN_CLAIMED)
            or download_manager.has_work())


async def _leave_when_quiet() -> None:
    import asyncio
    import licensing
    while _busy():
        await asyncio.sleep(_QUIET_POLL_SEC)
    if await asyncio.to_thread(licensing.over):
        request_restart()


# ---- restart in place ----

def can_restart() -> bool:
    return os.name == "posix" and bool(sys.orig_argv) and not getattr(sys, "frozen", False)


def _exec() -> None:
    log.info("Restarting")
    os.execv(sys.executable, [sys.executable, *sys.orig_argv[1:]])


def request_restart(delay: float = 1.0) -> bool:
    """Shuts the server down cleanly and starts the same command again in this process, so it works
    under any container restart policy. False = the owner has to restart it by hand."""
    global _restart
    if not can_restart():
        return False
    if not _restart:
        _restart = True
        threading.Timer(delay, os.kill, (os.getpid(), signal.SIGINT)).start()
        # A paused stream can hold the graceful shutdown for minutes: do not wait for it.
        late = threading.Timer(delay + _RESTART_DEADLINE_SEC, _exec)
        late.daemon = True
        late.start()
    return True


def finish_restart() -> None:
    """Last line of the app's shutdown."""
    if _restart:
        _exec()
