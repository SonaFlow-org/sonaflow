"""License client of the Pro editions: activation against PaidToWallet Licenses (key + buyer's email,
then a code mailed to it), offline verification of the stored token, silent refresh.

Only active when the edition manifest sets requires_license or activation. The service is asked once a week; the token
stays valid past its refresh time for as long as the seller set in the plan (claims.grace).
An expired license asks once a day: once renewed it works again by itself. A refused one (_FINAL) and an ended trial stop asking.
Data is never held hostage: an expired or revoked license only narrows features to the free set.
"""
import math
import asyncio
import json
import logging
import socket
import sqlite3
import time
from pathlib import Path
from typing import Optional
from urllib.parse import quote

from config import settings

log = logging.getLogger(__name__)

# Only for tokens issued before the service wrote claims.grace into them.
OFFLINE_GRACE = 30 * 86400
_ANY_GRACE = 100 * 365 * 86400
_CHECK_CACHE_SEC = 60.0
_ASK_EVERY = 7 * 86400
_ASK_AGAIN = 86400  # no answer yet, or the license is over and may be renewed
# After these the service is not asked again until someone presses Activate. The key itself is dead after
# the first two; after the others only the seat is gone, so the key stays for the activation form.
_DEAD_KEY = ("revoked", "invalid_key")
_FINAL = _DEAD_KEY + ("device_revoked", "not_activated")

_FILES = ("device.json", "genesis", "keyset.json", "token", "seen", "meta.json")
_DB_STATE_KEY = "license_state_v2"

_verify_cache: tuple[float, bool] = (0.0, False)
_restored = False
# One call to the service at a time: a late refresh must not undo an activation or a release.
_lock = asyncio.Lock()


class LicenseServerError(RuntimeError):
    """The license service refused, or could not be asked; str() is its error code.
    retry_at: unix time from which it may be asked again, 0 when it named none."""

    def __init__(self, detail: str, status: int, retry_at: int = 0) -> None:
        super().__init__(detail)
        self.status = status
        self.retry_at = retry_at


def license_app() -> dict:
    """Where and what this build activates: API address, tenant, product, pinned genesis hash.
    The environment wins (local testing), then what the edition build baked in."""
    try:
        import edition
        baked = dict(edition.EDITION.get("license_app") or {})
    except Exception:
        baked = {}
    out = {}
    for field in ("api", "tenant", "product", "genesis"):
        out[field] = str(getattr(settings, f"license_{field}", "") or baked.get(field) or "").strip()
    return out


def state_dir() -> Path:
    return settings.cache_dir / "license"


# ---- state: files of the client, mirrored into the app DB so a wiped cache dir keeps the seat ----

def _db_kv_get(key: str) -> Optional[str]:
    try:
        con = sqlite3.connect(str(settings.database_path), timeout=5)
        try:
            row = con.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
            return row[0] if row else None
        finally:
            con.close()
    except Exception:
        return None


