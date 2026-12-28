from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
import aiosqlite

from auth import AuthUser, require_user, require_permission, hash_password, verify_password
from security import Permission
from db import get_db
import cache

router = APIRouter(tags=["user_settings"])


@router.get("/api/user/settings")
async def get_user_settings(
    user: AuthUser = Depends(require_user),
):
    from config import settings
    
    limit_raw = await cache.get_setting("browser_cache_limit_gb", str(settings.default_browser_cache_limit_gb))
    try:
        limit_gb = float(limit_raw or str(settings.default_browser_cache_limit_gb))
    except (ValueError, TypeError):
        limit_gb = settings.default_browser_cache_limit_gb

    def _to_bool(val):
        return val in ("1", "true", "True", True)

    def _float_setting(raw, default):
        try:
            v = float(raw)
            return v if v > 0 else default
        except (TypeError, ValueError):
            return default

    # Fetch subsonic_token from users table
    async with aiosqlite.connect(settings.database_path) as db:
        db.row_factory = aiosqlite.Row
        row = await (await db.execute("SELECT subsonic_token FROM users WHERE id = ?", (user.id,))).fetchone()
        sub_token = row["subsonic_token"] if row else None

    return {
        "browser_track_cache": _to_bool(await cache.get_setting("browser_track_cache", str(settings.default_browser_track_cache))),
        "browser_cache_limit_gb": limit_gb,
        "browser_image_cache_limit_mb": _float_setting(
            await cache.get_setting("browser_image_cache_limit_mb", str(settings.default_browser_image_cache_limit_mb)),
            settings.default_browser_image_cache_limit_mb),
        "ps_milliseconds": _to_bool(await cache.get_setting("ps_milliseconds", str(settings.default_ps_milliseconds))),
        "visualizer_style": await cache.get_setting("visualizer_style", settings.default_visualizer_style),
        "autoplay": _to_bool(await cache.get_setting("autoplay", str(settings.default_autoplay))),
        "bg_ambient": _to_bool(await cache.get_setting("bg_ambient", str(settings.default_bg_ambient))),
        "search_limit": int(await cache.get_setting("search_limit", str(settings.default_search_limit))),
        "transcoding": _to_bool(await cache.get_setting("transcoding", str(settings.default_transcoding))),
        "waveform": _to_bool(await cache.get_setting("waveform", str(settings.default_waveform))),
        "subsonic_token": sub_token,
    }


