from __future__ import annotations

import asyncio
import os
import re
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

import cache
from auth import AuthUser, require_permission
from config import settings
from security import Permission

router = APIRouter(prefix="/api/admin/backups", tags=["backups"])

BACKUP_DIR = settings.cache_dir / "db_backups"
BACKUP_DIR.mkdir(parents=True, exist_ok=True)

_BACKUP_NAME_RE = re.compile(r"^sonaflow-db-(manual|auto|restore|import)-\d{8}-\d{6}\.sqlite3$")
_SQLITE_HEADER = b"SQLite format 3\x00"


class BackupSettings(BaseModel):
    enabled: bool = False
    interval_hours: int = 24
    keep_copies: int = 10


def _now_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")


def _backup_path(kind: str) -> Path:
    return BACKUP_DIR / f"sonaflow-db-{kind}-{_now_stamp()}.sqlite3"


def _safe_backup_path(name: str) -> Path:
    if not _BACKUP_NAME_RE.match(name):
        raise HTTPException(400, "Invalid backup name")
    path = (BACKUP_DIR / name).resolve()
    try:
        path.relative_to(BACKUP_DIR.resolve())
    except ValueError:
        raise HTTPException(400, "Invalid backup path")
    if not path.is_file():
        raise HTTPException(404, "Backup not found")
    return path


def _create_sqlite_backup_sync(dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".tmp")
    if tmp.exists():
        tmp.unlink()

    src = sqlite3.connect(str(settings.database_path))
    try:
        dst = sqlite3.connect(str(tmp))
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()

    _validate_sqlite_file(tmp)
    os.replace(tmp, dest)


async def create_database_backup(kind: str = "manual", *, prune_after: bool = True) -> Path:
    if kind not in {"manual", "auto", "restore", "import"}:
        raise ValueError("Invalid backup kind")
    dest = _backup_path(kind)
    await asyncio.to_thread(_create_sqlite_backup_sync, dest)
    if prune_after:
        await prune_backups()
    return dest


def _validate_sqlite_file(path: Path) -> None:
    try:
        with path.open("rb") as f:
            if f.read(16) != _SQLITE_HEADER:
                raise HTTPException(400, "Uploaded file is not a SQLite database")

        conn = sqlite3.connect(str(path))
        try:
            row = conn.execute("PRAGMA integrity_check").fetchone()
            if not row or row[0] != "ok":
                raise HTTPException(400, f"SQLite integrity check failed: {row[0] if row else 'unknown'}")
        finally:
            conn.close()
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(400, f"Invalid database file: {e}")


def _restore_database_sync(source: Path) -> None:
    """Copy the backup's pages into the live database through the backup API.

    The file stays in place, so the open connections (per-request ones and the
    read_db singleton) see the restored content on their next transaction. A
    file swap instead left them on the old inode (Linux) or failed with
    PermissionError (Windows), and the old -wal/-shm beside a new file is a
    documented corruption path.
    """
    _validate_sqlite_file(source)
    src = sqlite3.connect(str(source))
    try:
        dst = sqlite3.connect(str(settings.database_path), timeout=60)
        try:
            dst.execute("PRAGMA busy_timeout=60000")
            src.backup(dst)
            dst.execute("PRAGMA journal_mode=WAL")
            dst.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.Error as e:
            raise HTTPException(500, f"Restore failed: {e}")
        finally:
            dst.close()
    finally:
        src.close()


async def _restore_live_database(source: Path) -> None:
    from db import close_read_db, init_db
    from main import invalidate_session_cache
    import file_access

    await asyncio.to_thread(_restore_database_sync, source)
    # Drop what the process still holds from the previous database.
    await close_read_db()
    await init_db()  # an older backup lacks the tables added since
    file_access.invalidate()
    invalidate_session_cache()


def _backup_meta(path: Path) -> dict:
    stat = path.stat()
    kind = path.name.split("-")[2] if path.name.startswith("sonaflow-db-") else "unknown"
    return {
        "name": path.name,
        "kind": kind,
        "size": stat.st_size,
        "created_at": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
    }


async def get_backup_settings() -> BackupSettings:
    enabled = await cache.get_setting("db_backup_enabled", "0")
    interval = await cache.get_setting("db_backup_interval_hours", "24")
    keep = await cache.get_setting("db_backup_keep_copies", "10")
    try:
        interval_hours = max(1, min(720, int(interval or "24")))
    except ValueError:
        interval_hours = 24
    try:
        keep_copies = max(1, min(200, int(keep or "10")))
    except ValueError:
        keep_copies = 10
    return BackupSettings(
        enabled=enabled in ("1", "true", "True", True),
        interval_hours=interval_hours,
        keep_copies=keep_copies,
    )


