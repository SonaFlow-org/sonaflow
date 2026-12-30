"""
Library module: source of truth is the downloads folder and local library roots.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import shutil
import tempfile
import threading
from pathlib import Path
from typing import Optional

import aiosqlite
from pydantic import BaseModel, Field, PrivateAttr

from config import settings
import storage
import tagtool
import track_tags
import duration_probe
from text_utils import heal_text

log = logging.getLogger(__name__)

_AUDIO_EXT = {".mp3", ".flac", ".opus", ".aac", ".m4a", ".ogg", ".wav", ".ape", ".avi"}
_PLACEHOLDER_COVER_SIZE = 49343
_PLACEHOLDER_COVER_HASHES: set[str] | None = None


class LibraryTrack(BaseModel):
    source_kind: str = "download"              # download | local_root
    rel_path: str                          # relative to downloads_dir, slash-separated
    filename: str
    size: int
    ext: str                               # "mp3" | "flac"
    title: Optional[str] = None
    artist: Optional[str] = None
    album: Optional[str] = None
    year: Optional[int] = None
    duration: Optional[int] = None         # seconds
    bitrate: Optional[int] = None          # kbps
    has_cover: bool = False
    # Link to original provider source if stored
    provider: Optional[str] = None
    source_id: Optional[str] = None
    mtime: float = 0.0
    # DB metadata fields (enriched in /api/library)
    db_id: Optional[int] = None
    user_id: Optional[int] = None
    user_ids: list[int] = Field(default_factory=list)
    is_18plus: bool = False
    storage_refs: dict[str, str] = Field(default_factory=dict)
    library_root_id: Optional[int] = None
    library_root_name: Optional[str] = None
    library_rel_path: Optional[str] = None
    folder_path: Optional[str] = None
    file_url: Optional[str] = None
    download_url: Optional[str] = None
    cover_url: Optional[str] = None
    cache_key: Optional[str] = None
    file_hash: Optional[str] = None
    sidecar_cover_rel_path: Optional[str] = None
    sidecar_cover_mtime: Optional[float] = None
    sidecar_cover_size: Optional[int] = None
    has_embeddings_clap: bool = False
    has_embeddings_embed: bool = False
    # Artwork we drew ourselves. has_cover is also set for these so every client
    # renders them without changes; this flag exists for the UI badge and stats.
    has_generated_cover: bool = False
    cover_seed: Optional[str] = None
    # Content identity of the artwork (sha256[:20] of the image bytes): tracks
    # with identical art share it, so the client fetches the picture once.
    cover_hash: Optional[str] = None
    # Generated cover's file_rel — album-shared identity for the same reason.
    cover_file: Optional[str] = None
    # Genre, track and disc number on their way to track_tags; private, so no response carries them
    _tags: tuple = PrivateAttr(default=(None, None, None))



def _row_to_track(row) -> Optional[LibraryTrack]:
    """Build a LibraryTrack from a downloads row; verify the file still exists."""
    if not row:
        return None
    rel = row["file_path"]
    base = settings.downloads_dir.resolve()
    target = (base / rel).resolve()
    try:
        target.relative_to(base)
    except ValueError:
        return None
    if not target.is_file():
        return None
    return LibraryTrack(
        rel_path=rel,
        filename=Path(rel).name,
        size=row["file_size"] or 0,
        ext=(row["format"] or Path(rel).suffix.lstrip(".")).lower(),
        title=row["title"], artist=row["artist"], album=row["album"],
        year=row["year"], duration=row["duration"],
        storage_refs=storage.parse_refs(row["storage_refs"]),
        file_hash=row["file_hash"],
    )


_DOWNLOAD_COLS = (
    "file_path, title, artist, album, year, duration, format, "
    f"file_size, {storage.REFS_OF_DOWNLOAD} AS storage_refs, file_hash"
)


async def find_by_source(provider: str, source_id: str) -> Optional[LibraryTrack]:
    """Find a downloaded track by its original source (DB lookup, no disk scan)."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        row = await (await db.execute(
            f"""SELECT {_DOWNLOAD_COLS} FROM downloads
                WHERE provider = ? AND source_id = ?
                  AND file_path IS NOT NULL AND file_path NOT LIKE 'local-root:%'
                ORDER BY id DESC LIMIT 1""",
            (provider, source_id),
        )).fetchone()
    return _row_to_track(row)


