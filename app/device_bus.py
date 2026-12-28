"""
DeviceBus — pub/sub broker for real-time inter-session communication per user.

Architecture: in-memory, single-process. Per-user registry of connected
WebSocket sessions with dedicated asyncio.Queue for each. Targeted command
routing (controller -> target), state frames broadcast to all user sessions.

Bounded queue (maxsize=200): drops oldest frames if client lags.
Pattern inspired by DownloadManager (`app/ingest/queue.py`).
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Optional

import aiosqlite

from config import settings
from device_identity import _ua_label

log = logging.getLogger(__name__)

_QUEUE_MAXSIZE = 200


def detect_kind(ua: str) -> str:
    """Simple UA heuristic without external dependencies."""
    ua = (ua or "").lower()
    if "smart-tv" in ua or "smarttv" in ua or "googletv" in ua or "tizen" in ua or "webos" in ua:
        return "tv"
    if "ipad" in ua or "tablet" in ua:
        return "tablet"
    if "android" in ua or "iphone" in ua or "mobile" in ua:
        return "phone"
    return "desktop"


@dataclass
class DeviceInfo:
    token: str
    device_name: Optional[str] = None
    device_kind: str = "desktop"
    caps: list[str] = field(default_factory=lambda: ["control"])
    connected_at: float = field(default_factory=time.time)
    last_state_v: int = 0


@dataclass
class _Sub:
    queue: asyncio.Queue
    info: DeviceInfo
    tab: str = ""
    active_at: float = 0.0


def _put(sub: _Sub, msg: dict[str, Any]) -> bool:
    try:
        sub.queue.put_nowait(msg)
        return True
    except asyncio.QueueFull:
        # Drop oldest message and retry — state frames tolerate loss
        try:
            sub.queue.get_nowait()
            sub.queue.put_nowait(msg)
            return True
        except Exception:
            return False


class DeviceBus:
    def __init__(self) -> None:
        # user_id -> token -> open tabs of that browser session
        self._subs: dict[int, dict[str, list[_Sub]]] = {}

    # ---------- Registration ----------

    def register(self, user_id: int, token: str, info: DeviceInfo, tab: str = "") -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=_QUEUE_MAXSIZE)
        tabs = self._subs.setdefault(user_id, {}).setdefault(token, [])
        sub = _Sub(queue=q, info=info, tab=tab)
        # The same page reconnecting without a close replaces its old connection
        for old in [s for s in tabs if s.tab == tab]:
            _put(old, {"type": "_kick"})
            sub.active_at = max(sub.active_at, old.active_at)
            tabs.remove(old)
        tabs.append(sub)
        return q

    def is_active(self, user_id: int, token: str, queue: asyncio.Queue) -> bool:
        """True for the tab that commands of this session are routed to."""
        sub = self._get_sub(user_id, token)
        return sub is not None and sub.queue is queue

    def set_active(self, user_id: int, token: str, queue: asyncio.Queue) -> bool:
        """The tab that started playing takes the commands. True if it changed."""
        current = self._get_sub(user_id, token)
        for sub in (self._subs.get(user_id) or {}).get(token, []):
            if sub.queue is queue:
                sub.active_at = time.monotonic()
                if current is sub:
                    return False
                if current is not None:
                    _put(current, {"type": "target_moved"})
                return True
        return False

    def kick(self, token: str) -> None:
        """Close every connection of a deleted session."""
        for bucket in self._subs.values():
            for sub in bucket.get(token, []):
                _put(sub, {"type": "_kick"})

    def kick_user(self, user_id: int, *, exclude_token: Optional[str] = None) -> None:
        for token in self.online_tokens(user_id):
            if token != exclude_token:
                self.kick(token)

    def unregister(self, user_id: int, token: str,
                   queue: Optional[asyncio.Queue] = None) -> bool:
        """Unsubscribe one tab (or the whole session without queue).
        Returns True when the session has no connection left.
        """
        bucket = self._subs.get(user_id)
        if not bucket:
            return False
        tabs = bucket.get(token)
        if tabs is None:
            return False
        left = [s for s in tabs if queue is not None and s.queue is not queue]
        if len(left) == len(tabs):
            return False
        if left:
            bucket[token] = left
            return False
        bucket.pop(token, None)
        if not bucket:
            self._subs.pop(user_id, None)
        return True

    def update_info(self, user_id: int, token: str, *, device_name: Optional[str] = None,
                    device_kind: Optional[str] = None, caps: Optional[list[str]] = None) -> None:
        for sub in (self._subs.get(user_id) or {}).get(token, []):
            if device_name is not None:
                sub.info.device_name = device_name
            if device_kind is not None:
                sub.info.device_kind = device_kind
            if caps is not None:
                sub.info.caps = caps

    def _get_sub(self, user_id: int, token: str) -> Optional[_Sub]:
        tabs = (self._subs.get(user_id) or {}).get(token)
        # Before anything has played, the tab that connected first
        return max(tabs, key=lambda s: s.active_at) if tabs else None

    # ---------- Routing ----------

    def is_online(self, user_id: int, token: str) -> bool:
        return self._get_sub(user_id, token) is not None

    def online_tokens(self, user_id: int) -> list[str]:
        bucket = self._subs.get(user_id)
        return list(bucket.keys()) if bucket else []

    def get_info(self, user_id: int, token: str) -> Optional[DeviceInfo]:
        sub = self._get_sub(user_id, token)
        return sub.info if sub else None

    def route_to_token(self, user_id: int, token: str, msg: dict[str, Any]) -> bool:
        """Deliver message to the active tab of a session. True if accepted by queue."""
        sub = self._get_sub(user_id, token)
        return _put(sub, msg) if sub else False

    def route_to_tabs(self, user_id: int, token: str, msg: dict[str, Any]) -> None:
        """Deliver to every tab of a session: the receiver knows if it is its own."""
        for sub in (self._subs.get(user_id) or {}).get(token, []):
            _put(sub, msg)

    def route_to_token_prefix(self, user_id: int, token_short: str, msg: dict[str, Any]) -> Optional[str]:
        """Find token by prefix (for UI referencing token_short)."""
        bucket = self._subs.get(user_id) or {}
        for full_token in bucket:
            if full_token.startswith(token_short):
                if self.route_to_token(user_id, full_token, msg):
                    return full_token
                return None
        return None

    def online_users(self) -> list[int]:
        return [user_id for user_id, bucket in self._subs.items() if bucket]

    def broadcast_user(self, user_id: int, msg: dict[str, Any], *,
                       exclude_token: Optional[str] = None) -> int:
        """Deliver to all sessions of user. Return count of delivered messages."""
        bucket = self._subs.get(user_id)
        if not bucket:
            return 0
        delivered = 0
        for token, tabs in bucket.items():
            if exclude_token is not None and token == exclude_token:
                continue
            for sub in tabs:
                delivered += _put(sub, msg)
        return delivered

    def resolve_full_token(self, user_id: int, token_short: str) -> Optional[str]:
        """Find full session token by short prefix."""
        bucket = self._subs.get(user_id) or {}
        for full_token in bucket:
            if full_token.startswith(token_short):
                return full_token
        return None

    # ---------- Device Listing for UI ----------

    async def list_devices(self, user_id: int, current_token: Optional[str] = None) -> list[dict[str, Any]]:
        """Gather list of user devices: online (from bus) + offline (from sessions)."""
        async with aiosqlite.connect(str(settings.database_path)) as db:
            db.row_factory = aiosqlite.Row
            res = await db.execute(
                "SELECT token, device_name, device_kind, user_agent, ip, device_id, "
                "       last_seen_at, last_online_at, created_at "
                "FROM sessions WHERE user_id = ? "
                "ORDER BY last_seen_at DESC",
                (user_id,),
            )
            db_rows = await res.fetchall()

        bucket = self._subs.get(user_id) or {}

        profile_by_device_id: dict[str, dict[str, Any]] = {}
        for r in db_rows:
            did = r["device_id"]
            if not did:
                continue
            profile = profile_by_device_id.setdefault(did, {
                "device_name": None,
                "device_kind": None,
                # Rows are deduplicated by device_id below, so a device_id shared
                # by two machines (login chooser "claim existing device") would be
                # invisible. Count what hides behind each row instead.
                "sessions": 0,
                "online": 0,
                "agents": set(),
            })
            profile["sessions"] += 1
            if bucket.get(r["token"]) is not None or (
                current_token is not None and r["token"] == current_token
            ):
                profile["online"] += 1
            profile["agents"].add(_ua_label(r["user_agent"] or ""))
            if not profile["device_name"] and r["device_name"]:
                profile["device_name"] = r["device_name"]
            if not profile["device_kind"] and r["device_kind"]:
                profile["device_kind"] = r["device_kind"]

        rows_by_key: dict[str, dict[str, Any]] = {}
        for r in db_rows:
            token = r["token"]
            online_sub = self._get_sub(user_id, token)
            info = online_sub.info if online_sub else None
            is_online = (online_sub is not None) or (
                current_token is not None and token == current_token
            )

            did = r["device_id"]
            device_profile = profile_by_device_id.get(did or "", {})
            device_name = (
                info.device_name if info and info.device_name
                else r["device_name"]
                or device_profile.get("device_name")
            ) or None
            device_kind = (
                info.device_kind if info
                else r["device_kind"]
                or device_profile.get("device_kind")
                or detect_kind(r["user_agent"] or "")
            )
            caps = info.caps if info else ["play", "control"]

            dedup_key = f"id:{did}" if did else f"ua:{(r['user_agent'] or '')[:200]}|ip:{r['ip'] or ''}"
            item = {
                "token_short": token[:16],
                "device_name": device_name or _fallback_name(r["user_agent"] or "", device_kind),
                "device_kind": device_kind,
                "online": is_online,
                "is_self": (current_token is not None and token == current_token),
                "last_seen_at": r["last_seen_at"],
                "last_online_at": r["last_online_at"],
                "ip_label": _ip_label(r["ip"] or ""),
                "caps": caps,
                "device_id": did,
                "shared_sessions": device_profile.get("sessions", 1),
                "shared_online": device_profile.get("online", 0),
                "shared_agents": len(device_profile.get("agents") or ()) or 1,
            }
            existing = rows_by_key.get(dedup_key)
            if existing is None:
                rows_by_key[dedup_key] = item
                continue
            current_score = (
                2 if item["is_self"] else 0,
                1 if item["online"] else 0,
                item["last_seen_at"] or "",
            )
            existing_score = (
                2 if existing["is_self"] else 0,
                1 if existing["online"] else 0,
                existing["last_seen_at"] or "",
            )
            if current_score > existing_score:
                rows_by_key[dedup_key] = item

        rows = list(rows_by_key.values())

        # Sort: online > self > recent offline
        rows.sort(key=lambda x: (
            0 if x["is_self"] else (1 if x["online"] else 2),
            x["last_seen_at"] or "",
        ), reverse=False)

        rows_online = [r for r in rows if r["online"] and not r["is_self"]]
        rows_offline = [r for r in rows if not r["online"] and not r["is_self"]]
        rows_self = [r for r in rows if r["is_self"]]
        rows_online.sort(key=lambda x: x["last_seen_at"] or "", reverse=True)
        rows_offline.sort(key=lambda x: x["last_seen_at"] or "", reverse=True)
        return rows_self + rows_online + rows_offline


def _fallback_name(ua: str, kind: str) -> str:
    ua_l = (ua or "").lower()
    if "firefox" in ua_l:
        browser = "Firefox"
    elif "edg/" in ua_l:
        browser = "Edge"
    elif "chrome" in ua_l:
        browser = "Chrome"
    elif "safari" in ua_l:
        browser = "Safari"
    else:
        browser = "Browser"
    if kind == "phone":
        return f"{browser} • Phone"
    if kind == "tablet":
        return f"{browser} • Tablet"
    if kind == "tv":
        return f"{browser} • TV"
    return f"{browser} • Desktop"


def _ip_label(ip: str) -> str:
    if not ip:
        return ""
    # Mask last octet for privacy (192.168.1.42 -> 192.168.1.x)
    if ip.count(".") == 3:
        parts = ip.split(".")
        parts[-1] = "x"
        return ".".join(parts)
    return ip


# Singleton instance
device_bus = DeviceBus()

