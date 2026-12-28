"""Device identity helpers (no browser fingerprinting).

Devices are identified by a client-stored random device_id (localStorage), never
by canvas/webgl/screen hashing — ad blockers flag that, and it added nothing the
device_id didn't already give us. The post-login modal lists the user's known
devices from their sessions so they can claim one or name a new one; labels come
from the User-Agent.
"""
from __future__ import annotations

from typing import Any, Optional

import aiosqlite


def _ip_label(ip: str) -> str:
    if not ip:
        return ""
    if ip.count(".") == 3:
        parts = ip.split(".")
        parts[-1] = "x"
        return ".".join(parts)
    return ip


def _ua_label(ua: str) -> str:
    ua_l = (ua or "").lower()
    if "firefox" in ua_l:
        browser = "Firefox"
    elif "edg/" in ua_l:
        browser = "Edge"
    elif "opr/" in ua_l or "opera" in ua_l:
        browser = "Opera"
    elif "chrome" in ua_l:
        browser = "Chrome"
    elif "safari" in ua_l:
        browser = "Safari"
    else:
        browser = "Browser"

    if "windows" in ua_l:
        platform = "Windows"
    elif "android" in ua_l:
        platform = "Android"
    elif "iphone" in ua_l or "ipad" in ua_l:
        platform = "iOS"
    elif "mac os" in ua_l or "macintosh" in ua_l:
        platform = "macOS"
    elif "linux" in ua_l:
        platform = "Linux"
    else:
        platform = ""
    return f"{browser} • {platform}" if platform else browser


async def list_user_devices(
    db: aiosqlite.Connection,
    user_id: int,
    exclude_token: str,
    online_tokens: Optional[set[str]] = None,
) -> list[dict[str, Any]]:
    """The user's other known devices (one row per device_id), newest first, for
    the post-login "which device is this?" chooser."""
    res = await db.execute(
        "SELECT token, device_name, device_kind, device_id, ip, user_agent, "
        "       last_seen_at, created_at "
        "FROM sessions WHERE user_id = ? AND token <> ? "
        "ORDER BY last_seen_at DESC",
        (user_id, exclude_token),
    )
    rows = await res.fetchall()
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for r in rows:
        did = r["device_id"] or f"_tok:{r['token']}"
        if did in seen:
            continue
        seen.add(did)
        out.append({
            # Online now means it is certainly a different machine — claiming it
            # merges the two, so the chooser says so.
            "online": bool(online_tokens and r["token"] in online_tokens),
            "token_short": r["token"][:16],
            "device_id": r["device_id"],
            "name": r["device_name"] or "",
            "kind": r["device_kind"] or "",
            "ua_label": _ua_label(r["user_agent"] or ""),
            "ip_label": _ip_label(r["ip"] or ""),
            "last_seen_at": r["last_seen_at"],
            "created_at": r["created_at"],
        })
    return out[:8]


async def link_to_device(
    db: aiosqlite.Connection,
    user_id: int,
    self_token: str,
    target_device_id: Optional[str],
    target_token_short: Optional[str],
) -> bool:
    """Bind current session to an existing device_id (user claimed an existing
    device in the login modal). Merges duplicate sessions under that device_id."""
    did = target_device_id
    target_token = None
    target_has_device_id = False
    if target_token_short:
        res = await db.execute(
            "SELECT token, device_id FROM sessions WHERE user_id = ? AND token LIKE ? LIMIT 1",
            (user_id, target_token_short + "%"),
        )
        row = await res.fetchone()
        if row:
            target_token = row["token"]
            target_has_device_id = bool(row["device_id"])
            if not did:
                did = row["device_id"]
    if not did:
        res = await db.execute(
            "SELECT device_id FROM sessions WHERE user_id = ? AND token = ?",
            (user_id, self_token),
        )
        row = await res.fetchone()
        if row:
            did = row["device_id"]
    if not did:
        return False
    profile = await (await db.execute(
        """SELECT device_name, device_kind
           FROM sessions
           WHERE user_id = ? AND device_id = ?
             AND (device_name IS NOT NULL OR device_kind IS NOT NULL)
           ORDER BY
             CASE WHEN device_name IS NOT NULL THEN 0 ELSE 1 END,
             last_seen_at DESC
           LIMIT 1""",
        (user_id, did),
    )).fetchone()
    await db.execute(
        "UPDATE sessions SET device_id = ?, "
        "device_name = COALESCE(?, device_name), "
        "device_kind = COALESCE(?, device_kind) "
        "WHERE user_id = ? AND token = ?",
        (
            did,
            profile["device_name"] if profile else None,
            profile["device_kind"] if profile else None,
            user_id,
            self_token,
        ),
    )
    if target_token and not target_has_device_id:
        await db.execute(
            "UPDATE sessions SET device_id = ? WHERE user_id = ? AND token = ?",
            (did, user_id, target_token),
        )
    return True