def _metadata_key(artist: str | None, title: str | None) -> str:
    a = (artist or "").lower().strip()
    t = (title or "").lower().strip()
    a = re.sub(r"\s+", " ", a)
    t = re.sub(r"\s+", " ", t)
    return f"{a}:{t}"


async def find_by_metadata(artist: str | None, title: str | None) -> Optional[LibraryTrack]:
    """Find a local track by normalized artist/title key (DB lookup, no disk scan)."""
    key = _metadata_key(artist, title)
    if not key or key == ":":
        return None
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        rows = await (await db.execute(
            f"""SELECT {_DOWNLOAD_COLS} FROM downloads
                WHERE file_path IS NOT NULL AND file_path NOT LIKE 'local-root:%'"""
        )).fetchall()
    for r in rows:
        if _metadata_key(r["artist"], r["title"]) == key:
            t = _row_to_track(r)
            if t:
                return t
    return None


async def load_track_rel(rel_path: str) -> Optional[LibraryTrack]:
    """Read a single track by relative path (for targeted DB updates)."""
    base = settings.downloads_dir.resolve()
    target = (base / rel_path).resolve()
    try:
        target.relative_to(base)
    except ValueError:
        return None
    if not target.is_file() or target.suffix.lower() not in _AUDIO_EXT:
        return None
    return await asyncio.to_thread(_read_track, target, base)


_TAG_UNSET = object()


def _read_track(path: Path, root: Path, tag_row=_TAG_UNSET) -> LibraryTrack:
    """tag_row: the tagtool row a bulk scan already read for this file (None =
    unreadable); left unset, the file is asked for its own."""
    stat = path.stat()
    rel = path.relative_to(root).as_posix()
    ext = path.suffix.lower().lstrip(".")

    tr = LibraryTrack(
        rel_path=rel,
        filename=path.name,
        size=stat.st_size,
        ext=ext,
        mtime=stat.st_mtime,
    )

    try:
        # One reader for every format: the tagtool binary sniffs the container
        # itself, so an extension list here cannot leave a format unread.
        _apply_tags(path, tr, stat, tagtool.read_one(path) if tag_row is _TAG_UNSET else tag_row)
    except Exception as e:
        log.debug("library: tags read failed for %s: %s", path, e)

    # Fallback: parse title from filename if tags are missing
    if not tr.title:
        stem = heal_text(path.stem)
        # Pattern: "Artist - Title" or "NN - Title"
        if " - " in stem:
            left, right = stem.split(" - ", 1)
            if left.strip().isdigit():  # "01 - Title"
                tr.title = right.strip()
            else:
                tr.artist = tr.artist or left.strip()
                tr.title = right.strip()
        else:
            tr.title = stem

    # Text sanitization
    tr.title = heal_text(tr.title)
    tr.artist = heal_text(tr.artist)
    tr.album = heal_text(tr.album)

    # File hash calculation
    tr.file_hash = calculate_fast_hash(path)

    # Estimate bitrate if not provided by tags (size in bytes, duration in seconds)
    if tr.duration and tr.size and not tr.bitrate:
        tr.bitrate = int((tr.size * 8) / (tr.duration * 1000))

    return tr


def calculate_fast_hash(path: Path) -> str:
    """Fast hash: size + first 256KB MD5."""
    try:
        stat = path.stat()
        size = stat.st_size
        if size == 0:
            return "empty"

        with open(path, "rb") as f:
            chunk = f.read(256 * 1024)

        h = hashlib.md5()
        h.update(chunk)
        return f"{h.hexdigest()}:{size}"
    except Exception:
        return ""


