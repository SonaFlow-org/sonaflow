"""
Tags and covers through the tagtool binary.
Runs after the file already sits on disk.
"""
from __future__ import annotations

import logging
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Optional

import httpx

import urllib.parse

import image_cache
import tagtool
from models import Track
from text_utils import heal_text

log = logging.getLogger(__name__)

# Formats whose tags this app writes. Anything else keeps its bytes untouched:
# a container we cannot tag is better than one we corrupt.
_TAGGABLE = {".mp3", ".flac", ".ogg", ".opus", ".m4a", ".mp4"}
_COVER_FORMATS = _TAGGABLE | {".wav", ".aac"}


async def fetch_cover(url: Optional[str]) -> Optional[bytes]:
    if not url:
        return None
    try:
        return await image_cache.fetch_bytes(url)
    except Exception as e:
        log.warning("cover fetch failed for %s: %s", url, e)
        return None


async def fetch_fallback_cover(artist: str, title: str) -> Optional[bytes]:
    """Cover art when the provider gave none, from an installed metadata module.

    The core has no lookup service of its own; without such a plugin a track
    simply keeps the generated cover.
    """
    if not artist or not title:
        return None

    try:
        from providers import metadata_lookup
        meta = await metadata_lookup(artist, title)
        url = (meta or {}).get("cover_url")
        if url:
            return await fetch_cover(url)
    except Exception as e:
        log.warning("fallback cover fetch failed for %s - %s: %s", artist, title, e)

    return None


@contextmanager
def _cover_file(cover: bytes):
    """tagtool takes a path, the app holds bytes."""
    tmp = tempfile.NamedTemporaryFile(suffix=".img", delete=False)
    try:
        tmp.write(cover)
        tmp.close()
        yield tmp.name
    finally:
        try:
            Path(tmp.name).unlink(missing_ok=True)
        except OSError:
            pass


def embed_cover(file_path: str | Path, cover_bytes: bytes) -> bool:
    path = Path(file_path)
    if path.suffix.lower() not in _COVER_FORMATS:
        return False
    try:
        with _cover_file(cover_bytes) as cover_path:
            return tagtool.set_cover(path, cover_path)
    except Exception as e:
        log.warning("embed_cover failed for %s: %s", path, e)
        return False


def embed_year(file_path: str | Path, year: int | None) -> bool:
    """Write only the release year into an existing file's tag (used by library
    enrichment). Persisted in the file so a rescan keeps it."""
    if not year:
        return False
    path = Path(file_path)
    if path.suffix.lower() not in _TAGGABLE:
        return False
    return tagtool.write_tags(path, year=year)


def tag_file(path: Path, track: Track, cover: Optional[bytes] = None) -> None:
    if path.suffix.lower() not in _TAGGABLE:
        log.info("tagger: skipping %s (unknown format)", path.name)
        return

    source = None
    if track.provider and track.source_id:
        source = f"{track.provider}:{track.source_id}"

    def _write(cover_path: str | None) -> bool:
        return tagtool.write_tags(
            path,
            title=heal_text(track.title or ""),
            artist=heal_text(track.artist or ""),
            album=heal_text(track.album) if track.album else None,
            year=track.year or None,
            source=source,
            cover_path=cover_path,
        )

    try:
        if cover:
            with _cover_file(cover) as cover_path:
                ok = _write(cover_path)
        else:
            ok = _write(None)
        if not ok:
            log.warning("tagger: tagtool refused %s", path.name)
    except Exception as e:
        log.warning("tagger failed for %s: %s", path, e)
