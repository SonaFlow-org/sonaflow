from __future__ import annotations
from fastapi import APIRouter, Depends
import aiosqlite
import cache
from auth import AuthUser, require_user
from db import get_db

router = APIRouter(prefix="/api", tags=["system"])

@router.get("/health")
async def health() -> dict:
    return {"ok": True}

@router.get("/settings/public")
async def get_public_settings():
    """Public settings accessible without admin privileges (e.g. for player)."""
    return {
        "playback_source": await cache.get_setting("playback_source", "local"),
    }

@router.get("/system/visualizers")
async def list_visualizers(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db)
):
    """Returns list of JS visualizer files accounting for activity status and sort order."""
    from pathlib import Path
    from auth import AuthUser
    vis_dir = Path(__file__).parent.parent / "static" / "js" / "visualizers"
    if not vis_dir.exists():
        return []
    
    # 1. Collect all .js files
    files = sorted([f.name for f in vis_dir.glob("*.js")])
    
    # 2. Retrieve configs from DB
    rows = await (await db.execute(
        "SELECT scope, provider_name, is_enabled, sort_order FROM provider_configs "
        "WHERE (scope='visualizers') OR (scope='user' AND scope_id=? AND provider_name LIKE '%.js')",
        (str(user.id),)
    )).fetchall()
    
    configs = {}
    for r in rows:
        sc, p = r["scope"], r["provider_name"]
        configs.setdefault(sc, {})[p] = {"enabled": bool(r["is_enabled"]), "order": r["sort_order"]}
    
    sys_configs = configs.get('visualizers', {})
    my_configs = configs.get('user', {})
    
    # 3. Filter and prepare for sorting
    res = []
    for f in files:
        conf = sys_configs.get(f, {"enabled": True, "order": 999})
        my_conf = my_configs.get(f, {"enabled": None})
        
        # If system-disabled — forcefully disabled
        is_enabled = conf["enabled"]
        # If system-enabled — check individual user setting
        if is_enabled and my_conf["enabled"] is not None:
            is_enabled = my_conf["enabled"]
            
        if is_enabled:
            res.append((conf["order"] if conf["order"] is not None else 999, f))
    
    # 4. Sort by order and return filenames
    res.sort(key=lambda x: x[0])
    return [x[1] for x in res]