async def save_backup_settings(req: BackupSettings) -> BackupSettings:
    normalized = BackupSettings(
        enabled=bool(req.enabled),
        interval_hours=max(1, min(720, int(req.interval_hours))),
        keep_copies=max(1, min(200, int(req.keep_copies))),
    )
    await cache.set_setting("db_backup_enabled", "1" if normalized.enabled else "0")
    await cache.set_setting("db_backup_interval_hours", str(normalized.interval_hours))
    await cache.set_setting("db_backup_keep_copies", str(normalized.keep_copies))
    await prune_backups(normalized.keep_copies)
    return normalized


async def prune_backups(keep_copies: int | None = None) -> None:
    if keep_copies is None:
        keep_copies = (await get_backup_settings()).keep_copies
    backups = sorted(BACKUP_DIR.glob("sonaflow-db-*.sqlite3"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in backups[max(1, keep_copies):]:
        try:
            old.unlink()
        except OSError:
            pass


async def auto_backup_tick() -> Path | None:
    import edition
    if not edition.feature("auto_backups"):
        return None
    cfg = await get_backup_settings()
    if not cfg.enabled:
        return None
    last_raw = await cache.get_setting("db_backup_last_auto_ts", "0")
    try:
        last_ts = float(last_raw or "0")
    except ValueError:
        last_ts = 0
    if time.time() - last_ts < cfg.interval_hours * 3600:
        return None
    path = await create_database_backup("auto")
    await cache.set_setting("db_backup_last_auto_ts", str(time.time()))
    return path


@router.get("")
async def list_backups(
    _admin: AuthUser = Depends(require_permission(Permission.EDIT_GLOBAL_SETTINGS)),
):
    cfg = await get_backup_settings()
    backups = sorted(BACKUP_DIR.glob("sonaflow-db-*.sqlite3"), key=lambda p: p.stat().st_mtime, reverse=True)
    return {
        "settings": cfg.model_dump(),
        "database_path": str(settings.database_path),
        "backup_dir": str(BACKUP_DIR),
        "backups": [_backup_meta(p) for p in backups],
    }


@router.put("/settings")
async def update_backup_settings(
    req: BackupSettings,
    _admin: AuthUser = Depends(require_permission(Permission.EDIT_GLOBAL_SETTINGS)),
):
    import edition
    # Manual export/backup stays free; only scheduled/automatic backups are Pro.
    if not edition.feature("auto_backups"):
        raise HTTPException(402, "Automatic backups require an active Pro license")
    return (await save_backup_settings(req)).model_dump()


@router.post("")
async def create_backup(
    _admin: AuthUser = Depends(require_permission(Permission.EDIT_GLOBAL_SETTINGS)),
):
    path = await create_database_backup("manual")
    return {"ok": True, "backup": _backup_meta(path)}


@router.get("/{name}/download")
async def download_backup(
    name: str,
    _admin: AuthUser = Depends(require_permission(Permission.EDIT_GLOBAL_SETTINGS)),
):
    path = _safe_backup_path(name)
    return FileResponse(path, filename=path.name, media_type="application/vnd.sqlite3")


@router.post("/{name}/restore")
async def restore_backup(
    name: str,
    _admin: AuthUser = Depends(require_permission(Permission.EDIT_GLOBAL_SETTINGS)),
):
    path = _safe_backup_path(name)
    safety = await create_database_backup("restore", prune_after=False)
    await _restore_live_database(path)
    await prune_backups()
    return {"ok": True, "restored": name, "safety_backup": safety.name}


@router.delete("/{name}")
async def delete_backup(
    name: str,
    _admin: AuthUser = Depends(require_permission(Permission.EDIT_GLOBAL_SETTINGS)),
):
    path = _safe_backup_path(name)
    try:
        path.unlink()
    except OSError as e:
        raise HTTPException(500, f"Failed to delete backup: {e}")
    return {"ok": True, "deleted": name}


@router.post("/import")
async def import_backup(
    file: UploadFile = File(...),
    _admin: AuthUser = Depends(require_permission(Permission.EDIT_GLOBAL_SETTINGS)),
):
    data = await file.read()
    if not data:
        raise HTTPException(400, "Empty upload")

    with NamedTemporaryFile(delete=False, suffix=".sqlite3", dir=str(BACKUP_DIR)) as tmp:
        tmp_path = Path(tmp.name)
        tmp.write(data)

    try:
        await asyncio.to_thread(_validate_sqlite_file, tmp_path)
        safety = await create_database_backup("restore", prune_after=False)
        imported = _backup_path("import")
        os.replace(tmp_path, imported)
        await _restore_live_database(imported)
        await prune_backups()
        return {"ok": True, "imported": _backup_meta(imported), "safety_backup": safety.name}
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