def _db_kv_set(key: str, value: str) -> None:
    try:
        con = sqlite3.connect(str(settings.database_path), timeout=5)
        try:
            con.execute(
                "INSERT INTO settings(key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )
            con.commit()
        finally:
            con.close()
    except Exception as e:
        log.debug("license DB mirror write failed: %s", e)


def _read(name: str) -> str:
    try:
        return (state_dir() / name).read_text(encoding="utf-8")
    except OSError:
        return ""


def _write(name: str, text: str) -> None:
    try:
        state_dir().mkdir(parents=True, exist_ok=True)
        (state_dir() / name).write_text(text, encoding="utf-8")
    except OSError as e:
        log.warning("License state save failed: %s", e)


def _restore() -> None:
    """Fresh container or wiped cache dir: bring the device keys and the token back from the DB."""
    global _restored
    if _restored:
        return
    _restored = True
    if not _read("device.json"):
        try:
            files = json.loads(_db_kv_get(_DB_STATE_KEY) or "{}")
        except ValueError:
            files = {}
        for name in _FILES:
            if files.get(name):
                _write(name, files[name])
    _move_hwm()


def _move_hwm() -> None:
    """Until SDK 0.4.0 the latest time seen was kept in meta.json; now it is the client's own file."""
    meta = _meta()
    if "hwm" not in meta:
        return
    try:
        newest = max(int(float(meta["hwm"])), int(_read("seen") or 0))
    except (TypeError, ValueError):
        newest = 0
    if newest > 0:
        _write("seen", str(newest))
    _set_meta(hwm=None)
    _mirror()


def _mirror() -> None:
    _db_kv_set(_DB_STATE_KEY, json.dumps({name: _read(name) for name in _FILES}))


def _meta() -> dict:
    _restore()
    try:
        return json.loads(_read("meta.json") or "{}")
    except ValueError:
        return {}


def _set_meta(**changes) -> None:
    meta = _meta()
    for k, v in changes.items():
        if v is None:
            meta.pop(k, None)
        else:
            meta[k] = v
    _write("meta.json", json.dumps(meta))


def _client():
    """The SDK client of this server's license; LicenseServerError when it cannot exist here."""
    _restore()
    try:
        from paidtowallet_license import LicenseClient
    except ImportError:
        raise LicenseServerError("not_configured", 503) from None
    app = license_app()
    if not (app["api"] and app["tenant"] and app["product"]):
        raise LicenseServerError("not_configured", 503)
    return LicenseClient(
        api=app["api"], tenant=app["tenant"], product=app["product"], genesis=app["genesis"],
        state_dir=state_dir(), host=socket.gethostname()[:120], build=str(settings.app_version)[:64], timeout=15,
    )


def instance_id() -> str:
    """The id the license service knows this server by (empty before the first activation attempt)."""
    try:
        return _client().device_id() if _read("device.json") else ""
    except Exception:
        return ""


def refused() -> str:
    """The service's last word against this license ("expired" or one of _FINAL), "" when there is none."""
    return str(_meta().get("ended") or "")


def _check() -> tuple[Optional[dict], str]:
    """Offline check of the stored token: signatures, product, this device, time, clock set back.
    (payload, "") or (None, why): the refusal of the service, "expired" = the license ended,
    "offline" = too long without the service, "clock", "not_activated" or another code of the client."""
    _restore()
    if refused():
        return None, refused()
    if not _read("token"):
        return None, "not_activated"
    try:
        client = _client()
        try:
            return client.verify(), ""
        except Exception as e:
            if getattr(e, "code", "") != "expired":
                raise
        p = client.verify(grace=_ANY_GRACE)  # passes unless the license itself has ended
        if "grace" not in (p.get("claims") or {}) and time.time() < int(p["exp"]) + OFFLINE_GRACE:
            return p, ""
        return None, "offline"
    except Exception as e:
        return None, getattr(e, "code", "") or "not_activated"


def _payload() -> Optional[dict]:
    return _check()[0]


def plan_of(payload: Optional[dict]) -> str:
    """The plan named in the token; tokens from before plans had names are all Pro."""
    return str(((payload or {}).get("claims") or {}).get("plan") or "pro")


def is_licensed() -> bool:
    """Cheap cached check used by the feature gate on every request."""
    global _verify_cache
    now = time.monotonic()
    if now - _verify_cache[0] < _CHECK_CACHE_SEC:
        return _verify_cache[1]
    ok = _payload() is not None
    _verify_cache = (now, ok)
    return ok


def _invalidate_check_cache() -> None:
    global _verify_cache
    _verify_cache = (0.0, False)
    try:
        import edition
        edition._license_cache = (0.0, None)
    except Exception:
        pass


def _wipe_token() -> None:
    try:
        (state_dir() / "token").unlink()
    except OSError:
        pass
    _mirror()
    _invalidate_check_cache()


def status() -> dict:
    p, why = _check()
    meta = _meta()
    if p:
        # The license term, not the short token life; 0 = perpetual (days_left None).
        ends = int(p.get("lexp") or 0)
        claims = p.get("claims") or {}
        return {
            "state": "active",
            "plan": plan_of(p),
            "trial": bool(claims.get("trial")),
            # a started day counts: a 14-day trial says 14 on its first day, not 13
            "days_left": max(0, math.ceil((ends - time.time()) / 86400)) if ends else None,
            "expires_at": int(p["exp"]) + int(claims.get("grace", OFFLINE_GRACE)),
            "email": meta.get("email", ""),
            "key_prefix": p.get("kp", ""),
        }
    if why in ("expired", "offline", "clock"):
        st = {"state": why, "plan": None, "days_left": 0, "email": meta.get("email", "")}
        return {**st, "renew_url": renew_url()} if why == "expired" else st
    return {"state": "unactivated", "plan": None, "days_left": 0, "email": "", "reason": refused()}


def form_values() -> dict:
    """What the activation form starts with while Pro is off and the key may still work. Admin only: it holds the key."""
    meta = _meta()
    if not meta.get("key") or refused() in _DEAD_KEY:
        return {}
    return {"key": str(meta["key"]), "email": str(meta.get("email") or "")}


def renew_url() -> str:
    """The page where the buyer renews this license; "" for a trial, which cannot be renewed."""
    meta, base = _meta(), portal_url()
    if not base or meta.get("trial"):
        return ""
    return f"{base}#license={quote(str(meta['lid']), safe='')}" if meta.get("lid") else base


def over() -> bool:
    """Certain that no license stands here any more. A clock set back, an unreadable state or a
    service that does not answer within the grace are not an end."""
    _restore()
    if not _read("device.json"):
        return False
    return bool(refused()) or not _read("token") or _check()[1] in ("expired", "offline")


def credentials() -> Optional[tuple[str, str]]:
    """(email, key) of the active license: what the registry of the paid parts asks for."""
    meta = _meta()
    if not meta.get("key") or not meta.get("email") or _payload() is None:
        return None
    return str(meta["email"]), str(meta["key"])


def portal_url() -> str:
    """Where the buyer sees the devices of a key and frees a seat."""
    try:
        import edition
        base = str(edition.EDITION.get("license_portal_url") or "")
    except Exception:
        base = ""
    return base.rstrip("/")


def _refused(e) -> LicenseServerError:
    code = getattr(e, "code", "") or "network"
    return LicenseServerError(code, 429 if code == "rate_limited" else 502 if code == "network" else 403,
                              int(getattr(e, "retry_at", 0) or 0))


def _took(answer: dict, key: str, email: str) -> None:
    p = answer["payload"]
    # The service has just told the time: a mark left in the future by an older version must not lock Pro out.
    _write("seen", str(int(p["iat"])))
    _set_meta(key=key, email=email or _meta().get("email", ""), lid=p.get("lid"),
              trial=bool((p.get("claims") or {}).get("trial")) or None, ended=None)
    _mirror()
    _invalidate_check_cache()


def _ended(code: str) -> None:
    """The service said no: Pro is off now. "expired" keeps the token and the key, a renewal brings Pro back."""
    if refused() != code:
        log.warning("License ended on the service (%s): free mode", code)
    _set_meta(ended=code, **({"key": None} if code in _DEAD_KEY else {}))
    if code in _FINAL:
        _wipe_token()
    else:
        _mirror()
        _invalidate_check_cache()


async def trial(email: str) -> dict:
    """Asks the service to mail the trial key of this build to the address (one per address and per server).
    Nothing turns on yet: the admin activates with the key from the mail."""
    from paidtowallet_license import LicenseError
    email = email.strip()
    client = _client()
    try:
        await asyncio.to_thread(client.trial, email)
    except LicenseError as e:
        raise _refused(e) from None
    finally:
        _mirror()  # the trial is tied to these device keys: keep them across a container restart
    return {"sent": True, "email": email}


async def activate(key: str, email: str, code: str = "") -> dict:
    """First call of a new seat: the service mails a code to the buyer's address and this returns
    {"need_code": True}. The second call carries the code and returns the license status."""
    from paidtowallet_license import LicenseError
    key, email = key.strip(), email.strip()
    async with _lock:
        client = _client()
        try:
            answer = await asyncio.to_thread(client.activate, key, email, code)
        except LicenseError as e:
            _mirror()  # the device keys were made by this attempt: keep them across a container restart
            if e.code in ("code_sent", "code_wait"):
                return {"need_code": True, "sent": e.code == "code_sent", "email": email}
            raise _refused(e) from None
        _took(answer, key, email)
        return status()


async def release() -> dict:
    """Frees this server's seat and turns Pro off here. When the service cannot be reached the seat stays
    taken there; the buyer frees it on the portal."""
    from paidtowallet_license import LicenseError
    async with _lock:
        key = _meta().get("key", "")
        if key and _read("token"):
            try:
                await asyncio.to_thread(_client().deactivate, key)
            except LicenseError as e:
                if e.code == "rate_limited":
                    raise _refused(e) from None
                log.debug("seat release failed, dropping the token anyway: %s", e)
            except LicenseServerError as e:
                log.debug("seat release skipped: %s", e)
        _set_meta(key=None, ended=None, lid=None, trial=None)
        _wipe_token()
        return status()


async def check_and_refresh() -> None:
    """Renews the token; the service checks the license and the seat again.

    - the key or the seat is gone (_FINAL) -> free mode, no more questions
    - expired -> free mode, go on asking: a renewed license answers with a new token
    - anything else (no network, a busy service) -> nothing changes (offline grace)
    Works without a token too: older versions deleted it when the license expired.
    """
    from paidtowallet_license import LicenseError
    async with _lock:
        key = _meta().get("key", "")
        if not key or refused() in _FINAL:
            return
        _set_meta(asked=int(time.time()))
        try:
            answer = await asyncio.to_thread(_client().refresh, key)
        except LicenseError as e:
            # Only the service ends a license; the same code raised here (status 0) may be a wrong clock.
            if e.status and (e.code == "expired" or e.code in _FINAL):
                _ended(e.code)
            else:
                log.debug("License refresh skipped (offline grace holds): %s", e)
            return
        except LicenseServerError as e:
            log.debug("License refresh skipped: %s", e)
            return
        _took(answer, key, "")


def ask_due() -> bool:
    """Whether the background loop may ask the service now. A restart does not count: the times are stored."""
    meta, now = _meta(), time.time()
    if not meta.get("key") or refused() in _FINAL or (meta.get("trial") and refused()):
        return False
    if 0 <= now - float(meta.get("asked") or 0) < _ASK_AGAIN:
        return False
    p = _payload()
    if not p:
        return True
    # A plan with a short token life is asked about a day before the token stops working.
    ends = int(p["exp"]) + int((p.get("claims") or {}).get("grace", OFFLINE_GRACE))
    return not 0 <= now - int(p["iat"]) < _ASK_EVERY or now >= ends - _ASK_AGAIN


async def refresh_loop(after=None) -> None:
    """Looks every two hours whether something is due; the service itself is asked only when ask_due() says so."""
    await asyncio.sleep(30)
    while True:
        try:
            if ask_due():
                await check_and_refresh()
        except Exception as e:
            log.debug("License refresh loop error: %s", e)
        if after:
            try:
                await after()
            except Exception as e:
                log.warning("Pro pack upkeep failed: %s", e)
        await asyncio.sleep(2 * 3600)
