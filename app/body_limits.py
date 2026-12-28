"""Bounded request bodies: a small gzip bomb or an oversized upload must end in
413, not in the container's OOM kill."""
from __future__ import annotations

import asyncio
import contextlib
import zlib

from fastapi import HTTPException, Request

import edition

GZIP_MAX_RAW_BYTES = 32 * 1024 * 1024
GZIP_MAX_INFLATED_BYTES = 64 * 1024 * 1024
# The public demo: any visitor with a free account can send these, and the
# container has 1 GB. Two parses at a time keep a burst of big bodies in memory.
DEMO_MAX_RAW_BYTES = 4 * 1024 * 1024
DEMO_MAX_INFLATED_BYTES = 16 * 1024 * 1024
DEMO_STORAGE_QUOTA_BYTES = 32 * 1024 * 1024
_demo_parse = asyncio.Semaphore(2)


def max_raw() -> int:
    return DEMO_MAX_RAW_BYTES if edition.is_demo() else GZIP_MAX_RAW_BYTES


def max_inflated() -> int:
    return DEMO_MAX_INFLATED_BYTES if edition.is_demo() else GZIP_MAX_INFLATED_BYTES


def parse_slot():
    """Bounds concurrent parsing of large bodies in the demo; free elsewhere."""
    return _demo_parse if edition.is_demo() else contextlib.nullcontext()


def gunzip_capped(data: bytes) -> bytes:
    limit = max_inflated()
    d = zlib.decompressobj(16 + zlib.MAX_WBITS)
    out = d.decompress(data, limit + 1)
    if len(out) > limit or d.unconsumed_tail:
        raise ValueError("inflated body exceeds limit")
    return out + d.flush()


async def read_body_capped(request: Request) -> bytes:
    """The request body, inflated when sent gzipped, within the limits above."""
    raw = bytearray()
    limit = max_raw()
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > limit:
            raise HTTPException(413, "Request body too large")
    if request.headers.get("Content-Encoding", "").lower() != "gzip":
        return bytes(raw)
    try:
        return await asyncio.to_thread(gunzip_capped, bytes(raw))
    except ValueError:
        raise HTTPException(413, "Decompressed request body too large")
    except Exception:
        raise HTTPException(400, "Invalid storage payload")
