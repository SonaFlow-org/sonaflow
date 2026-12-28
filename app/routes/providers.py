from __future__ import annotations
import asyncio
from fastapi import APIRouter, Depends
import aiosqlite

from auth import AuthUser, require_user
from db import get_db
from models import ProviderStatus
from providers import registry
from providers.base import BaseProvider
from pydantic import BaseModel

router = APIRouter(prefix="/api/providers", tags=["providers"])

class _ProviderOrderReq(BaseModel):
    order: list[str]

async def _get_provider_health(p: BaseProvider, db: aiosqlite.Connection, force: bool = False) -> tuple[bool, str | None]:
    if not force:
        cached = registry.get_cached_health(p.name)
        if cached.get("ok") is not None:
            return cached["ok"], cached["err"]
        return True, None

    try:
        ok, err = await asyncio.wait_for(p.health(), timeout=10.0)
        auth = await asyncio.wait_for(p.has_auth(), timeout=5.0)
        await registry.update_health(p.name, ok, err, auth, db=db)
        return ok, err
    except Exception as e:
        return False, f"{type(e).__name__}: {e}"

async def _status_for(p: BaseProvider, enabled: bool, user: AuthUser, db: aiosqlite.Connection, force: bool = False) -> ProviderStatus:
    ok, err = True, None
    has_auth = not p.requires_auth

    if enabled:
        ok, err = await _get_provider_health(p, db, force=force)
        cached = registry.get_cached_health(p.name)
        has_auth = cached.get("auth")
        if has_auth is None and force:
             try: has_auth = await p.has_auth()
             except: has_auth = False
        if has_auth is None:
            has_auth = not p.requires_auth
    else:
        err = "disabled"

    cursor = await db.execute(
        """
        SELECT sort_order FROM provider_configs 
        WHERE (scope='user' AND scope_id=? AND provider_name=?) 
           OR (scope='system' AND scope_id='' AND provider_name=?)
        ORDER BY CASE WHEN scope='user' THEN 1 ELSE 2 END
        LIMIT 1
        """,
        (str(user.id), p.name, p.name)
    )
    row = await cursor.fetchone()
    order = row[0] if row and row[0] is not None else p.default_order

    info = _plugin_info(p)
    client_entry = _client_entry(p, info["plugin_id"])

    return ProviderStatus(
        name=p.name,
        display_name=p.display_name or p.name,
        enabled=enabled,
        healthy=ok,
        requires_auth=p.requires_auth,
        has_auth=has_auth,
        can_download=p.can_download,
        order=order,
        icon=p.icon,
        error=err,
        track_url_template=getattr(p, "track_url_template", "") or "",
        provides_search=bool(getattr(p, "provides_search", True)),
        client_entry=client_entry,
        **info,
    )


def _client_entry(p: BaseProvider, plugin_id: str) -> str:
    script = getattr(p, "client_script", "") or ""
    if not script:
        return ""
    return f"/api/extensions/{plugin_id}/static/{script}" if plugin_id else ""


def _plugin_info(p: BaseProvider) -> dict:
    try:
        import plugin_manager
        return plugin_manager.plugin_info_for_provider(p)
    except Exception:
        return {"plugin_id": "", "has_deps": False, "deps_ready": True}

@router.get("", response_model=list[ProviderStatus])
@router.get("/", response_model=list[ProviderStatus])
async def list_providers(
    refresh: bool = False,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db)
) -> list[ProviderStatus]:
    rows = await (await db.execute(
        "SELECT scope, scope_id, provider_name, is_enabled FROM provider_configs "
        "WHERE (scope='system' AND scope_id='') OR (scope='role' AND scope_id=? )",
        (user.role,)
    )).fetchall()
    
    allowed_map = {p.name: p.default_enabled for p in registry.get_all_raw() if not getattr(p, "hidden", False)}
    for r in rows:
        p_name = r["provider_name"]
        if not r["is_enabled"]:
            allowed_map[p_name] = False
        else:
            if p_name in allowed_map and not allowed_map[p_name]:
                allowed_map[p_name] = True

    user_rows = await (await db.execute(
        "SELECT provider_name, is_enabled FROM provider_configs WHERE scope='user' AND scope_id=?",
        (str(user.id),)
    )).fetchall()
    user_prefs = {r["provider_name"]: bool(r["is_enabled"]) for r in user_rows}

    visible = []
    for p in registry.get_all_raw():
        if getattr(p, "hidden", False):
            continue
        if not allowed_map.get(p.name, p.default_enabled):
            continue
        is_enabled = user_prefs.get(p.name, True)
        visible.append((p, is_enabled))
    
    results = await asyncio.gather(*[_status_for(p, is_enabled, user, db, force=refresh) for p, is_enabled in visible])
    return sorted(results, key=lambda s: s.order)

# Hidden providers (storage, no search tab) are left out of the list above, but
# may still bring client code, e.g. an Audio Source entry.
@router.get("/client-entries")
async def hidden_client_entries(user: AuthUser = Depends(require_user)) -> list[str]:
    out = []
    for p in registry.get_all_raw():
        if getattr(p, "hidden", False):
            entry = _client_entry(p, _plugin_info(p)["plugin_id"])
            if entry:
                out.append(entry)
    return out


@router.post("/{name}/enable")
async def set_enabled(
    name: str, 
    enabled: bool,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db)
) -> list[ProviderStatus]:
    await registry.set_state(db, "user", str(user.id), name, enabled)
    return await list_providers(user=user, db=db)

@router.post("/order")
async def set_order(
    req: _ProviderOrderReq,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db)
) -> list[ProviderStatus]:
    for idx, p_name in enumerate(req.order):
        await registry.set_state(db, "user", str(user.id), p_name, True, idx)
    return await list_providers(user=user, db=db)
