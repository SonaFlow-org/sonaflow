from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import shutil
import uuid
from pathlib import Path
from typing import Optional

import aiosqlite
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field
from starlette.requests import ClientDisconnect

import upload_sessions
from auth import require_permission
from config import settings
from ingest import manager as download_manager
from models import AuthUser, DownloadRequest, Track
from security import Permission
from text_utils import heal_text
from upload_sessions import UploadRefused, UploadSession

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["upload"])

_HEAD_BYTES = 65536      # enough for the format check and the duplicate hash

_AUDIO_EXTS = {".mp3", ".flac", ".m4a", ".ogg", ".wav", ".aac", ".opus"}

# Magic bytes for each supported format (.mp3 handled separately in _check_magic)
_MAGIC: dict[str, list[bytes]] = {
    ".flac": [b"fLaC"],
    ".ogg":  [b"OggS"],
    ".opus": [b"OggS"],
    ".wav":  [b"RIFF"],
    ".m4a":  [b"\x00\x00\x00", b"ftyp"],   # checked via _check_m4a
    ".aac":  [b"\xff\xf1", b"\xff\xf9", b"\xff\xfb"],
}


def _sanitize_filename(raw: str) -> str:
    name = Path(raw).name                          # strip any path components
    name = re.sub(r'[^\w\s\-.]', '_', name)        # allow only safe chars
    name = name.strip('. ')
    return name or "unknown"


def _check_magic(data: bytes, ext: str) -> bool:
    if len(data) < 12:
        return False
    if ext == ".m4a":
        # ftyp box can be at offset 4
        return data[4:8] == b"ftyp" or data[:4] in (b"\x00\x00\x00\x18", b"\x00\x00\x00\x20")
    if ext == ".mp3":
        if data[:3] == b"ID3":
            return True
        # MPEG frame sync (11 set bits) may sit after junk/padding
        return any(
            data[i] == 0xFF and (data[i + 1] & 0xE0) == 0xE0
            for i in range(min(len(data) - 1, 4096))
        )
    prefixes = _MAGIC.get(ext, [])
    if not prefixes:
        return True  # unknown ext already blocked above
    return any(data[:len(p)] == p for p in prefixes)


def _hash_bytes(data: bytes) -> str:
    return hashlib.md5(data[:_HEAD_BYTES]).hexdigest()


def _read_tags(path: Path, filename: str) -> dict:
    tags = {"title": None, "artist": None, "album": None, "year": None, "duration": None}
    try:
        import tagtool
        row = tagtool.read_one(path)
        if row:
            # Same healing the library scan applies: an upload is just as likely
            # to carry cp1251 tags written by some ancient tagger.
            tags["title"] = heal_text(row.get("title") or "") or None
            tags["artist"] = heal_text(row.get("artist") or "") or None
            tags["album"] = heal_text(row.get("album") or "") or None
            year_raw = str(row.get("year") or "")
            if year_raw[:4].isdigit():
                tags["year"] = int(year_raw[:4])
            if row.get("duration"):
                tags["duration"] = int(row["duration"])
    except Exception as e:
        log.debug("tag read failed for %s: %s", filename, e)

    if not tags["title"]:
        stem = heal_text(Path(filename).stem)
        if " - " in stem:
            a, t = stem.split(" - ", 1)
            tags["artist"] = tags["artist"] or a.strip()
            tags["title"] = t.strip()
        else:
            tags["title"] = stem

    tags["title"] = tags["title"] or Path(filename).stem
    tags["artist"] = tags["artist"] or "Unknown Artist"
    return tags


def _is_audio(name: str) -> bool:
    return Path(name).suffix.lower() in _AUDIO_EXTS


def _read_head(path: Path) -> bytes:
    with open(path, "rb") as f:
        return f.read(_HEAD_BYTES)


async def _known_or_refused(head: bytes, raw_name: str, user_id: int, label_id: Optional[int]) -> Optional[dict]:
    """The answer for a file that need not be stored: not what its name says, or
    already here (then it only joins the folder). None = take it."""
    ext = Path(raw_name).suffix.lower()
    if not _check_magic(head, ext):
        log.warning("upload blocked: magic mismatch for %s (claimed ext %s)", raw_name, ext)
        return {"status": "skipped", "filename": raw_name, "reason": "invalid file"}

    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        row = await (await db.execute(
            "SELECT id FROM downloads WHERE user_id=? AND provider='upload' AND source_id=?",
            (user_id, _hash_bytes(head)),
        )).fetchone()
        if not row:
            return None
        if label_id:
            await db.execute(
                "INSERT OR IGNORE INTO track_labels (download_id, label_id) VALUES (?,?)",
                (row["id"], label_id),
            )
            await db.commit()
    if label_id:
        try:
            import library
            library.invalidate_cache()
        except Exception:
            log.warning("upload: library cache not refreshed", exc_info=True)
    return {"status": "linked", "filename": raw_name, "download_id": row["id"]}


def _new_tmp_path(name: str) -> Path:
    tmp_dir = settings.cache_dir / "uploads" / uuid.uuid4().hex
    tmp_dir.mkdir(parents=True, exist_ok=True)
    # Sanitized name, no path traversal; cut so that 255 bytes hold it in any script.
    return tmp_dir / (Path(name).stem[:60] + Path(name).suffix)


