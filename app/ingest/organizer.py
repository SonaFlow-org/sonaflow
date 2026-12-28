r"""
File layout into folders.

Schemes:
- flat:          Artist - Title.ext                  — single folder, Windows-friendly default.
- artist:        Artist/Title.ext                    — grouped by artist.
- artist_album:  Artist/Album/Title.ext              — Artist/Album without track number.
- navidrome:     Artist/Album/NN - Title.ext         — what Navidrome expects for album scanning.
- album:         Album/Title.ext                     — grouped by album (compilations).

Names are normalized for cross-platform compatibility (/ \ : * etc. are stripped).
"""
from __future__ import annotations

import re
from pathlib import Path

from models import Track

# Characters forbidden in filenames across Windows/macOS/Linux combined
_FORBIDDEN = re.compile(r'[\\/:*?"<>|]')

LAYOUT_CHOICES: tuple[str, ...] = ("flat", "artist", "artist_album", "navidrome", "album")
DEFAULT_LAYOUT = "flat"


async def get_current_layout() -> str:
    """Read the admin-configured default layout, normalised to a known choice."""
    import cache
    val = await cache.get_setting("default_layout", DEFAULT_LAYOUT)
    return val if val in LAYOUT_CHOICES else DEFAULT_LAYOUT


def safe(name: str, max_len: int = 80) -> str:
    name = (name or "").strip()
    name = _FORBIDDEN.sub("_", name)
    # Multiple underscores/spaces → single
    name = re.sub(r"\s+", " ", name)
    name = re.sub(r"_+", "_", name)
    name = name.strip(" ._")
    if not name:
        name = "Unknown"
    if len(name) > max_len:
        name = name[:max_len].rstrip()
    return name


def build_dest_path(track: Track, base: Path, layout: str, track_number: int = 0) -> Path:
    """
    Returns the path WITHOUT extension (whoever writes the file adds it).
    """
    artist = safe(track.artist)
    title = safe(track.title)
    album = safe(track.album) if track.album else "Singles"

    if layout == "artist":
        return base / artist / title
    if layout == "artist_album":
        return base / artist / album / title
    if layout == "navidrome":
        prefix = f"{track_number:02d} - " if track_number else ""
        return base / artist / album / f"{prefix}{title}"
    if layout == "album":
        return base / album / title
    # flat (default / fallback)
    return base / f"{artist} - {title}"
