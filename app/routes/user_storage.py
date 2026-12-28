from __future__ import annotations

import asyncio
import gzip
import json
import logging
import sqlite3
import time
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel
import aiosqlite

from auth import AuthUser, require_user
import body_limits
import edition
from body_limits import read_body_capped
from db import get_db
from json_etag import etag_of, matches as etag_matches

router = APIRouter(tags=["user_storage"])
log = logging.getLogger(__name__)


async def _demo_over_quota(db: aiosqlite.Connection, user_id: int, new_len: int, device_id: str | None = None) -> bool:
    """Demo accounts are free: everything one stores, all devices together, is capped.
    device_id None = the shared row is being written; else that device's row."""
    if not edition.is_demo():
        return False
    row = await (await db.execute(
        "SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM user_device_storage WHERE user_id = ? AND device_id IS NOT ?",
        (user_id, device_id),
    )).fetchone()
    used = int(row["n"] or 0)
    if device_id is not None:
        row = await (await db.execute(
            "SELECT COALESCE(LENGTH(data), 0) AS n FROM user_storage WHERE user_id = ?", (user_id,),
        )).fetchone()
        used += int(row["n"] or 0) if row else 0
    return used + new_len > body_limits.DEMO_STORAGE_QUOTA_BYTES


class UserStorageBody(BaseModel):
    data: dict
    client_ts: int | None = None
    # Last server updated_at the client observed. Used for conflict detection so
    # both sides of the comparison are server-clock — immune to client/server
    # wall-clock skew (e.g. Docker host time drift).
    server_ts: int | None = None


def _sqlite_timestamp_to_ms(value: str | None) -> int:
    if not value:
        return 0
    try:
        dt = datetime.strptime(value, "%Y-%m-%d %H:%M:%S")
    except ValueError:
        try:
            dt = datetime.fromisoformat(value)
        except Exception:
            return 0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


