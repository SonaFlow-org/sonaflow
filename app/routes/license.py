import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

import edition
import licensing
import pro_install
import pro_pack
from auth import AuthUser, require_admin, require_user

router = APIRouter(prefix="/api/license", tags=["license"])


class _ActivateReq(BaseModel):
    key: str
    email: str = ""
    code: str = ""


class _TrialReq(BaseModel):
    email: str


def _guard() -> None:
    if not edition.licensing_on():
        raise HTTPException(404, "Licensing is not used in this edition")


def _refusal(e: licensing.LicenseServerError) -> HTTPException:
    # detail is the service's error code; the panel turns it into a sentence
    detail = {"code": str(e), "retry_at": e.retry_at} if e.retry_at else str(e)
    return HTTPException(e.status if e.status in (429, 502, 503) else 403, detail)


async def _install_pack() -> dict:
    """The free build becomes Pro: fetch the pack and restart. {} when there is nothing to do."""
    todo = await asyncio.to_thread(pro_install.pending)
    if not todo:
        return {}
    try:
        await asyncio.to_thread(pro_install.install)
    except pro_install.PackError as e:
        return {"pack": {"state": "failed", "error": str(e)}}
    return {"pack": {"state": "installed", "restart": "auto" if pro_install.request_restart() else "manual"}}


@router.get("/status")
async def license_status(user: AuthUser = Depends(require_user)) -> dict:
    _guard()
    st = licensing.status()
    if user.is_admin:
        # Only the admin activates, and only they need the device id / portal.
        st["instance_id"] = licensing.instance_id()
        st["portal_url"] = licensing.portal_url()
        if st["state"] == "active":
            st["pack_pending"] = await asyncio.to_thread(pro_install.pending)
        else:
            st["form"] = licensing.form_values()
    return st


@router.post("/activate")
async def license_activate(req: _ActivateReq, user: AuthUser = Depends(require_admin)) -> dict:
    """Two calls for a new seat: key + email, answered with {"need_code": true}; then the same with the mailed code."""
    _guard()
    try:
        st = await licensing.activate(req.key, req.email, req.code)
    except licensing.LicenseServerError as e:
        raise _refusal(e)
    except Exception:
        raise HTTPException(502, "network")
    if st.get("need_code"):
        return st
    return {**st, **await _install_pack()}


@router.post("/refresh")
async def license_refresh(user: AuthUser = Depends(require_admin)) -> dict:
    """The buyer renewed and does not want to wait for the next scheduled check."""
    _guard()
    await licensing.check_and_refresh()
    st = licensing.status()
    return {**st, **(await _install_pack() if st["state"] == "active" else {})}


@router.post("/pack")
async def license_pack(user: AuthUser = Depends(require_admin)) -> dict:
    """The key is active but the pack is not here yet (no network that moment): try again."""
    _guard()
    st = licensing.status()
    if st["state"] != "active":
        raise HTTPException(403, "not_activated")
    return {**st, **await _install_pack()}


@router.post("/trial")
async def license_trial(req: _TrialReq, user: AuthUser = Depends(require_admin)) -> dict:
    """Mails the trial key to the address; the admin then activates with it like with a bought key."""
    _guard()
    try:
        return await licensing.trial(req.email)
    except licensing.LicenseServerError as e:
        raise _refusal(e)
    except Exception:
        raise HTTPException(502, "network")


@router.post("/release")
async def license_release(user: AuthUser = Depends(require_admin)) -> dict:
    # One-click deactivation of this server: frees its seat.
    _guard()
    try:
        st = await licensing.release()
    except licensing.LicenseServerError as e:
        raise _refusal(e)
    # The pack is deleted at the next start; asked for by hand, so nothing waits for silence.
    if pro_pack.status()["state"] == "active" and pro_install.request_restart():
        st["pack"] = {"state": "removed", "restart": "auto"}
    return st