@router.post("/api/user/subsonic-token/reset")
async def reset_subsonic_token(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    import secrets
    new_token = secrets.token_hex(16)
    await db.execute("UPDATE users SET subsonic_token = ? WHERE id = ?", (new_token, user.id))
    await db.commit()
    return {"ok": True, "token": new_token}


class PasswordChangeBody(BaseModel):
    current_password: str
    new_password: str


class DeviceSettingBody(BaseModel):
    # Single change (the common case: one toggle, one slider) or a delta batch
    # of several keys — never the whole set, so a volume tick costs one key.
    key: str | None = None
    value: str | None = None
    preferences: dict[str, str] | None = None


# Device preferences are an open set: any "sf_" key the client decides is
# device-scoped is mirrored here so a cache wipe does not reset the device.
# Only the shape is validated — a whitelist here just means every new setting
# has to be declared twice and silently 400s until it is (see sf_dsp_voicing).
DEVICE_KEY_PREFIX = "sf_"
DEVICE_KEY_MAX_LEN = 64
DEVICE_VALUE_MAX_LEN = 32 * 1024
DEVICE_KEYS_MAX = 300
DEVICE_BATCH_MAX = 100

# Device identity is owned by the client's localStorage and the sessions table;
# storing it as a preference would let one device rewrite another's identity.
DEVICE_IDENTITY_KEYS = {
    "sf_device_id",
    "sf_device_name",
    "sf_device_kind",
    "sf_active_device_id",
    "sf_csrf",
}


def _valid_device_key(key: str) -> bool:
    return (
        isinstance(key, str)
        and key.startswith(DEVICE_KEY_PREFIX)
        and len(key) <= DEVICE_KEY_MAX_LEN
        and key not in DEVICE_IDENTITY_KEYS
    )


async def _current_device_id(
    request: Request, user: AuthUser, db: aiosqlite.Connection, explicit: str | None = None
) -> str:
    # An explicit device_id (the "become device" profile switch) is honored only
    # for the caller's OWN devices — it must have a session row under this user.
    if explicit:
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


@router.get("/api/user/device-settings")
async def get_device_settings(
    request: Request,
    device_id: str | None = None,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    dev = await _current_device_id(request, user, db, device_id)
    rows = await (await db.execute(
        "SELECT key, value FROM user_device_settings WHERE user_id = ? AND device_id = ?",
        (user.id, dev),
    )).fetchall()
    return {
        "device_id": dev,
        "preferences": {r["key"]: r["value"] for r in rows if _valid_device_key(r["key"])},
    }


@router.put("/api/user/device-settings")
async def save_device_setting(
    body: DeviceSettingBody,
    request: Request,
    device_id: str | None = None,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    incoming: dict[str, str] = {}
    if body.preferences:
        incoming.update(body.preferences)
    if body.key is not None:
        incoming[body.key] = body.value if body.value is not None else ""
    if not incoming:
        raise HTTPException(400, "No settings to save")
    if len(incoming) > DEVICE_BATCH_MAX:
        raise HTTPException(400, "Too many settings in one request")

    clean: dict[str, str] = {}
    for key, value in incoming.items():
        if not _valid_device_key(key):
            raise HTTPException(400, f"Unsupported device setting: {key[:64]}")
        text = "" if value is None else str(value)
        if len(text) > DEVICE_VALUE_MAX_LEN:
            raise HTTPException(400, f"Value too large: {key[:64]}")
        clean[key] = text

    dev = await _current_device_id(request, user, db, device_id)

    # Cap the stored set so a buggy client can't grow one device's row forever;
    # keys already stored keep working, only brand-new ones are refused.
    stored = await (await db.execute(
        "SELECT COUNT(*) AS n FROM user_device_settings WHERE user_id = ? AND device_id = ?",
        (user.id, dev),
    )).fetchone()
    if stored and stored["n"] >= DEVICE_KEYS_MAX:
        known = {
            r["key"]
            for r in await (await db.execute(
                "SELECT key FROM user_device_settings WHERE user_id = ? AND device_id = ?",
                (user.id, dev),
            )).fetchall()
        }
        clean = {k: v for k, v in clean.items() if k in known}
        if not clean:
            raise HTTPException(400, "Device settings limit reached")

    await db.executemany(
        """INSERT INTO user_device_settings (user_id, device_id, key, value, updated_at)
           VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(user_id, device_id, key) DO UPDATE SET
             value = excluded.value,
             updated_at = CURRENT_TIMESTAMP""",
        [(user.id, dev, key, value) for key, value in clean.items()],
    )
    await db.commit()
    return {"ok": True, "device_id": dev, "saved": len(clean)}


@router.post("/api/user/password")
async def change_password(
    body: PasswordChangeBody,
    user: AuthUser = Depends(require_permission(Permission.CHANGE_SELF_PASSWORD)),
    db: aiosqlite.Connection = Depends(get_db),
):
    # Fetch current password hash
    row = await (await db.execute(
        "SELECT password_hash FROM users WHERE id = ?", (user.id,)
    )).fetchone()
    
    if not row or not verify_password(body.current_password, row["password_hash"]):
        from fastapi import HTTPException
        raise HTTPException(400, "Incorrect current password")
    
    if len(body.new_password) < 6:
        from fastapi import HTTPException
        raise HTTPException(400, "New password is too short (minimum 6 characters)")

    new_hash = hash_password(body.new_password)
    await db.execute(
        "UPDATE users SET password_hash = ? WHERE id = ?", (new_hash, user.id)
    )
    await db.commit()
    return {"ok": True, "message": "Password updated successfully"}
