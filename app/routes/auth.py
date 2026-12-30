"""
Authentication routes: login, logout, me.
Public — do not require auth middleware.
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel

import io
import secrets
import time

import aiosqlite
import avatars
import edition
import login_guard
import segno
from auth import authenticate, create_session, delete_session, get_session_user, touch_session, is_edition_locked_user
from config import settings
from db import get_db
from request_utils import get_client_ip
from security import effective_rights
from device_identity import list_user_devices, link_to_device, _ua_label
from device_bus import device_bus

router = APIRouter(prefix="/auth", tags=["auth"])

_COOKIE = "sf_session"
_CSRF_COOKIE = "sf_csrf"
_MAX_AGE = 365 * 24 * 3600  # 1 year — session until logout


class LoginRequest(BaseModel):
    login: str
    password: str
    device_id: str | None = None


@router.post("/login")
async def login(
    req: LoginRequest,
    request: Request,
    response: Response,
    db: aiosqlite.Connection = Depends(get_db),
):
    ip = get_client_ip(request)
    wait = login_guard.begin(ip, req.login)
    if wait:
        raise HTTPException(429, f"Too many attempts. Try again in {wait} s.", headers={"Retry-After": str(wait)})
    user = await authenticate(req.login, req.password, db)
    if not user:
        raise HTTPException(401, "Invalid login or password")
    login_guard.passed(ip, req.login)
    if await is_edition_locked_user(user.id, db):
        raise HTTPException(402, "This account is disabled in free mode. Reactivate Pro to restore it.")

    ua = request.headers.get("user-agent", "")

    token = await create_session(user.id, db, ua, ip, device_id=req.device_id or None)

    # Always let the user say which device this is: claim an existing one or name
    # a new one. Identity is the client's device_id — no browser fingerprint.
    match = {
        "action": "choose",
        "candidates": await list_user_devices(
            db, user.id, exclude_token=token, online_tokens=set(device_bus.online_tokens(user.id))
        ),
        "default_name": _ua_label(ua),
    }
    if edition.is_demo():
        # One device per demo account: nothing to pick, nothing to link.
        match = {"skip": True, "candidates": [], "default_name": match["default_name"]}

    response.set_cookie(
        _COOKIE, token,
        max_age=_MAX_AGE,
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
    )
    # CSRF Token (Readable by JS)
    csrf_token = secrets.token_hex(16)
    response.set_cookie(
        _CSRF_COOKIE, csrf_token,
        max_age=_MAX_AGE,
        httponly=False,
        samesite="lax",
        secure=settings.cookie_secure,
    )
    return {
        "id": user.id,
        "login": user.login,
        "display_name": user.display_name,
        "is_admin": user.is_admin,
        "role": user.role,
        "device_match": match,
    }


class LinkDeviceRequest(BaseModel):
    target_token_short: Optional[str] = None
    target_device_id: Optional[str] = None


@router.post("/link-device")
async def link_device(
    req: LinkDeviceRequest,
    request: Request,
    db: aiosqlite.Connection = Depends(get_db),
):
    """Link current session to user's existing device_id.

    Used after login when server returns action=ambiguous and user selects an existing device in modal.
    Merges duplicate sessions so list_devices doesn't duplicate entries.
    """
    token = request.cookies.get(_COOKIE)
    if not token:
        raise HTTPException(401, "Not authenticated")
    user = await get_session_user(token, db)
    if not user:
        raise HTTPException(401, "Session not found")
    ok = await link_to_device(
        db, user.id, token, req.target_device_id, req.target_token_short
    )
    if not ok:
        raise HTTPException(404, "Target device not found")
    await db.commit()
    return {"ok": True}


@router.post("/logout")
async def logout(
    request: Request,
    response: Response,
    db: aiosqlite.Connection = Depends(get_db),
):
    token = request.cookies.get(_COOKIE)
    if token:
        await delete_session(token, db)
        try:
            from main import invalidate_session_cache
            invalidate_session_cache(token)
        except Exception:
            pass
    response.delete_cookie(_COOKIE, samesite="lax")
    response.delete_cookie(_CSRF_COOKIE, samesite="lax")
    return {"ok": True}


# ---------- QR device pairing (TV login) ----------
#
# Flow: unauthenticated TV calls /qr/start -> shows QR with /pair?code=...;
# logged-in phone scans it, confirms via /qr/approve; TV polls /qr/poll with
# a separate poll_secret (never in the QR, so a QR observer can't hijack the
# session) and receives its own sf_session cookie. Codes are one-time, TTL'd,
# stored in-memory (single-process app, same as device_bus).

_QR_TTL_SEC = 180
_QR_MAX_ACTIVE = 100
_QR_START_MIN_INTERVAL_SEC = 2.0
# Shown next to the QR on the device and again on the phone before approving.
# A phished /pair?code=... link has no matching screen, so the codes differ.
_QR_WORD_ALPHABET = "ACDEFHJKMNPRTUVWXY34679"
_QR_WORD_LEN = 4

_qr_pairings: dict[str, dict] = {}
_qr_last_start_by_ip: dict[str, float] = {}


def _qr_purge() -> None:
    now = time.time()
    for code in [c for c, p in _qr_pairings.items() if now > p["expires_at"]]:
        _qr_pairings.pop(code, None)
    if len(_qr_last_start_by_ip) > 1000:
        _qr_last_start_by_ip.clear()


class QrStartRequest(BaseModel):
    device_id: Optional[str] = None


@router.post("/qr/start")
async def qr_start(req: QrStartRequest, request: Request):
    _qr_purge()
    ip = get_client_ip(request)
    now = time.time()
    if now - _qr_last_start_by_ip.get(ip, 0.0) < _QR_START_MIN_INTERVAL_SEC:
        raise HTTPException(429, "Too frequent requests, please wait")
    _qr_last_start_by_ip[ip] = now
    if len(_qr_pairings) >= _QR_MAX_ACTIVE:
        raise HTTPException(429, "Too many pending pairing codes")

    code = secrets.token_urlsafe(9)
    poll_secret = secrets.token_urlsafe(32)
    pair_word = "".join(secrets.choice(_QR_WORD_ALPHABET) for _ in range(_QR_WORD_LEN))
    _qr_pairings[code] = {
        "poll_secret": poll_secret,
        "pair_word": pair_word,
        "expires_at": now + _QR_TTL_SEC,
        "user_id": None,
        "ua": request.headers.get("user-agent", ""),
        "ip": ip,
        "device_id": (req.device_id or "").strip()[:64] or None,
    }

    # The TV encodes its own origin — it only ever misleads itself.
    origin = request.headers.get("origin") or f"{request.url.scheme}://{request.url.netloc}"
    qr = segno.make(f"{origin}/pair?code={code}", error="m")
    buf = io.BytesIO()
    # omitsize -> viewBox instead of fixed px, so the client can scale it
    qr.save(buf, kind="svg", scale=6, border=2, dark="#000", light="#fff",
            xmldecl=False, omitsize=True)
    return {
        "code": code,
        "poll_secret": poll_secret,
        "pair_word": pair_word,
        "expires_in": _QR_TTL_SEC,
        "svg": buf.getvalue().decode(),
    }


class QrApproveRequest(BaseModel):
    code: str


async def _qr_require_user(request: Request, db: aiosqlite.Connection):
    token = request.cookies.get(_COOKIE)
    user = await get_session_user(token, db) if token else None
    if not user:
        raise HTTPException(401, "Not authenticated")
    return user


@router.get("/qr/info")
async def qr_info(code: str, request: Request, db: aiosqlite.Connection = Depends(get_db)):
    """Phone-side: what device am I about to log in? Requires auth."""
    await _qr_require_user(request, db)
    _qr_purge()
    p = _qr_pairings.get(code)
    if not p:
        raise HTTPException(404, "Code not found or expired")
    from device_bus import detect_kind
    return {
        "device_kind": detect_kind(p["ua"]),
        "ip": p["ip"],
        "pair_word": p.get("pair_word", ""),
        "used": p["user_id"] is not None,
    }


@router.post("/qr/approve")
async def qr_approve(req: QrApproveRequest, request: Request,
                     db: aiosqlite.Connection = Depends(get_db)):
    # /auth/* is exempt from the global CSRF middleware — check manually,
    # this endpoint grants a session to another device.
    csrf_cookie = request.cookies.get(_CSRF_COOKIE)
    if not csrf_cookie or csrf_cookie != request.headers.get("X-CSRF-Token"):
        raise HTTPException(403, "CSRF validation failed")
    user = await _qr_require_user(request, db)
    _qr_purge()
    p = _qr_pairings.get((req.code or "").strip())
    if not p:
        raise HTTPException(404, "Code not found or expired")
    if p["user_id"] is not None:
        raise HTTPException(409, "Code already used")
    p["user_id"] = user.id
    return {"ok": True}


@router.get("/qr/poll")
async def qr_poll(code: str, secret: str, request: Request, response: Response,
                  db: aiosqlite.Connection = Depends(get_db)):
    """TV-side: poll until the phone approves, then receive own session."""
    _qr_purge()
    p = _qr_pairings.get(code)
    if not p or not secrets.compare_digest(p["poll_secret"], secret):
        return {"status": "expired"}
    if p["user_id"] is None:
        return {"status": "pending"}

    _qr_pairings.pop(code, None)  # one-time
    token = await create_session(
        p["user_id"], db,
        request.headers.get("user-agent", ""),
        get_client_ip(request),
        device_id=p["device_id"],
    )
    response.set_cookie(
        _COOKIE, token,
        max_age=_MAX_AGE,
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
    )
    response.set_cookie(
        _CSRF_COOKIE, secrets.token_hex(16),
        max_age=_MAX_AGE,
        httponly=False,
        samesite="lax",
        secure=settings.cookie_secure,
    )
    return {"status": "approved"}


@router.get("/me")
async def me(
    request: Request,
    response: Response,
    db: aiosqlite.Connection = Depends(get_db),
):
    """Returns current authenticated user or 401."""
    token = request.cookies.get(_COOKIE)
    if not token:
        raise HTTPException(401, "Not authenticated")
    user = await get_session_user(token, db)
    if not user:
        raise HTTPException(401, "Session not found")
    if edition.is_demo():
        import demo_access
        if await demo_access.gate(token, bool(user.is_admin), request.headers.get("user-agent", "")):
            raise HTTPException(401, "demo_ended")
        from routes.demo import renew_cookies
        renew_cookies(request, response, token)
    await touch_session(
        token,
        db,
        ip=get_client_ip(request),
        user_agent=request.headers.get("user-agent", ""),
    )
    return {
        "id": user.id,
        "login": user.login,
        "display_name": user.display_name,
        "is_admin": user.is_admin,
        "role": user.role,
        "rights": effective_rights(user),
        "avatar": avatars.version(user.id),
    }