def meta_dedup_key(artist: str | None, title: str | None) -> str:
    """Mirror of the client _dlKey: lowercase + collapsed whitespace; empty
    artist+title yields the neutral ":" which callers skip."""
    a = " ".join((artist or "").lower().split())
    t = " ".join((title or "").lower().split())
    return f"{a}:{t}"


def _placeholder_cover_hashes() -> set[str]:
    global _PLACEHOLDER_COVER_HASHES
    if _PLACEHOLDER_COVER_HASHES is not None:
        return _PLACEHOLDER_COVER_HASHES

    hashes: set[str] = set()
    for rel in ("static/img/logo.webp",):
        try:
            data = (Path(__file__).parent / rel).read_bytes()
        except Exception:
            continue
        if len(data) == _PLACEHOLDER_COVER_SIZE:
            hashes.add(hashlib.sha256(data).hexdigest())
    _PLACEHOLDER_COVER_HASHES = hashes
    return hashes


def _is_placeholder_cover(data: bytes | bytearray | memoryview | None) -> bool:
    if not data:
        return True
    raw = bytes(data)
    if len(raw) != _PLACEHOLDER_COVER_SIZE:
        return False
    hashes = _placeholder_cover_hashes()
    if hashes:
        return hashlib.sha256(raw).hexdigest() in hashes
    return True


def _is_placeholder_digest(digest: str, size: int) -> bool:
    """Same rule as _is_placeholder_cover, from a digest instead of the bytes."""
    if not digest or size != _PLACEHOLDER_COVER_SIZE:
        return False
    hashes = _placeholder_cover_hashes()
    return digest in hashes if hashes else True


def _has_real_cover(data: bytes | bytearray | memoryview | None) -> bool:
    return bool(data) and not _is_placeholder_cover(data)


def _cover_hash_of(data) -> str:
    return hashlib.sha256(bytes(data)).hexdigest()[:20]


# What rows indexed before 1.0.40 carry when the file's picture block is empty.
EMPTY_COVER_HASH = _cover_hash_of(b"")


def _apply_embedded_cover(tr: LibraryTrack, candidates) -> None:
    """First real image among candidates sets has_cover + its content hash."""
    for data in candidates:
        if _has_real_cover(data):
            tr.has_cover = True
            tr.cover_hash = _cover_hash_of(data)
            return


# One sidecar file serves a whole folder; hash it once, not once per track.
_sidecar_hash_memo: dict[tuple[str, float, int], str] = {}
_sidecar_hash_lock = threading.Lock()


def _sidecar_cover_hash(sidecar: Path, stat) -> str | None:
    key = (str(sidecar), stat.st_mtime, stat.st_size)
    with _sidecar_hash_lock:
        if len(_sidecar_hash_memo) > 8192:
            _sidecar_hash_memo.clear()
        cached = _sidecar_hash_memo.get(key)
    if cached is None:
        try:
            data = sidecar.read_bytes()
        except OSError:
            return None
        cached = _cover_hash_of(data) if _has_real_cover(data) else ""
        with _sidecar_hash_lock:
            _sidecar_hash_memo[key] = cached
    return cached or None


# Sidecar covers: folder-level image next to the audio file.
# Convention used by EAC/XLD/Picard/foobar2000/Plex/Kodi/Jellyfin and most
# albums. Lookup is scoped to the audio file's parent and to
# one level of common art subfolders (Covers/, Artwork/, Scans/).
# Names are tried in priority order, case-insensitive.
_SIDECAR_COVER_STEMS = ("cover", "folder", "front", "album", "orig")
_SIDECAR_COVER_EXTS = (".jpg", ".jpeg", ".png", ".webp")
_SIDECAR_COVER_SUBDIRS = ("covers", "artwork", "artworks", "scans", "scan", "art", "images")
_SIDECAR_COVER_MIMES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}


