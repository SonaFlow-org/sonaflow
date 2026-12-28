"""
Authentication infrastructure: password hashing, session tokens, FastAPI dependencies.
"""
from __future__ import annotations

import asyncio
import secrets
import sqlite3
from typing import Optional
import bcrypt
import aiosqlite
from fastapi import HTTPException, Request, Depends

from security import USER_RIGHTS, Permission, has_permission
from models import AuthUser


def sanitize_user_agent(raw: str) -> str:
    """UA is client-supplied and later rendered — keep it printable and bounded."""
    return "".join(c for c in (raw or "") if c.isprintable())[:256]


# ---------- Permissions Helpers ----------

def can_see_18plus(user: AuthUser) -> bool:
    return user.role != "children"

def can_create_private(user: AuthUser) -> bool:
    return user.role != "children"

def can_label_18plus(user: AuthUser) -> bool:
    return user.role != "children"


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()


def verify_password(raw: str, hashed: str) -> bool:
    return bcrypt.checkpw(raw.encode(), hashed.encode())


async def ensure_subsonic_tokens(db: aiosqlite.Connection) -> None:
    """Every account gets an API key up front; admin-created users may never log into the web."""
    rows = await (await db.execute(
        "SELECT id FROM users WHERE subsonic_token IS NULL OR subsonic_token = ''"
    )).fetchall()
    for r in rows:
        await db.execute("UPDATE users SET subsonic_token = ? WHERE id = ?", (secrets.token_hex(16), r[0]))
    if rows:
        await db.commit()


async def authenticate(login: str, password: str, db: aiosqlite.Connection) -> Optional[AuthUser]:
    """Validate credentials and return user object if valid."""
    row = await (await db.execute(
        "SELECT id, login, display_name, password_hash, is_admin, role, subsonic_token "
        "FROM users WHERE login = ?",
        (login,),
    )).fetchone()
    # bcrypt is CPU-heavy; run it off the event loop so login doesn't block the
    # loop (and stall covers/other requests) when the CPU is busy with embeddings.
    if not row or not await asyncio.to_thread(verify_password, password, row["password_hash"]):
        return None

    # Bootstrap subsonic_token once; never overwrite a user-reset key
    if not row["subsonic_token"]:
        import hashlib
        sub_token = hashlib.md5(password.encode()).hexdigest()
        await db.execute("UPDATE users SET subsonic_token = ? WHERE id = ?", (sub_token, row["id"]))
        await db.commit()

    return AuthUser(
        id=row["id"], login=row["login"],
        display_name=row["display_name"],
        role=row["role"],
    )


async def create_session(user_id: int, db: aiosqlite.Connection,
                         user_agent: str = "", ip: str = "",
                         device_id: Optional[str] = None) -> str:
    """Create session and return 64-character hex token."""
    token = secrets.token_hex(32)
    await db.execute(
        "INSERT INTO sessions (token, user_id, user_agent, ip, device_id) "
        "VALUES (?, ?, ?, ?, ?)",
        (token, user_id, sanitize_user_agent(user_agent), ip, device_id),
    )
    await db.execute(
        "UPDATE users SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?", (user_id,)
    )
    await db.commit()
    return token


_primary_admin_cache: tuple[float, Optional[int]] = (0.0, None)


async def primary_admin_id(db: aiosqlite.Connection) -> Optional[int]:
    """The first-created admin (lowest id among admins) — never locked out."""
    global _primary_admin_cache
    import time
    if time.monotonic() - _primary_admin_cache[0] < 30.0 and _primary_admin_cache[1] is not None:
        return _primary_admin_cache[1]
    row = await (await db.execute(
        "SELECT MIN(id) AS pid FROM users WHERE is_admin = 1"
    )).fetchone()
    pid = row["pid"] if row else None
    _primary_admin_cache = (time.monotonic(), pid)
    return pid


async def is_edition_locked_user(user_id: int, db: aiosqlite.Connection) -> bool:
    """Free mode (unlicensed Pro) with multi_user off locks every account except
    the primary admin — sessions stop working, but nothing is deleted; a later
    reactivation restores them."""
    try:
        import edition
        # The demo locks user management, not its visitors: each is an account of its own.
        if edition.feature("multi_user") or edition.is_demo():
            return False
    except Exception:
        return False
    pid = await primary_admin_id(db)
    return pid is not None and user_id != pid


