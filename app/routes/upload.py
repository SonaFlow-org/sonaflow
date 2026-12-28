from __future__ import annotations

import hashlib
import logging
import re
import uuid
from pathlib import Path
from typing import Optional

import aiosqlite
from fastapi import APIRouter, Depends, File, Form, UploadFile

from auth import require_permission
from config import settings
from ingest import manager as download_manager
from models import AuthUser, DownloadRequest, Track
from security import Permission

from text_utils import heal_text

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["upload"])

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
    return hashlib.md5(data[:65536]).hexdigest()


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


@router.post("/upload")
async def upload_files(
    files: list[UploadFile] = File(...),
    label_id: Optional[int] = Form(None),
    store_to: str = Form(""),
    user: AuthUser = Depends(require_permission(Permission.UPLOAD_TRACKS)),
) -> list[dict]:
    user_id = user.id

    results = []

    for uf in files:
        raw_name = uf.filename or "unknown"
        name = _sanitize_filename(raw_name)
        ext = Path(name).suffix.lower()

        if ext not in _AUDIO_EXTS:
            results.append({"status": "skipped", "filename": raw_name, "reason": "not audio"})
            continue

        data = await uf.read()

        if not _check_magic(data, ext):
            log.warning("upload blocked: magic mismatch for %s (claimed ext %s)", raw_name, ext)
            results.append({"status": "skipped", "filename": raw_name, "reason": "invalid file"})
            continue

        h = _hash_bytes(data)

        async with aiosqlite.connect(str(settings.database_path)) as db:
            db.row_factory = aiosqlite.Row
            row = await (await db.execute(
                "SELECT id FROM downloads WHERE user_id=? AND provider='upload' AND source_id=?",
                (user_id, h),
            )).fetchone()

        if row:
            if label_id:
                async with aiosqlite.connect(str(settings.database_path)) as db:
                    await db.execute(
                        "INSERT OR IGNORE INTO track_labels (download_id, label_id) VALUES (?,?)",
                        (row["id"], label_id),
                    )
                    await db.commit()
                try:
                    import library
                    library.invalidate_cache()
                except Exception:
                    pass
            results.append({"status": "linked", "filename": raw_name, "download_id": row["id"]})
            continue

        tmp_dir = settings.cache_dir / "uploads" / uuid.uuid4().hex
        tmp_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = tmp_dir / name          # sanitized filename — no path traversal
        tmp_path.write_bytes(data)

        tags = _read_tags(tmp_path, name)
        fmt = ext.lstrip(".") if ext.lstrip(".") in ("mp3", "flac") else "mp3"

        track = Track(
            provider="upload",
            source_id=h,
            title=tags["title"],
            artist=tags["artist"],
            album=tags.get("album"),
            year=tags.get("year"),
            duration=tags.get("duration"),
        )
        from ingest.organizer import get_current_layout
        req = DownloadRequest(
            track=track,
            format=fmt,
            layout=await get_current_layout(),
            source_file=str(tmp_path),
            store_to=[s for s in store_to.split(",") if s],
            label_id=label_id,
        )
        task = download_manager.enqueue(req, user_id=user_id)
        results.append({"status": "queued", "filename": raw_name, "task_id": task.task_id})

    return results