def _scan_dir_for_cover(directory: Path) -> Path | None:
    try:
        entries = {p.name.lower(): p for p in directory.iterdir() if p.is_file()}
    except OSError:
        return None
    for stem in _SIDECAR_COVER_STEMS:
        for ext in _SIDECAR_COVER_EXTS:
            hit = entries.get(f"{stem}{ext}")
            if hit:
                return hit
    return None


def find_dir_cover(directory: Path) -> Path | None:
    """Folder art for one directory: next to the files, else in an art subfolder."""
    if not directory.is_dir():
        return None
    hit = _scan_dir_for_cover(directory)
    if hit:
        return hit
    try:
        subdirs = [p for p in directory.iterdir() if p.is_dir() and p.name.lower() in _SIDECAR_COVER_SUBDIRS]
    except OSError:
        return None
    for sub in subdirs:
        hit = _scan_dir_for_cover(sub)
        if hit:
            return hit
    return None


def _find_sidecar_cover(audio_path: Path) -> Path | None:
    return find_dir_cover(audio_path.parent)


def _has_sidecar_cover(audio_path: Path) -> bool:
    return _find_sidecar_cover(audio_path) is not None


def apply_sidecar_cover_metadata(path: Path, root: Path, tr: LibraryTrack, sidecar=_TAG_UNSET) -> None:
    """sidecar: folder art a scan already located for this directory (None =
    none); left unset, the directory is searched for this one file."""
    if sidecar is _TAG_UNSET:
        sidecar = _find_sidecar_cover(path)
    if not sidecar:
        return
    try:
        stat = sidecar.stat()
        tr.sidecar_cover_rel_path = sidecar.relative_to(root).as_posix()
        tr.sidecar_cover_mtime = stat.st_mtime
        tr.sidecar_cover_size = stat.st_size
        tr.has_cover = True
    except OSError:
        return
    tr.cover_hash = _sidecar_cover_hash(sidecar, stat)


def _read_sidecar_cover(audio_path: Path) -> tuple[bytes, str] | None:
    sidecar = _find_sidecar_cover(audio_path)
    if not sidecar:
        return None
    try:
        data = sidecar.read_bytes()
    except OSError:
        return None
    if not _has_real_cover(data):
        return None
    mime = _SIDECAR_COVER_MIMES.get(sidecar.suffix.lower(), "image/jpeg")
    return data, mime


def apply_tag_row(tr: LibraryTrack, row: dict, stat=None) -> None:
    """Fill a track from one tagtool row."""
    tr._tags = track_tags.from_row(row)
    if row.get("duration"):
        tr.duration = int(row["duration"])
    bitrate = row.get("bitrate")
    if bitrate:
        tr.bitrate = int(bitrate)
    elif stat is not None and tr.duration:
        # Some containers state no bitrate; the file size still tells us one.
        tr.bitrate = int((stat.st_size * 8) / (tr.duration * 1000))

    if row.get("title"):
        tr.title = heal_text(row["title"])
    if row.get("artist"):
        tr.artist = heal_text(row["artist"])
    if row.get("album"):
        tr.album = heal_text(row["album"])
    year = str(row.get("year") or "")
    if year[:4].isdigit():
        tr.year = int(year[:4])

    # A picture block may be there with no bytes in it: that is no cover.
    digest = row.get("cover_sha256") if row.get("cover_bytes") else None
    if digest and not _is_placeholder_digest(digest, row.get("cover_bytes") or 0):
        tr.has_cover = True
        tr.cover_hash = digest[:20]

    src = row.get("source") or ""
    if ":" in src:
        tr.provider, tr.source_id = src.split(":", 1)


