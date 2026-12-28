"""
Endpoints for managing user's own devices (sessions).

Unlike admin /api/admin/users/{id}/sessions, these are accessible to regular
users and only expose their own sessions.
"""
from __future__ import annotations

from typing import Optional

import secrets

import aiosqlite
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from auth import AuthUser, require_user
from db import get_db
from device_bus import device_bus

router = APIRouter(prefix="/api/devices", tags=["devices"])


class RenameRequest(BaseModel):
    device_name: str = Field(..., min_length=1, max_length=64)


@router.get("/me")
async def list_my_devices(
    request: Request,
    user: AuthUser = Depends(require_user),
):
    """List all sessions of current user with online flags."""
    current_token = request.cookies.get("sf_session")
    return await device_bus.list_devices(user.id, current_token=current_token)


@router.patch("/me/{token_short}")
async def rename_my_device(
    token_short: str,
    body: RenameRequest,
    request: Request,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Rename own device (by token_short — first 16 hex characters).

    Account-in-account: each device renames only itself —
    server verification matches token_short against cookie sf_session.
    """
    if len(token_short) < 8 or len(token_short) > 64:
        raise HTTPException(400, "Invalid token_short")
    current_token = request.cookies.get("sf_session") or ""
    if not current_token.startswith(token_short):
        raise HTTPException(403, "Can only rename current device")
    # Find by prefix + check session ownership
    row = await (await db.execute(
        "SELECT token, device_id FROM sessions WHERE user_id = ? AND token LIKE ? LIMIT 1",
        (user.id, token_short + "%"),
    )).fetchone()
    if not row:
        raise HTTPException(404, "Session not found")
    full_token = row["token"]
    device_id = row["device_id"]
    if device_id:
        await db.execute(
            "UPDATE sessions SET device_name = ? WHERE user_id = ? AND device_id = ?",
            (body.device_name, user.id, device_id),
        )
    else:
        await db.execute(
            "UPDATE sessions SET device_name = ? WHERE token = ?",
            (body.device_name, full_token),
        )
    await db.commit()
    # Update in-memory if online
    device_bus.update_info(user.id, full_token, device_name=body.device_name)
    # Broadcast full device_list to all sessions of user — instant sync
    devices_after = await device_bus.list_devices(user.id, current_token=None)
    device_bus.broadcast_user(user.id, {
        "type": "device_list",
        "devices": devices_after,
    })
    return {"ok": True, "device_name": body.device_name}


class DetachRequest(BaseModel):
    device_name: Optional[str] = Field(None, min_length=1, max_length=64)


@router.post("/me/detach")
async def detach_current_device(
    body: DetachRequest,
    request: Request,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Split this session off a device_id shared with another machine.

    Claiming an existing device in the login chooser merges the two: they then
    share per-device settings and the player session. This gives the current
    session a fresh device_id and copies the shared profile into it, so nothing
    is lost — the two simply stop overwriting each other.
    """
    token = request.cookies.get("sf_session") or ""
    row = await (await db.execute(
        "SELECT device_id, device_name, device_kind FROM sessions WHERE user_id = ? AND token = ?",
        (user.id, token),
    )).fetchone()
    if not row:
        raise HTTPException(401, "Session not found")
    old_device_id = row["device_id"]
    new_device_id = secrets.token_hex(16)
    name = (body.device_name or row["device_name"] or "").strip()[:64] or None

    await db.execute(
        "UPDATE sessions SET device_id = ?, device_name = COALESCE(?, device_name) "
        "WHERE user_id = ? AND token = ?",
        (new_device_id, name, user.id, token),
    )
    copied = 0
    if old_device_id:
        # Carry the profile over: the user is separating two machines that were
        # treated as one, not resetting the one in front of them.
        await db.execute(
            """INSERT OR REPLACE INTO user_device_settings (user_id, device_id, key, value, updated_at)
               SELECT user_id, ?, key, value, CURRENT_TIMESTAMP
               FROM user_device_settings WHERE user_id = ? AND device_id = ?""",
            (new_device_id, user.id, old_device_id),
        )
        cur = await db.execute(
            "SELECT COUNT(*) AS n FROM user_device_settings WHERE user_id = ? AND device_id = ?",
            (user.id, new_device_id),
        )
        got = await cur.fetchone()
        copied = got["n"] if got else 0
        await db.execute(
            """INSERT OR REPLACE INTO user_device_storage (user_id, device_id, data, updated_at)
               SELECT user_id, ?, data, CURRENT_TIMESTAMP
               FROM user_device_storage WHERE user_id = ? AND device_id = ?""",
            (new_device_id, user.id, old_device_id),
        )
    await db.commit()

    devices_after = await device_bus.list_devices(user.id, current_token=None)
    device_bus.broadcast_user(user.id, {"type": "device_list", "devices": devices_after})
    return {"ok": True, "device_id": new_device_id, "copied_settings": copied}


@router.delete("/me/offline")
async def revoke_offline_devices(
    request: Request,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Delete all offline sessions of user (online sessions remain untouched)."""
    current_token = request.cookies.get("sf_session")
    online_tokens = device_bus.online_tokens(user.id)
    keep = set(online_tokens)
    if current_token:
        keep.add(current_token)
    rows = await (await db.execute(
        "SELECT token FROM sessions WHERE user_id = ?", (user.id,)
    )).fetchall()
    removed = 0
    for r in rows:
        tk = r["token"]
        if tk in keep:
            continue
        await db.execute("DELETE FROM sessions WHERE token = ?", (tk,))
        removed += 1
    await db.commit()
    # Update all online clients
    devices_after = await device_bus.list_devices(user.id, current_token=None)
    device_bus.broadcast_user(user.id, {"type": "device_list", "devices": devices_after})
    return {"ok": True, "removed": removed}


@router.delete("/me/{token_short}")
async def revoke_my_device(
    token_short: str,
    request: Request,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Revoke session on a specific device (logout)."""
    if len(token_short) < 8 or len(token_short) > 64:
        raise HTTPException(400, "Invalid token_short")
    current_token = request.cookies.get("sf_session")
    row = await (await db.execute(
        "SELECT token, device_id FROM sessions WHERE user_id = ? AND token LIKE ? LIMIT 1",
        (user.id, token_short + "%"),
    )).fetchone()
    if not row:
        raise HTTPException(404, "Session not found")
    full_token = row["token"]
    if current_token and full_token == current_token:
        raise HTTPException(400, "Use /auth/logout to close current session")
    # The list shows one row per device: its older signed-in sessions go with it
    gone = [full_token]
    if row["device_id"]:
        rows = await (await db.execute(
            "SELECT token FROM sessions WHERE user_id = ? AND device_id = ?", (user.id, row["device_id"]),
        )).fetchall()
        gone += [r["token"] for r in rows
                 if r["token"] not in (full_token, current_token) and not device_bus.is_online(user.id, r["token"])]
    await db.executemany("DELETE FROM sessions WHERE token = ?", [(t,) for t in gone])
    await db.commit()
    for t in gone:
        device_bus.kick(t)
        device_bus.broadcast_user(user.id, {"type": "device_revoked", "token_short": t[:16]})
    return {"ok": True}

