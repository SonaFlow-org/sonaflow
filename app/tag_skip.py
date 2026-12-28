"""Answers the first request of an MP3 from its audio, past the ID3 tag.

An embedded cover is 100 KB and more, and the player waited for it before the first
sound. Content-Range tells the page where the answer begins; it takes the tag later.
"""
import asyncio

from fastapi.responses import FileResponse

HEADER = "x-sf-skip-tag"
# A smaller tag costs less than the extra request for it.
MIN_TAG = 32 * 1024


def tag_size(path: str) -> int:
    with open(path, "rb") as f:
        head = f.read(10)
        if len(head) < 10 or head[:3] != b"ID3" or any(b & 0x80 for b in head[6:10]):
            return 0
        size = 10 + (head[6] << 21 | head[7] << 14 | head[8] << 7 | head[9]) + (10 if head[5] & 0x10 else 0)
        return size if size < f.seek(0, 2) else 0


async def apply(request, response) -> None:
    """Moves "bytes=0-N" of a page that asked for it to the same length after the tag."""
    span = request.headers.get("range", "")
    if (request.headers.get(HEADER) != "1" or not span.startswith("bytes=0-")
            or not isinstance(response, FileResponse) or not str(response.path).lower().endswith(".mp3")):
        return
    last = span.removeprefix("bytes=0-")
    if not (last.isascii() and last.isdigit()):
        return
    try:
        skip = await asyncio.to_thread(tag_size, str(response.path))
    except OSError:
        return
    if skip < MIN_TAG:
        return
    # FileResponse reads the range from this scope.
    request.scope["headers"] = [
        (k, f"bytes={skip}-{skip + int(last)}".encode()) if k == b"range" else (k, v)
        for k, v in request.scope["headers"]
    ]