async def load_rights(db: aiosqlite.Connection, user_id: int) -> dict[str, bool]:
    """Per-user overrides only; a right left to the role is absent."""
    row = await (await db.execute(
        f"SELECT {', '.join(USER_RIGHTS)} FROM user_rights WHERE user_id = ?", (user_id,)
    )).fetchone()
    return {name: bool(row[name]) for name in USER_RIGHTS if row[name] is not None} if row else {}


async def load_user(db: aiosqlite.Connection, user_id: int) -> Optional[AuthUser]:
    row = await (await db.execute(
        "SELECT id, login, display_name, role FROM users WHERE id = ?", (user_id,)
    )).fetchone()
    if not row:
        return None
    return AuthUser(id=row["id"], login=row["login"], display_name=row["display_name"],
                    role=row["role"], rights=await load_rights(db, user_id))


async def get_session_user(token: str, db: aiosqlite.Connection) -> Optional[AuthUser]:
    """Retrieve user object bound to session token."""
    row = await (await db.execute(
        """SELECT u.id, u.login, u.display_name, u.is_admin, u.role
           FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token = ?""",
        (token,),
    )).fetchone()
    if not row:
        return None
    if await is_edition_locked_user(row["id"], db):
        return None
    return AuthUser(
        id=row["id"], login=row["login"],
        display_name=row["display_name"],
        role=row["role"],
        rights=await load_rights(db, row["id"]),
    )


async def touch_session(
    token: str,
    db: aiosqlite.Connection,
    ip: Optional[str] = None,
    user_agent: Optional[str] = None,
) -> None:
    """Update last_seen_at timestamps for session and user."""
    fields = ["last_seen_at = CURRENT_TIMESTAMP"]
    params = []
    if ip:
        fields.append("ip = ?")
        params.append(ip)
    if user_agent:
        fields.append("user_agent = ?")
        params.append(sanitize_user_agent(user_agent))
    params.append(token)
    sql_update_session = f"UPDATE sessions SET {', '.join(fields)} WHERE token = ?"
    sql_update_user = (
        "UPDATE users SET last_seen_at = CURRENT_TIMESTAMP "
        "WHERE id = (SELECT user_id FROM sessions WHERE token = ?)"
    )

    # Session touch is best-effort; retry briefly if SQLite is busy
    for attempt in range(4):
        try:
            await db.execute(sql_update_session, params)
            await db.execute(sql_update_user, (token,))
            await db.commit()
            return
        except sqlite3.OperationalError as e:
            msg = str(e).lower()
            if "database is locked" not in msg:
                raise
            if attempt >= 3:
                return
            await asyncio.sleep(0.05 * (2 ** attempt))


async def delete_session(token: str, db: aiosqlite.Connection) -> None:
    from device_bus import device_bus
    await db.execute("DELETE FROM sessions WHERE token = ?", (token,))
    await db.commit()
    device_bus.kick(token)


# ---------- FastAPI Dependencies ----------

def get_request_user(request: Request) -> Optional[AuthUser]:
    """Retrieve user from request.state set by auth middleware."""
    return getattr(request.state, "user", None)


def require_user(request: Request) -> AuthUser:
    user = get_request_user(request)
    if not user:
        raise HTTPException(401, "Authentication required")
    return user


def require_permission(permission: Permission):
    """Dependency factory enforcing permission check."""
    def dependency(user: AuthUser = Depends(require_user)) -> AuthUser:
        if not has_permission(user, permission):
            raise HTTPException(403, f"Permission denied. Required: {permission.value}")
        return user
    return dependency


def require_admin(request: Request) -> AuthUser:
    user = get_request_user(request)
    if not user:
        raise HTTPException(401, "Authentication required")
    if not has_permission(user, Permission.ACCESS_ADMIN_PANEL):
        raise HTTPException(403, "Administrator privileges required")
    return user