def _read_tags(path: Path, tr: LibraryTrack, stat) -> None:
    _apply_tags(path, tr, stat, tagtool.read_one(path))


def _apply_tags(path: Path, tr: LibraryTrack, stat, row) -> None:
    if row:
        apply_tag_row(tr, row, stat)
    if not tr.duration:
        # Video containers (bonus material inside album folders) and the odd
        # damaged file carry no readable tags; ffprobe still knows how long they
        # are. One extra process, and only for the files that got nothing.
        seconds = duration_probe.probe_seconds(path)
        if seconds:
            tr.duration = seconds
            if stat is not None and not tr.bitrate:
                tr.bitrate = int((stat.st_size * 8) / (seconds * 1000))


async def delete_track(rel_path: str) -> bool:
    """Delete one file and prune empty parent dirs up to downloads_dir."""
    return await asyncio.to_thread(_delete_track_sync, rel_path)


def _delete_track_sync(rel_path: str) -> bool:
    base = settings.downloads_dir.resolve()
    target = (base / rel_path).resolve()
    try:
        target.relative_to(base)
    except ValueError:
        return False
    if not target.is_file():
        return False
    try:
        target.unlink()
    except Exception as e:
        log.warning("library: delete failed %s: %s", target, e)
        return False
    parent = target.parent
    while parent != base and parent.is_dir():
        try:
            next(parent.iterdir())
            break
        except StopIteration:
            try:
                parent.rmdir()
            except Exception:
                break
            parent = parent.parent
    return True


def _wipe(folder: Path, keep: set[Path]) -> int:
    count = 0
    for child in list(folder.iterdir()):
        if child in keep or os.path.ismount(child):
            continue
        try:
            if child.is_dir() and not child.is_symlink():
                count += _wipe(child, keep)
                if not any(child.iterdir()):
                    child.rmdir()
            else:
                child.unlink()
                count += 1
        except OSError as e:
            log.warning("clear: %s stays: %s", child, e)
    return count


async def clear_all(keep: set[Path] = frozenset()) -> int:
    """Delete everything in downloads_dir except `keep` and mounted folders. Returns the number of files."""
    base = settings.downloads_dir.resolve()
    if not base.exists():
        return 0
    return await asyncio.to_thread(_wipe, base, keep)


async def extract_cover(rel_path: str) -> tuple[bytes, str] | None:
    """Extract embedded cover from file. Return (bytes, mime) or None."""
    base = settings.downloads_dir.resolve()
    target = (base / rel_path).resolve()
    try:
        target.relative_to(base)
    except ValueError:
        return None
    if not target.is_file():
        return None

    ext = target.suffix.lower()
    return await asyncio.to_thread(_extract_cover_sync, target, ext)



def _extract_cover_sync(path: Path, ext: str, *, include_sidecar: bool = False) -> tuple[bytes, str] | None:
    embedded = _extract_embedded_cover_sync(path, ext)
    if embedded:
        return embedded
    if include_sidecar:
        return _read_sidecar_cover(path)
    return None


def _extract_embedded_cover_sync(path: Path, ext: str) -> tuple[bytes, str] | None:
    """The embedded picture, or None. `ext` is kept for the call signature: the
    binary decides the format from the file itself."""
    tmp = None
    try:
        fd, tmp = tempfile.mkstemp(suffix=".cover")
        os.close(fd)
        mime = tagtool.get_cover(path, tmp)
        if not mime:
            return None
        data = Path(tmp).read_bytes()
        if not _has_real_cover(data):
            return None
        return data, mime or "image/jpeg"
    except Exception as e:
        log.debug("cover extract failed %s: %s", path, e)
        return None
    finally:
        if tmp:
            try:
                Path(tmp).unlink(missing_ok=True)
            except OSError:
                pass


def invalidate_cache() -> None:
    """No-op: library is now DB-indexed, there is no in-process scan cache.
    Kept so existing callers (ingest, upload) stay valid."""
    pass