async def _enqueue(tmp_path: Path, head: bytes, raw_name: str, user_id: int,
                   label_id: Optional[int], store_to: str) -> dict:
    name = _sanitize_filename(raw_name)
    ext = Path(name).suffix.lower().lstrip(".")
    tags = await asyncio.to_thread(_read_tags, tmp_path, name)
    track = Track(
        provider="upload",
        source_id=_hash_bytes(head),
        title=tags["title"],
        artist=tags["artist"],
        album=tags.get("album"),
        year=tags.get("year"),
        duration=tags.get("duration"),
    )
    from ingest.organizer import get_current_layout
    req = DownloadRequest(
        track=track,
        format=ext if ext in ("mp3", "flac") else "mp3",
        layout=await get_current_layout(),
        source_file=str(tmp_path),
        store_to=[s for s in store_to.split(",") if s],
        label_id=label_id,
    )
    task = download_manager.enqueue(req, user_id=user_id)
    return {"status": "queued", "filename": raw_name, "task_id": task.task_id}


def _copy_out(uf: UploadFile, dest: Path) -> None:
    uf.file.seek(0)
    with open(dest, "wb") as f:
        shutil.copyfileobj(uf.file, f, 1024 * 1024)


@router.post("/upload")
async def upload_files(
    files: list[UploadFile] = File(...),
    label_id: Optional[int] = Form(None),
    store_to: str = Form(""),
    user: AuthUser = Depends(require_permission(Permission.UPLOAD_TRACKS)),
) -> list[dict]:
    """Whole files in one request. The player sends pieces (below)."""
    results = []
    for uf in files:
        raw_name = uf.filename or "unknown"
        name = _sanitize_filename(raw_name)
        if not _is_audio(name):
            results.append({"status": "skipped", "filename": raw_name, "reason": "not audio"})
            continue
        head = await uf.read(_HEAD_BYTES)
        known = await _known_or_refused(head, raw_name, user.id, label_id)
        if known:
            results.append(known)
            continue
        tmp_path = _new_tmp_path(name)
        await asyncio.to_thread(_copy_out, uf, tmp_path)
        results.append(await _enqueue(tmp_path, head, raw_name, user.id, label_id, store_to))
    return results


class UploadStart(BaseModel):
    name: str = Field(min_length=1, max_length=1024)
    size: int = Field(gt=0)
    label_id: Optional[int] = None
    store_to: str = ""


def _state(s: UploadSession) -> dict:
    return {"id": s.id, "offset": s.offset, "result": s.result}


def _refuse(e: UploadRefused) -> HTTPException:
    return HTTPException(e.status, e.reason)


@router.post("/upload/start")
async def upload_start(req: UploadStart, user: AuthUser = Depends(require_permission(Permission.UPLOAD_TRACKS))) -> dict:
    if not _is_audio(_sanitize_filename(req.name)):
        return {"id": None, "offset": 0,
                "result": {"status": "skipped", "filename": req.name, "reason": "not audio"}}
    try:
        s = await upload_sessions.open_session(user.id, req.name, req.size, req.label_id, req.store_to)
    except UploadRefused as e:
        raise _refuse(e)
    return _state(s)


@router.get("/upload/{sid}")
async def upload_state(sid: str, user: AuthUser = Depends(require_permission(Permission.UPLOAD_TRACKS))) -> dict:
    try:
        return _state(upload_sessions.get_session(sid, user.id))
    except UploadRefused as e:
        raise _refuse(e)


@router.delete("/upload/{sid}")
async def upload_cancel(sid: str, user: AuthUser = Depends(require_permission(Permission.UPLOAD_TRACKS))) -> dict:
    try:
        await upload_sessions.drop_session(upload_sessions.get_session(sid, user.id))
    except UploadRefused as e:
        raise _refuse(e)
    return {"ok": True}


async def _advance(s: UploadSession) -> None:
    """After a piece: check the beginning once, take the file when it is whole."""
    async with s.lock:
        if s.result:
            return
        if not s.checked and s.offset >= min(_HEAD_BYTES, s.size):
            head = await asyncio.to_thread(_read_head, s.path)
            s.result = await _known_or_refused(head, s.name, s.user_id, s.label_id)
            s.checked = True
            if s.result:
                await asyncio.to_thread(s.path.unlink, missing_ok=True)
                return
        if s.offset < s.size:
            return
        head = await asyncio.to_thread(_read_head, s.path)
        tmp_path = _new_tmp_path(_sanitize_filename(s.name))
        await asyncio.to_thread(os.replace, s.path, tmp_path)
        s.result = await _enqueue(tmp_path, head, s.name, s.user_id, s.label_id, s.store_to)
        log.debug("upload: %s taken, %d bytes", s.name, s.size)


@router.post("/upload/{sid}")
async def upload_piece(sid: str, offset: int, request: Request,
                       user: AuthUser = Depends(require_permission(Permission.UPLOAD_TRACKS))) -> dict:
    try:
        s = upload_sessions.get_session(sid, user.id)
        if not s.result:
            await upload_sessions.append(s, offset, request.stream())
            await _advance(s)
    except UploadRefused as e:
        raise _refuse(e)
    except ClientDisconnect:
        raise HTTPException(400, "disconnected")
    return _state(s)