@router.get("/api/user/storage")
async def get_user_storage(
    request: Request,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    _t0 = time.monotonic()
    row = await (await db.execute("SELECT data, updated_at FROM user_storage WHERE user_id = ?", (user.id,))).fetchone()
    _tDb = time.monotonic()
    if not row or not row["data"]:
        log.info("LibPerf GET /api/user/storage db=%.3fs empty", _tDb - _t0)
        return {"data": {}, "updated_at": 0}

    # Stream raw JSON straight from DB. Skips json.loads + FastAPI re-serialize,
    # which on multi-MB payloads (e.g. large player queue) blocks the event loop
    # for ~1.5s and starves parallel requests like /api/library/roots.
    data_raw = row["data"]
    if isinstance(data_raw, bytes):
        data_bytes = data_raw
    else:
        data_bytes = data_raw.encode("utf-8")
    # Quick sanity check: must be a JSON object. If corrupted, fall back to empty.
    if not data_bytes or data_bytes[:1] not in (b"{", b"["):
        log.warning("user_storage: stored data is not JSON object/array; returning empty")
        return {"data": {}, "updated_at": _sqlite_timestamp_to_ms(row["updated_at"])}

    updated_at = _sqlite_timestamp_to_ms(row["updated_at"])
    body = b'{"data":' + data_bytes + b',"updated_at":' + str(updated_at).encode("ascii") + b"}"
    _tBuild = time.monotonic()

    # Compressed here, so the shared ETag middleware skips it: tag the plain body
    # before gzip, and an unchanged payload costs neither the gzip nor the bytes.
    etag = etag_of(body)
    cache_headers = {"ETag": etag, "Cache-Control": "no-cache, private"}
    if etag_matches(request.headers.get("if-none-match", ""), etag):
        return Response(status_code=304, headers=cache_headers)

    # Compress on a worker thread so the event loop stays free for parallel
    # requests (e.g. /api/library/roots). SelectiveGZipMiddleware skips this
    # path; we set Content-Encoding ourselves.
    accept = request.headers.get("accept-encoding", "")
    if "gzip" in accept.lower() and len(body) >= 1024:
        compressed = await asyncio.to_thread(gzip.compress, body, 1)
        _tGz = time.monotonic()
        log.info(
            "LibPerf GET /api/user/storage db=%.3fs build=%.3fs gzip=%.3fs bytes=%d→%d",
            _tDb - _t0, _tBuild - _tDb, _tGz - _tBuild, len(body), len(compressed),
        )
        return Response(
            content=compressed,
            media_type="application/json",
            headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding", **cache_headers},
        )
    log.info(
        "LibPerf GET /api/user/storage db=%.3fs build=%.3fs bytes=%d (no gzip)",
        _tDb - _t0, _tBuild - _tDb, len(body),
    )
    return Response(content=body, media_type="application/json", headers=cache_headers)


@router.post("/api/user/storage")
async def save_user_storage(
    request: Request,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    async def _exec_retry(sql: str, params: tuple = ()) -> None:
        for attempt in range(6):
            try:
                await db.execute(sql, params)
                return
            except sqlite3.OperationalError as e:
                if "database is locked" not in str(e).lower():
                    raise
                if attempt >= 5:
                    raise
                await asyncio.sleep(0.05 * (2 ** attempt))

    async def _commit_retry() -> None:
        for attempt in range(6):
            try:
                await db.commit()
                return
            except sqlite3.OperationalError as e:
                if "database is locked" not in str(e).lower():
                    raise
                if attempt >= 5:
                    raise
                await asyncio.sleep(0.05 * (2 ** attempt))

    async def _fetchone_retry(sql: str, params: tuple = ()):
        for attempt in range(6):
            try:
                return await (await db.execute(sql, params)).fetchone()
            except sqlite3.OperationalError as e:
                if "database is locked" not in str(e).lower():
                    raise
                if attempt >= 5:
                    raise
                await asyncio.sleep(0.05 * (2 ** attempt))

    async with body_limits.parse_slot():
        raw = await read_body_capped(request)
        try:
            body_dict = await asyncio.to_thread(json.loads, raw)
            body = UserStorageBody(**body_dict)
        except Exception:
            raise HTTPException(400, "Invalid storage payload")

    existing = await _fetchone_retry(
        "SELECT data, updated_at FROM user_storage WHERE user_id = ?",
        (user.id,),
    )

    # Conflict only when the stored copy is newer than the baseline this client
    # last read (server_ts) — both server-clock, so host/browser time skew can't
    # trip it. The +1000 slack absorbs CURRENT_TIMESTAMP's second-truncation.
    # No server_ts (first save) => can't judge staleness; the write is accepted
    # but its preferences are MERGED key-by-key below instead of replacing the
    # stored set, so a backgrounded device can't roll another one back.
    # Checked BEFORE parsing the stored blob: the 409 path must stay cheap, and
    # the client only reads updated_at from it — never echo the multi-MB data.
    if existing and body.server_ts:
        existing_ts = _sqlite_timestamp_to_ms(existing["updated_at"])
        if existing_ts > body.server_ts + 1000:
            return JSONResponse(
                {"ok": False, "conflict": True, "updated_at": existing_ts},
                status_code=409,
            )

    incoming_data = body.data
    incoming_session = incoming_data.get("session") if isinstance(incoming_data, dict) else None
    incoming_prefs = incoming_data.get("preferences") if isinstance(incoming_data, dict) else None
    if (
        not body.server_ts
        and existing and existing["data"]
        and isinstance(incoming_data, dict)
        and isinstance(incoming_prefs, dict)
    ):
        try:
            stored = await asyncio.to_thread(json.loads, existing["data"])
        except Exception:
            stored = {}
        stored_prefs = stored.get("preferences") if isinstance(stored, dict) else None
        if isinstance(stored_prefs, dict):
            incoming_data = dict(incoming_data)
            incoming_data["preferences"] = {**stored_prefs, **incoming_prefs}
            incoming_session = incoming_data.get("session")
    # Parse the stored blob only when the delta-merge path needs it, off the
    # event loop — json.loads on a multi-MB queue blocks audio streaming.
    if (
        existing and existing["data"]
        and isinstance(incoming_data, dict)
        and isinstance(incoming_session, dict)
        and "queue" not in incoming_session
    ):
        try:
            existing_data = await asyncio.to_thread(json.loads, existing["data"])
        except Exception:
            existing_data = {}
        existing_session = existing_data.get("session") if isinstance(existing_data, dict) else None
        if isinstance(existing_session, dict):
            incoming_data = dict(incoming_data)
            incoming_data["session"] = {**existing_session, **incoming_session}

    data_json = await asyncio.to_thread(json.dumps, incoming_data)
    if await _demo_over_quota(db, user.id, len(data_json)):
        raise HTTPException(413, "Demo storage quota exceeded")

    await _exec_retry(
        "INSERT INTO user_storage (user_id, data, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) "
        "ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=CURRENT_TIMESTAMP",
        (user.id, data_json),
    )
    await _commit_retry()

    row = await _fetchone_retry("SELECT updated_at FROM user_storage WHERE user_id = ?", (user.id,))
    return {"ok": True, "updated_at": _sqlite_timestamp_to_ms(row["updated_at"]) if row else 0}


# --- Per-device storage (session/queue/position) --------------------------------
# The shared user_storage row above holds only cross-device preferences. The
# player session lives here, keyed by (user_id, device_id), so two devices of
# the same account never collide on it — no optimistic-concurrency 409. An
# explicit device_id (validated to belong to the user) lets one device read
# another's session (the "become device" transfer).


async def _db_exec_retry(db: aiosqlite.Connection, sql: str, params: tuple = ()) -> None:
    for attempt in range(6):
        try:
            await db.execute(sql, params)
            return
        except sqlite3.OperationalError as e:
            if "database is locked" not in str(e).lower() or attempt >= 5:
                raise
            await asyncio.sleep(0.05 * (2 ** attempt))


async def _db_commit_retry(db: aiosqlite.Connection) -> None:
    for attempt in range(6):
        try:
            await db.commit()
            return
        except sqlite3.OperationalError as e:
            if "database is locked" not in str(e).lower() or attempt >= 5:
                raise
            await asyncio.sleep(0.05 * (2 ** attempt))


async def _resolve_device_id(
    request: Request, user: AuthUser, db: aiosqlite.Connection, explicit: str | None
) -> str:
    if explicit:
        # Reading/writing another device's row is allowed only for the caller's
        # OWN devices — must have a session row under this user.
        row = await (await db.execute(
            "SELECT 1 FROM sessions WHERE user_id = ? AND device_id = ? LIMIT 1",
            (user.id, explicit),
        )).fetchone()
        if not row:
            raise HTTPException(403, "Unknown device for this account")
        return explicit
    token = request.cookies.get("sf_session") or ""
    row = await (await db.execute(
        "SELECT device_id FROM sessions WHERE token = ? AND user_id = ?",
        (token, user.id),
    )).fetchone()
    device_id = row["device_id"] if row else None
    if not device_id:
        raise HTTPException(400, "Device is not linked")
    return device_id


@router.get("/api/user/device-storage")
async def get_device_storage(
    request: Request,
    device_id: str | None = None,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    dev = await _resolve_device_id(request, user, db, device_id)
    row = await (await db.execute(
        "SELECT data, updated_at FROM user_device_storage WHERE user_id = ? AND device_id = ?",
        (user.id, dev),
    )).fetchone()
    if not row or not row["data"]:
        return {"data": {}, "updated_at": 0, "device_id": dev}

    data_raw = row["data"]
    data_bytes = data_raw if isinstance(data_raw, bytes) else data_raw.encode("utf-8")
    if not data_bytes or data_bytes[:1] not in (b"{", b"["):
        return {"data": {}, "updated_at": _sqlite_timestamp_to_ms(row["updated_at"]), "device_id": dev}

    updated_at = _sqlite_timestamp_to_ms(row["updated_at"])
    # Stream raw JSON straight from DB (skip json.loads + re-serialize); compress
    # on a worker thread so a multi-MB queue never blocks the event loop.
    body = (
        b'{"data":' + data_bytes
        + b',"updated_at":' + str(updated_at).encode("ascii")
        + b',"device_id":' + json.dumps(dev).encode("utf-8") + b"}"
    )
    accept = request.headers.get("accept-encoding", "")
    if "gzip" in accept.lower() and len(body) >= 1024:
        compressed = await asyncio.to_thread(gzip.compress, body, 1)
        return Response(
            content=compressed,
            media_type="application/json",
            headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"},
        )
    return Response(content=body, media_type="application/json")


@router.post("/api/user/device-storage")
async def save_device_storage(
    request: Request,
    device_id: str | None = None,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    async with body_limits.parse_slot():
        raw = await read_body_capped(request)
        try:
            body_dict = await asyncio.to_thread(json.loads, raw)
            body = UserStorageBody(**body_dict)
        except Exception:
            raise HTTPException(400, "Invalid storage payload")

    dev = await _resolve_device_id(request, user, db, device_id)

    incoming_data = body.data
    incoming_session = incoming_data.get("session") if isinstance(incoming_data, dict) else None
    # Position-only heartbeat (session WITHOUT a queue) merges over the stored
    # session so autosaves never serialize the full queue on the client. Only
    # this device writes its own row, so no server_ts / 409 is needed.
    if (
        isinstance(incoming_data, dict)
        and isinstance(incoming_session, dict)
        and "queue" not in incoming_session
    ):
        existing = await (await db.execute(
            "SELECT data FROM user_device_storage WHERE user_id = ? AND device_id = ?",
            (user.id, dev),
        )).fetchone()
        if existing and existing["data"]:
            try:
                existing_data = await asyncio.to_thread(json.loads, existing["data"])
            except Exception:
                existing_data = {}
            existing_session = existing_data.get("session") if isinstance(existing_data, dict) else None
            if isinstance(existing_session, dict):
                incoming_data = dict(incoming_data)
                incoming_data["session"] = {**existing_session, **incoming_session}

    data_json = await asyncio.to_thread(json.dumps, incoming_data)
    if await _demo_over_quota(db, user.id, len(data_json), dev):
        raise HTTPException(413, "Demo storage quota exceeded")
    await _db_exec_retry(
        db,
        "INSERT INTO user_device_storage (user_id, device_id, data, updated_at) "
        "VALUES (?, ?, ?, CURRENT_TIMESTAMP) "
        "ON CONFLICT(user_id, device_id) DO UPDATE SET data=excluded.data, updated_at=CURRENT_TIMESTAMP",
        (user.id, dev, data_json),
    )
    await _db_commit_retry(db)

    row = await (await db.execute(
        "SELECT updated_at FROM user_device_storage WHERE user_id = ? AND device_id = ?",
        (user.id, dev),
    )).fetchone()
    return {"ok": True, "updated_at": _sqlite_timestamp_to_ms(row["updated_at"]) if row else 0, "device_id": dev}
