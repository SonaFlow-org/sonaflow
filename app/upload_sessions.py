"""Uploads sent in pieces: a proxy in front may cap one request body (nginx 1 MB by
default, Cloudflare 100 MB) and a dropped connection must not cost the whole file.

A session is one file. Its bytes go straight to <cache>/uploads/parts/<id>.part, the
offset only grows, and a client that lost an answer asks for the offset and goes on.
Sessions live in memory: after a restart the client starts that file again.
"""
from __future__ import annotations

import asyncio
import logging
import secrets
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import AsyncIterator, Optional

from config import settings

log = logging.getLogger(__name__)

IDLE_SECONDS = 6 * 3600
RESULT_SECONDS = 600         # a finished one answers a repeated last piece
FLUSH_BYTES = 1024 * 1024
FREE_MARGIN = 64 * 1024 * 1024


class UploadRefused(Exception):
    def __init__(self, status: int, reason: str):
        super().__init__(reason)
        self.status = status
        self.reason = reason


@dataclass
class UploadSession:
    id: str
    user_id: int
    name: str
    size: int
    label_id: Optional[int]
    store_to: str
    path: Path
    offset: int = 0
    checked: bool = False
    result: Optional[dict] = None
    touched: float = field(default_factory=time.monotonic)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    writer: object = None


_sessions: dict[str, UploadSession] = {}


def _parts_dir() -> Path:
    return settings.cache_dir / "uploads" / "parts"


def _sweep() -> None:
    now = time.monotonic()
    for sid, s in list(_sessions.items()):
        if now - s.touched > (RESULT_SECONDS if s.result else IDLE_SECONDS):
            _sessions.pop(sid, None)


def _prepare(path: Path, size: int) -> None:
    folder = path.parent
    folder.mkdir(parents=True, exist_ok=True)
    for old in folder.glob("*.part"):
        # Sessions are registered before their file exists, so this look is current.
        if old.stem not in _sessions:
            old.unlink(missing_ok=True)
    if shutil.disk_usage(folder).free < size + FREE_MARGIN:
        raise UploadRefused(507, "space")
    path.touch()


async def open_session(user_id: int, name: str, size: int, label_id: Optional[int], store_to: str) -> UploadSession:
    _sweep()
    sid = secrets.token_hex(16)
    s = UploadSession(sid, user_id, name, size, label_id, store_to, _parts_dir() / f"{sid}.part")
    _sessions[sid] = s
    try:
        await asyncio.to_thread(_prepare, s.path, size)
    except BaseException:
        _sessions.pop(sid, None)
        raise
    return s


def get_session(sid: str, user_id: int) -> UploadSession:
    s = _sessions.get(sid)
    if s is None or s.user_id != user_id:
        raise UploadRefused(404, "unknown")
    s.touched = time.monotonic()
    return s


async def drop_session(s: UploadSession) -> None:
    _sessions.pop(s.id, None)
    s.writer = None
    async with s.lock:
        await asyncio.to_thread(s.path.unlink, missing_ok=True)


def _write_at(path: Path, offset: int, data: bytes) -> None:
    with open(path, "r+b") as f:
        f.seek(offset)
        f.write(data)


async def append(s: UploadSession, offset: int, body: AsyncIterator[bytes]) -> None:
    """Write a piece that starts at offset. What arrived before a break is kept.
    The newest request owns the file: one left hanging by a dead connection stops
    at its next write."""
    me = s.writer = object()
    async with s.lock:
        if offset != s.offset:
            raise UploadRefused(409, "offset")

    async def flush(data: bytes) -> None:
        async with s.lock:
            if s.writer is not me:
                raise UploadRefused(409, "offset")
            if s.offset + len(data) > s.size:
                raise UploadRefused(400, "size")
            try:
                await asyncio.to_thread(_write_at, s.path, s.offset, data)
            except OSError as e:
                log.error("upload: %s cannot be written: %s", s.path, e)
                raise UploadRefused(507, "space") from e
            s.offset += len(data)
            s.touched = time.monotonic()

    buf = bytearray()
    try:
        async for chunk in body:
            buf += chunk
            if len(buf) >= FLUSH_BYTES:
                data, buf = bytes(buf), bytearray()
                await flush(data)
    except UploadRefused:
        raise
    except Exception:
        if buf:
            await flush(bytes(buf))
        raise
    if buf:
        await flush(bytes(buf))
