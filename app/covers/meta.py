"""Turning a library row into something printable.

Tags in a real collection are unreliable: encodings destroyed on write, empty
artists, titles that are actually file names. This module picks the best
available source for each line, in order, and hands the renderer text that is
worth setting in type.
"""
from pathlib import Path

from .render import CoverMeta
from .seed import album_key, split_filename
from .typography import clean_text


def _first(*candidates: str | None, max_len: int = 44) -> str:
    for candidate in candidates:
        cleaned = clean_text(candidate, max_len)
        if cleaned:
            return cleaned
    return ""


def meta_for(row) -> CoverMeta:
    """Build cover metadata from a local_library_tracks row (or any mapping with
    artist / album / title / filename / folder_path / rel_path)."""
    def field(name: str):
        try:
            return row[name]
        except (KeyError, IndexError, TypeError):
            return None

    file_artist, file_title = split_filename(field("filename"))
    folder = Path(str(field("folder_path") or "")).name

    artist = _first(field("artist"), file_artist, folder, max_len=34)
    title = _first(field("album"), field("title"), file_title, folder)

    return CoverMeta(
        key=album_key(field("artist"), field("album"), field("folder_path"),
                      field("rel_path"), field("filename")),
        artist=artist,
        album=title,
        title=title,
    )
