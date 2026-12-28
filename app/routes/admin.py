from __future__ import annotations
"""
Admin panel routes: user and session management.
All routes require is_admin=True or ACCESS_ADMIN_PANEL permission.
"""
from security import (ROLE_PERMISSIONS, USER_RIGHTS, Permission,
                      effective_rights, right_locked)

import shutil
import asyncio
import os
import secrets
import platform
import sys
from pathlib import Path
from typing import Optional
import aiosqlite
from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from auth import AuthUser, hash_password, load_user, require_admin, require_permission, require_user
from db import get_db
from device_bus import _fallback_name, detect_kind, device_bus
import avatars
import cache

router = APIRouter(prefix="/api/admin", tags=["admin"])


_VALID_ROLES = {"admin", "user", "children"}


def _assignable_roles() -> set[str]:
    """Roles this edition may hand out. Without user_roles an install still has
    as many accounts as it likes, they are all plain users."""
    import edition
    return _VALID_ROLES if edition.feature("user_roles") else {"user"}

# Admin panel router


def _dir_size(path: Path) -> int:
    total = 0
    if not path.exists():
        return 0
    try:
        for item in path.rglob("*"):
            if item.is_file():
                try:
                    total += item.stat().st_size
                except OSError:
                    continue
    except OSError:
        return total
    return total


def _plugin_cache_dirs() -> list:
    import plugin_manager
    return plugin_manager.cache_dirs()


def _server_cache_sizes() -> dict:
    from config import settings

    paths = {
        "images": settings.image_cache_dir,
        "music": settings.stream_cache_dir,
    }
    parts = {name: _dir_size(path) for name, path in paths.items()}
    # Caches owned by plugins are named by the plugin, not by the core: the card
    # lists whatever is installed instead of hardcoding somebody else's folder.
    extra = [
        {"key": c["key"], "label": c["label"], "bytes": _dir_size(c["path"])}
        for c in _plugin_cache_dirs()
    ]
    return {
        "total_bytes": sum(parts.values()) + sum(e["bytes"] for e in extra),
        "parts": {f"{name}_bytes": size for name, size in parts.items()},
        "plugin_caches": extra,
    }


class CreateUserReq(BaseModel):
    login: str
    password: str
    display_name: Optional[str] = None
    role: str = "user"


class UpdateUserReq(BaseModel):
    display_name: Optional[str] = None
    password: Optional[str] = None
    role: Optional[str] = None


# ---------- Users ----------

@router.get("/users")
async def list_users(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    if user.role == "admin":
        rows = await (await db.execute(
            "SELECT id, login, display_name, is_admin, role, created_at, last_seen_at, subsonic_token "
            "FROM users ORDER BY id"
        )).fetchall()
    else:
        # Non-admin sees only THEMSELVES
        rows = await (await db.execute(
            "SELECT id, login, display_name, is_admin, role, created_at, last_seen_at, subsonic_token "
            "FROM users WHERE id = ?", (user.id,)
        )).fetchall()
    return [{**dict(r), "avatar": avatars.version(r["id"])} for r in rows]


@router.get("/users/{user_id}")
async def get_user(
    user_id: int,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    if not user.is_admin and user_id != user.id:
        raise HTTPException(403, "Forbidden")
    
    row = await (await db.execute(
        "SELECT id, login, display_name, is_admin, role, created_at, last_seen_at, subsonic_token FROM users WHERE id = ?",
        (user_id,)
    )).fetchone()
    
    if not row:
        raise HTTPException(404, "User not found")
    return {**dict(row), "avatar": avatars.version(user_id)}


@router.post("/users", status_code=201)
async def create_user(
    req: CreateUserReq,
    _admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    if not _admin.is_admin:
        raise HTTPException(403, "Only an administrator can create users")
    import edition
    if not edition.feature("multi_user"):
        raise HTTPException(402, "Adding users requires an active Pro license")
    # Free covers a household, not a public service. Accounts that already exist
    # keep working past the cap — only creating one more is refused.
    cap = int(edition.effective_limits().get("users", 0) or 0)
    if cap:
        seats = (await (await db.execute("SELECT COUNT(*) FROM users")).fetchone())[0]
        if seats >= cap:
            paid = edition.EDITION.get("requires_license") and edition._license_ok()
            raise HTTPException(402, f"Pro covers up to {cap} accounts; Business removes the limit" if paid
                                else f"Free covers up to {cap} accounts; Pro raises the limit")
    if not req.login.strip():
        raise HTTPException(400, "Login cannot be empty")
    if req.role not in _assignable_roles():
        raise HTTPException(400, f"Invalid role: {req.role}")
    is_admin = req.role == "admin"
    try:
        await db.execute(
            "INSERT INTO users (login, display_name, password_hash, is_admin, role, subsonic_token) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (req.login.strip(), req.display_name, hash_password(req.password), is_admin, req.role,
             secrets.token_hex(16)),
        )
        await db.commit()
    except Exception:
        raise HTTPException(409, f"User '{req.login}' already exists")
    row = await (await db.execute(
        "SELECT id, login, display_name, is_admin, role, created_at FROM users WHERE login = ?",
        (req.login.strip(),),
    )).fetchone()
    # A restored backup rewinds the id counter: the id may have had another owner.
    avatars.remove(row["id"])
    return dict(row)


@router.patch("/users/{user_id}")
async def update_user(
    user_id: int,
    req: UpdateUserReq,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    # Allow modifying SELF (even if non-admin)
    is_self = (user_id == user.id)
    if not user.is_admin and not is_self:
        raise HTTPException(403, "You can only edit your own profile")

    updates: list[str] = []
    params: list = []
    if "display_name" in req.model_fields_set:  # an explicit null clears the name
        updates.append("display_name = ?")
        params.append((req.display_name or "").strip() or None)
    if req.password is not None:
        if not req.password.strip():
            raise HTTPException(400, "Password cannot be empty")
        from auth import hash_password
        updates.append("password_hash = ?")
        params.append(hash_password(req.password))
    if req.role is not None:
        # Get target user's current role
        row = await (await db.execute("SELECT role FROM users WHERE id = ?", (user_id,))).fetchone()
        current_role = row["role"] if row else None
        
        if req.role != current_role:
            # Only ADMIN can change roles to ANOTHER role
            if not user.is_admin:
                 raise HTTPException(403, "Only an administrator can change roles")
            if req.role not in _assignable_roles():
                raise HTTPException(400, f"Invalid role: {req.role}")
            if user_id == user.id and req.role != "admin":
                raise HTTPException(400, "Cannot revoke administrator rights from oneself")
            updates.append("role = ?")
            params.append(req.role)
            updates.append("is_admin = ?")
            params.append(req.role == "admin")
    if not updates:
        raise HTTPException(400, "No fields to update")
    params.append(user_id)
    await db.execute(f"UPDATE users SET {', '.join(updates)} WHERE id = ?", params)
    await db.commit()
    return {"ok": True}


# ---------- Per-user library visibility (Admin only) ----------

class LibraryPrefsReq(BaseModel):
    see_shared_roots: Optional[bool] = None
    see_others_downloads: Optional[bool] = None
    see_others_uploads: Optional[bool] = None
    see_others_imports: Optional[bool] = None


class LibraryFolderReq(BaseModel):
    path: str
    name: Optional[str] = None


class UserRightsReq(BaseModel):
    can_upload: Optional[bool] = None
    can_download: Optional[bool] = None
    can_mark_18plus: Optional[bool] = None


async def _user_exists(db: aiosqlite.Connection, user_id: int) -> None:
    row = await (await db.execute("SELECT id FROM users WHERE id = ?", (user_id,))).fetchone()
    if not row:
        raise HTTPException(404, "User not found")


def _notify_library_access(user_id: int) -> None:
    import library_visibility
    library_visibility.notify_access(user_id)


async def _library_folders(db: aiosqlite.Connection, user_id: int) -> list[dict]:
    import library_visibility
    rows = await (await db.execute(
        """SELECT g.id, g.root_id, g.path_prefix, COALESCE(g.name, r.name) AS name,
                  r.path AS root_path, r.is_private
           FROM user_library_grants g
           JOIN local_library_roots r ON r.id = g.root_id
           WHERE g.user_id = ?
           ORDER BY g.id""",
        (user_id,),
    )).fetchall()
    out = []
    for r in rows:
        grant = library_visibility.Grant(
            root_id=int(r["root_id"]), prefix=r["path_prefix"] or "", name=r["name"] or ""
        )
        full_path = r["root_path"]
        if grant.prefix:
            full_path = f"{r['root_path'].rstrip('/')}/{grant.prefix}"
        out.append({
            "id": r["id"],
            "root_id": grant.root_id,
            "prefix": grant.prefix,
            "name": grant.name,
            "path": full_path,
            "is_private_root": bool(r["is_private"]),
            "track_count": await library_visibility.grant_track_count(db, grant),
        })
    return out


@router.get("/users/{user_id}/library")
async def get_user_library_visibility(
    user_id: int,
    _admin: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
):
    import library_visibility
    await _user_exists(db, user_id)
    return {
        "prefs": await library_visibility.load_prefs(db, user_id),
        "folders": await _library_folders(db, user_id),
        **await _rights_payload(db, user_id),
    }


async def _rights_payload(db: aiosqlite.Connection, user_id: int) -> dict:
    target = await load_user(db, user_id)
    return {
        "rights": effective_rights(target),
        "rights_locked": [name for name in USER_RIGHTS if right_locked(target.role, name)],
    }


@router.patch("/users/{user_id}/rights")
async def set_user_rights(
    user_id: int,
    req: UserRightsReq,
    _admin: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
):
    from main import invalidate_session_cache
    target = await load_user(db, user_id)
    if not target:
        raise HTTPException(404, "User not found")
    rights = dict(target.rights)
    for name, value in req.model_dump(exclude_none=True).items():
        if right_locked(target.role, name):
            raise HTTPException(400, f"The role decides this right: {name}")
        # A value equal to the role's own is not an override, so a later role
        # change takes it along.
        if value == (USER_RIGHTS[name] in ROLE_PERMISSIONS.get(target.role, set())):
            rights.pop(name, None)
        else:
            rights[name] = value
    names = list(USER_RIGHTS)
    await db.execute(
        f"INSERT OR REPLACE INTO user_rights (user_id, {', '.join(names)}) VALUES (?, ?, ?, ?)",
        (user_id, *[rights.get(name) for name in names]),
    )
    await db.commit()
    invalidate_session_cache()
    _notify_library_access(user_id)
    return {"ok": True, **await _rights_payload(db, user_id)}


@router.patch("/users/{user_id}/library")
async def set_user_library_visibility(
    user_id: int,
    req: LibraryPrefsReq,
    _admin: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
):
    import library_visibility
    await _user_exists(db, user_id)
    current = await library_visibility.load_prefs(db, user_id)
    incoming = req.dict(exclude_none=True)
    current.update({k: bool(v) for k, v in incoming.items() if k in library_visibility.PREF_KEYS})
    await db.execute(
        f"""INSERT INTO user_library_prefs (user_id, {', '.join(library_visibility.PREF_KEYS)}, updated_at)
            VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(user_id) DO UPDATE SET
              see_shared_roots=excluded.see_shared_roots,
              see_others_downloads=excluded.see_others_downloads,
              see_others_uploads=excluded.see_others_uploads,
              see_others_imports=excluded.see_others_imports,
              updated_at=CURRENT_TIMESTAMP""",
        (user_id, *[current[k] for k in library_visibility.PREF_KEYS]),
    )
    await db.commit()
    library_visibility.dlog("prefs saved user=%s %s", user_id, current)
    _notify_library_access(user_id)
    return {"ok": True, "prefs": current}


@router.post("/users/{user_id}/library/folders", status_code=201)
async def add_user_library_folder(
    user_id: int,
    req: LibraryFolderReq,
    _admin: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Give one user access to a folder. Inside an indexed root it becomes a
    grant (no rescan, no duplicate index rows); outside any root a private root
    is created — the caller then scans it via /api/library/roots/{id}/scan."""
    import library_visibility
    import local_library
    await _user_exists(db, user_id)

    raw_path = (req.path or "").strip()
    if not raw_path:
        raise HTTPException(400, "Path cannot be empty")
    target = Path(raw_path).expanduser()
    if not target.is_dir():
        raise HTTPException(400, f"Path does not exist: {raw_path}")

    name = (req.name or "").strip() or target.name or raw_path
    resolved = await library_visibility.resolve_path(db, raw_path)
    needs_scan = False

    if resolved:
        root_id, prefix = resolved
    else:
        root = await local_library.add_root(
            db, path=raw_path, name=name, owner_id=user_id, scan=False
        )
        root_id, prefix = int(root["id"]), ""
        await db.execute(
            "UPDATE local_library_roots SET is_private = TRUE, visibility = ? WHERE id = ?",
            (library_visibility.VIS_PRIVATE, root_id),
        )
        await db.commit()
        needs_scan = True

    existing = await library_visibility.covering_grant(db, user_id, root_id, prefix)
    if existing:
        raise HTTPException(409, f"Already granted via '{existing['name'] or existing['path_prefix'] or '/'}'")

    await db.execute(
        "INSERT INTO user_library_grants (user_id, root_id, path_prefix, name) VALUES (?, ?, ?, ?)",
        (user_id, root_id, prefix, name),
    )
    await db.commit()
    library_visibility.dlog(
        "grant added user=%s root=%s prefix=%r scan=%s", user_id, root_id, prefix, needs_scan
    )
    _notify_library_access(user_id)
    return {"ok": True, "root_id": root_id, "prefix": prefix, "needs_scan": needs_scan}


@router.delete("/users/{user_id}/library/folders/{grant_id}")
async def delete_user_library_folder(
    user_id: int,
    grant_id: int,
    _admin: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
):
    row = await (await db.execute(
        "SELECT root_id FROM user_library_grants WHERE id = ? AND user_id = ?",
        (grant_id, user_id),
    )).fetchone()
    if not row:
        raise HTTPException(404, "Folder grant not found")
    root_id = int(row["root_id"])
    await db.execute("DELETE FROM user_library_grants WHERE id = ?", (grant_id,))
    await db.commit()

    # A private root with no grants left is invisible to everyone — drop it so
    # its index rows do not linger.
    left = await (await db.execute(
        """SELECT (SELECT COUNT(*) FROM user_library_grants WHERE root_id = ?) AS grants,
                  (SELECT is_private FROM local_library_roots WHERE id = ?) AS is_private""",
        (root_id, root_id),
    )).fetchone()
    dropped_root = False
    if left and left["is_private"] and not left["grants"]:
        await db.execute("DELETE FROM local_library_roots WHERE id = ?", (root_id,))
        await db.commit()
        dropped_root = True
    _notify_library_access(user_id)
    return {"ok": True, "dropped_root": dropped_root}


# ---------- Visualizers Management (Admin + self-service) ----------
# Non-admins are scoped to their own visualizer prefs inside each handler below;
# uploading new files stays admin-only via _require_full_admin.

@router.get("/visualizers")
async def list_admin_visualizers(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """List all visualizer files with their status from DB."""
    from pathlib import Path
    vis_dir = Path(__file__).parent.parent / "static" / "js" / "visualizers"
    if not vis_dir.exists():
        return []
    
    # 1. Files on disk
    files = sorted([f.name for f in vis_dir.glob("*.js")])
    
    # 2. Configs from DB
    # Fetch both 'visualizers' (global) and 'user' (personal)
    rows = await (await db.execute(
        "SELECT scope, provider_name, is_enabled, sort_order FROM provider_configs "
        "WHERE (scope='visualizers') OR (scope='user' AND scope_id=? AND provider_name LIKE '%.js')",
        (str(user.id),)
    )).fetchall()
    
    configs = {}
    for r in rows:
        sc, p = r["scope"], r["provider_name"]
        configs.setdefault(sc, {})[p] = {"enabled": bool(r["is_enabled"]), "order": r["sort_order"]}
    
    vis_configs = configs.get('visualizers', {})
    my_configs = configs.get('user', {})
    
    res = []
    import re
    label_re = re.compile(r"static\s+label\s*=\s*['\"](.+?)['\"]")
    
    for f in files:
        conf = vis_configs.get(f, {"enabled": True, "order": 999})
        my_conf = my_configs.get(f, {"enabled": None})
        
        # Try to extract human-readable name from file
        display_name = f.replace("-visualizer.js", "").replace(".js", "").replace("-", " ").title()
        try:
            content = (vis_dir / f).read_text(encoding="utf-8")
            match = label_re.search(content)
            if match:
                display_name = match.group(1)
        except: pass
        
        # Regular users cannot see what is globally disabled by admin
        if not user.is_admin and not conf["enabled"]:
            continue

        res.append({
            "name": f,
            "display_name": display_name,
            "enabled": conf["enabled"],
            "order": conf["order"],
            "my": my_conf
        })
        
    # Sort by sort order
    res.sort(key=lambda x: x["order"] if x["order"] is not None else 999)
    return res


@router.post("/visualizers/save")
async def save_admin_visualizer(
    req: dict, # {provider, enabled, order}
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Save visualizer status."""
    from providers import registry
    p_name = req.get("provider")
    enabled = req.get("enabled")
    order = req.get("order")
    
    scope = "visualizers"
    scope_id = ""
    if not user.is_admin:
        scope = "user"
        scope_id = str(user.id)
        if enabled:
            # Check if disabled by admin
            row = await (await db.execute(
                "SELECT is_enabled FROM provider_configs WHERE scope='visualizers' AND provider_name=?", 
                (p_name,)
            )).fetchone()
            if row and not row[0]:
                raise HTTPException(403, "This visualizer is disabled by administrator")
    
    # Use registry state handling for provider_configs
    await registry.set_state(db, scope, scope_id, p_name, bool(enabled), order)
    return {"ok": True}


@router.post("/visualizers/order")
async def save_admin_visualizers_order(
    req: dict, # {order: ["v1.js", "v2.js", ...]}
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Bulk save visualizer order."""
    order_list = req.get("order", [])
    for idx, p_name in enumerate(order_list):
        scope = "visualizers"
        scope_id = ""
        if not user.is_admin:
            scope = "user"
            scope_id = str(user.id)

        await db.execute(
            f"""
            INSERT INTO provider_configs (scope, scope_id, provider_name, sort_order, is_enabled)
            VALUES (?, ?, ?, ?, (
                SELECT is_enabled FROM provider_configs 
                WHERE scope=? AND scope_id=? AND provider_name=?
                UNION ALL SELECT 1 LIMIT 1
            ))
            ON CONFLICT(scope, scope_id, provider_name) DO UPDATE SET sort_order=excluded.sort_order
            """,
            (scope, scope_id, p_name, idx, scope, scope_id, p_name)
        )
    await db.commit()
    return {"ok": True}


@router.delete("/users/{user_id}")
async def delete_user(
    user_id: int,
    admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    if not admin.is_admin:
        raise HTTPException(403, "Only an administrator can delete users")
    if user_id == admin.id:
        raise HTTPException(400, "Cannot delete oneself")
    result = await db.execute("DELETE FROM users WHERE id = ?", (user_id,))
    await db.commit()
    if result.rowcount == 0:
        raise HTTPException(404, "User not found")
    device_bus.kick_user(user_id)
    avatars.remove(user_id)
    return {"ok": True}


# ---------- Sessions ----------

@router.get("/users/{user_id}/sessions")
async def user_sessions(
    user_id: int,
    request: Request,
    _admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    if not _admin.is_admin and _admin.id != user_id:
        raise HTTPException(403, "Access denied")
    current_token = request.cookies.get("sf_session")
    rows = await (await db.execute(
        "SELECT token, created_at, last_seen_at, user_agent, ip, "
        "device_name, device_kind "
        "FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC",
        (user_id,),
    )).fetchall()
    # Return truncated token for UI (first 16 chars)
    return [
        {
            **dict(r),
            "token_short": r["token"][:16] + "...",
            "token": r["token"],
            "is_current": bool(current_token and r["token"] == current_token),
            "device_name": r["device_name"] or _fallback_name(r["user_agent"] or "", r["device_kind"] or detect_kind(r["user_agent"] or "")),
        }
        for r in rows
    ]


@router.delete("/users/{user_id}/sessions/others")
async def revoke_other_user_sessions(
    user_id: int,
    request: Request,
    _admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    current_token = request.cookies.get("sf_session")
    if not current_token:
        raise HTTPException(400, "Current session not found")
    result = await db.execute(
        "DELETE FROM sessions WHERE user_id = ? AND token != ?",
        (user_id, current_token),
    )
    await db.commit()
    device_bus.kick_user(user_id, exclude_token=current_token)
    return {"ok": True, "deleted": result.rowcount}


@router.delete("/sessions/{token}")
async def revoke_session(
    token: str,
    _admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    await db.execute("DELETE FROM sessions WHERE token = ?", (token,))
    await db.commit()
    device_bus.kick(token)
    return {"ok": True}
# ---------- System Statistics ----------

@router.get("/stats")
async def get_stats(
    _admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    from config import settings
    from providers import registry
    import library

    # 1. Library (downloads) — from DB, no disk scan
    row = await (await db.execute(
        "SELECT COUNT(*) AS c, COALESCE(SUM(file_size), 0) AS s FROM downloads "
        "WHERE file_path IS NOT NULL AND file_path NOT LIKE 'local-root:%'"
    )).fetchone()
    downloads_count = row["c"] if row else 0
    total_size = row["s"] if row else 0

    # 1a. DB Statistics
    db_track_count = 0
    row = await (await db.execute("SELECT COUNT(*) FROM local_library_tracks")).fetchone()
    if row: db_track_count = row[0]
    
    db_file_size = 0
    db_path = Path(settings.database_path)
    if db_path.exists():
        db_file_size = db_path.stat().st_size

    # 2. Disk
    dl_path = settings.downloads_dir.resolve()
    try:
        usage = shutil.disk_usage(dl_path)
    except Exception:
        usage = None

    # 3. Modules: FFmpeg
    ffmpeg_path = shutil.which("ffmpeg")
    
    # 4. Provider state
    all_p = registry.get_all_raw()
    
    # Count enabled providers at system level (Admin control)
    rows = await (await db.execute(
        "SELECT provider_name, is_enabled FROM provider_configs WHERE scope='system' AND scope_id=''"
    )).fetchall()
    sys_configs = {r["provider_name"]: bool(r["is_enabled"]) for r in rows}
    
    enabled_count = sum(1 for p in all_p if sys_configs.get(p.name, p.default_enabled))
    
    return {
        "library": {
            "track_count": downloads_count, # Downloaded
            "total_size_bytes": total_size,
            "db_track_count": db_track_count, # Total in DB
            "db_file_size": db_file_size, # DB size on server
            "downloads_path": str(dl_path),
        },
        "server_cache": _server_cache_sizes(),
        "disk": {
            "total": usage.total if usage else 0,
            "used": usage.used if usage else 0,
            "free": usage.free if usage else 0,
        },
        "system": {
            "os": platform.system(),
            "os_release": platform.release(),
            "python_version": sys.version.split()[0],
            "cpu_count": os.cpu_count(),
        },
        "modules": {
            "ffmpeg": {
                "ok": bool(ffmpeg_path),
                "path": ffmpeg_path or "not found",
            },
            "sqlite": {
                "ok": True, # Running here means DB is functional
            },
            "providers": {
                "total": len(all_p),
                "enabled": enabled_count,
            }
        }
    }


@router.delete("/server-cache")
async def clear_server_cache(
    _admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    from config import settings

    before = _server_cache_sizes()
    targets = [
        settings.image_cache_dir,
        settings.stream_cache_dir,
        *[c["path"] for c in _plugin_cache_dirs()],
    ]

    for root in targets:
        root.mkdir(parents=True, exist_ok=True)
        for child in root.iterdir():
            try:
                if child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    child.unlink(missing_ok=True)
            except OSError:
                pass

    await db.execute("DELETE FROM image_cache")
    await db.commit()

    after = _server_cache_sizes()
    return {
        "ok": True,
        "removed_bytes": max(0, before["total_bytes"] - after["total_bytes"]),
        "server_cache": after,
    }


# ---------- System Settings ----------

@router.get("/settings")
async def get_admin_settings(
    _admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
):
    from config import settings
    
    # 1. Determine which setting keys are required by active modules
    from providers import registry
    from providers.charts import TopChartsProvider
    
    required = registry.get_required_settings()
    charts_p = registry.get("top_charts")
    if charts_p and getattr(charts_p, "name", None) == "top_charts":
        required.update(charts_p.get_required_settings())

    # 2. Get TTL settings
    charts_ttl = await cache.get_setting("charts_cache_ttl", "172800")
    search_ttl = await cache.get_setting("search_cache_ttl", "172800")
    from transcoder import transcoder
    transcoded_cache_max_gb = await transcoder.cache_limit_gb()
    image_cache_max_gb = await cache.get_setting("image_cache_max_gb", str(settings.image_cache_max_gb))
    stream_cache_max_gb = await cache.get_setting("stream_cache_max_gb", "2")
    video_hls_cache_max_gb = await cache.get_setting("video_hls_cache_max_gb", "0.2")

    def _float_or(value: str | None, default: float) -> float:
        try:
            return float(value if value not in (None, "") else default)
        except (ValueError, TypeError):
            return default
    
    def mask(s: str) -> str:
        if not s: return ""
        if len(s) <= 8: return "****"
        return s[:4] + "...." + s[-4:]

    res = {
        "charts_cache_ttl_hr": int(charts_ttl) // 3600,
        "search_cache_ttl_hr": int(search_ttl) // 3600,
        "playback_source": await cache.get_setting("playback_source", "local"),
        "default_download_format": await cache.get_setting("default_download_format", "mp3"),
        "default_layout": await cache.get_setting("default_layout", "flat"),
        # Same defaults the player reads from /api/user/settings: two answers to
        # "is the cache on" meant the panel showed off while it was on, and
        # saving the page then really turned it off.
        "browser_track_cache": await cache.get_setting(
            "browser_track_cache", str(settings.default_browser_track_cache)) in ("1", "true", "True", True),
        "browser_cache_limit_gb": _float_or(
            await cache.get_setting("browser_cache_limit_gb", str(settings.default_browser_cache_limit_gb)),
            settings.default_browser_cache_limit_gb),
        "browser_image_cache_limit_mb": _float_or(
            await cache.get_setting("browser_image_cache_limit_mb", str(settings.default_browser_image_cache_limit_mb)),
            settings.default_browser_image_cache_limit_mb),
        "image_cache_max_gb": _float_or(image_cache_max_gb, settings.image_cache_max_gb),
        "stream_cache_max_gb": _float_or(stream_cache_max_gb, 2.0),
        "transcoded_cache_max_gb": transcoded_cache_max_gb,
        "video_hls_cache_max_gb": _float_or(video_hls_cache_max_gb, 0.2),
        # Which plugin-owned caches exist right now, so the panel can leave out a
        # limit for a cache nothing writes to.
        "plugin_cache_keys": [c["key"] for c in _plugin_cache_dirs()],
        "transcoding": await cache.get_setting("transcoding", "1") in ("1", "true", "True", True),
        "covers_auto": await cache.get_setting("covers_auto", "1") in ("1", "true", "True", True),
        "covers_auto_scan": await cache.get_setting("covers_auto_scan", "0") in ("1", "true", "True", True),
        "waveform_auto": await cache.get_setting("waveform_auto", "1") in ("1", "true", "True", True),
        "scan_interval_hours": _float_or(await cache.get_setting("scan_interval_hours", "0"), 0.0),
        "covers_auto_style": await cache.get_setting("covers_auto_style", "random"),
    }

    # 3. Fill only required module setting keys
    for key in required:
        val = await cache.get_setting(key, getattr(settings, key, ""))
        res[key] = mask(val)

    return res


@router.get("/settings/schema")
async def get_settings_schema(
    _admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
):
    """Returns required settings schema based on loaded modules."""
    from providers import registry
    return registry.get_settings_schema()



@router.post("/settings")
async def update_admin_settings(
    req: dict,
    _admin: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
):
    transcoded_limit = None
    if "transcoded_cache_max_gb" in req:
        from transcoder import validate_cache_limit
        try:
            transcoded_limit = validate_cache_limit(req["transcoded_cache_max_gb"])
        except (ValueError, TypeError, OverflowError):
            raise HTTPException(400, "Transcoded cache limit must be a non-negative number in GB")

    if "charts_cache_ttl_hr" in req:
        val = int(req["charts_cache_ttl_hr"]) * 3600
        await cache.set_setting("charts_cache_ttl", str(val))
        
    if "search_cache_ttl_hr" in req:
        val = int(req["search_cache_ttl_hr"]) * 3600
        await cache.set_setting("search_cache_ttl", str(val))

    if "playback_source" in req:
        val = str(req["playback_source"]).strip()
        import storage
        if val in storage.playback_keys():
            await cache.set_setting("playback_source", val)

    if "default_download_format" in req:
        val = str(req["default_download_format"]).strip().lower()
        if val in ("mp3", "flac", "opus", "aac", "m4a", "ogg", "wav"):
            await cache.set_setting("default_download_format", val)

    if "default_layout" in req:
        from ingest.organizer import LAYOUT_CHOICES
        val = str(req["default_layout"]).strip().lower()
        if val in LAYOUT_CHOICES:
            await cache.set_setting("default_layout", val)

    if "covers_auto" in req:
        await cache.set_setting("covers_auto", "1" if req["covers_auto"] else "0")

    if "covers_auto_scan" in req:
        await cache.set_setting("covers_auto_scan", "1" if req["covers_auto_scan"] else "0")

    if "waveform_auto" in req:
        await cache.set_setting("waveform_auto", "1" if req["waveform_auto"] else "0")

    if "scan_interval_hours" in req:
        try:
            hours = max(0.0, min(168.0, float(req["scan_interval_hours"])))
        except (TypeError, ValueError):
            raise HTTPException(400, "scan_interval_hours must be a number of hours")
        await cache.set_setting("scan_interval_hours", str(hours))

    if "covers_auto_style" in req:
        from covers.styles import STYLE_IDS
        val = str(req["covers_auto_style"]).strip().lower()
        if val in STYLE_IDS or val == "random":
            await cache.set_setting("covers_auto_style", val)

    if "browser_track_cache" in req:
        await cache.set_setting("browser_track_cache", "1" if req["browser_track_cache"] else "0")

    if "browser_cache_limit_gb" in req:
        try:
            val = float(req["browser_cache_limit_gb"])
            if val > 0:
                await cache.set_setting("browser_cache_limit_gb", str(val))
        except (ValueError, TypeError):
            pass

    for key in ("image_cache_max_gb", "stream_cache_max_gb", "video_hls_cache_max_gb", "browser_image_cache_limit_mb"):
        if key in req:
            try:
                val = float(req[key])
                if val > 0:
                    await cache.set_setting(key, str(val))
            except (ValueError, TypeError):
                pass

    if transcoded_limit is not None:
        await cache.set_setting("transcoded_cache_max_gb", str(transcoded_limit))
        from transcoder import transcoder
        await transcoder.clean_cache()

    if "transcoding" in req:
        await cache.set_setting("transcoding", "1" if req["transcoding"] else "0")

    # Only store keys if they are not masked
    from providers import registry
    required_keys = registry.get_required_settings()
    for key in required_keys:
        if key in req:
            val = str(req[key]).strip()
            if val and "...." not in val:
                await cache.set_setting(key, val)
            elif not val:
                await cache.set_setting(key, "")

    return {"ok": True}


# ---------- Providers Management (Admin) ----------

@router.get("/providers")
async def list_admin_providers(
    refresh: bool = False,
    user: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    """
    Returns extended list of providers with status flags.
    Data is served from cache immediately unless refresh=true is passed.
    """
    from providers import registry
    # Hidden providers are engines, not sources: the charts engine has no pill,
    # no auth and nothing to toggle, and listing it as a provider only confuses.
    all_p = [p for p in registry.get_all_raw() if not getattr(p, "hidden", False)]
    
    # Fetch settings from DB
    # Admin sees System and Role configs. Regular user sees Personal configs.
    rows = await (await db.execute(
        "SELECT scope, scope_id, provider_name, is_enabled, sort_order FROM provider_configs "
        f"WHERE scope IN ('system', 'role', 'user') AND (scope != 'user' OR scope_id = ?)",
        (str(user.id),)
    )).fetchall()
    
    configs = {}
    for r in rows:
        sc, sid, p = r["scope"], r["scope_id"], r["provider_name"]
        configs.setdefault(sc, {}).setdefault(sid, {})[p] = {
            "enabled": bool(r["is_enabled"]), 
            "order": r["sort_order"]
        }
    
    if refresh:
        async def do_refresh():
            import asyncio
            from db import get_db
            try:
                async for db in get_db():
                    async def check_one(p):
                        try:
                            ok, err = await asyncio.wait_for(p.health(), timeout=10.0)
                            auth = await asyncio.wait_for(p.has_auth(), timeout=5.0)
                            # Update in memory and DB
                            await registry.update_health(p.name, ok, err, auth, db=db)
                        except Exception:
                            await registry.update_health(p.name, False, "Refresh Timeout", False, db=db)
                    
                    await asyncio.gather(*[check_one(p) for p in all_p if p.name != "top_charts"])
                    break
            except: pass
        
        await do_refresh()

    res = []
    for p in all_p:
        # Read health from in-memory cache
        h = registry.get_cached_health(p.name)
        sys_info = configs.get("system", {}).get("", {}).get(p.name, {"enabled": p.default_enabled, "order": p.default_order})

        # Check if auth keys are available
        can_enable = await p.has_auth()

        # An auth-gated provider with no keys cannot actually be on — never report
        # it as enabled, so a stale DB flag can't paint a green toggle without keys.
        if p.requires_auth and not can_enable:
            sys_info = {**sys_info, "enabled": False}

        # Regular users cannot see providers disabled globally by admin
        if not user.is_admin and not sys_info["enabled"]:
            continue

        try:
            import plugin_manager
            plug = plugin_manager.plugin_info_for_provider(p)
        except Exception:
            plug = {"plugin_id": "", "has_deps": False, "deps_ready": True}

        res.append({
            "name": p.name,
            "display_name": p.display_name,
            "healthy": h["ok"],
            "health_error": h["err"],
            "requires_auth": p.requires_auth,
            "has_auth": h["auth"],
            "can_enable": can_enable,
            "plugin_id": plug["plugin_id"],
            "has_deps": plug["has_deps"],
            "deps_ready": plug["deps_ready"],
            "system": sys_info,
            "roles": {
                role: configs.get("role", {}).get(role, {}).get(p.name, {"enabled": True})
                for role in _VALID_ROLES if role != "admin"
            },
            "my": configs.get("user", {}).get(str(user.id), {}).get(p.name, {"enabled": None})
        })
    
    # Sort by effective order for current user
    def get_effective_order(x):
        my_ord = x["my"].get("order")
        if my_ord is not None: return my_ord
        sys_ord = x["system"].get("order")
        if sys_ord is not None: return sys_ord
        return 999

    res.sort(key=get_effective_order)
    return res

@router.post("/providers/order")
async def save_admin_providers_order(
    req: dict, # {order: ["p1", "p2", ...]}
    user: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    from providers import registry
    order_list = req.get("order", [])
    for idx, p_name in enumerate(order_list):
        scope = "system"
        scope_id = ""
        if not user.is_admin:
            scope = "user"
            scope_id = str(user.id)

        await db.execute(
            f"""
            INSERT INTO provider_configs (scope, scope_id, provider_name, sort_order, is_enabled)
            VALUES (?, ?, ?, ?, (
                SELECT is_enabled FROM provider_configs 
                WHERE scope=? AND scope_id=? AND provider_name=?
                UNION ALL SELECT 1 LIMIT 1
            ))
            ON CONFLICT(scope, scope_id, provider_name) DO UPDATE SET sort_order=excluded.sort_order
            """,
            (scope, scope_id, p_name, idx, scope, scope_id, p_name)
        )
    await db.commit()
    return {"ok": True}


@router.post("/providers/save")
async def save_admin_providers(
    req: dict, # {scope, scope_id, provider, enabled, order}
    user: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    from providers import registry
    scope = req.get("scope", "system")
    scope_id = req.get("scope_id", "")
    
    if not user.is_admin:
        # Non-admin can only modify own user scope
        scope = "user"
        scope_id = str(user.id)
    elif scope == "user" and not scope_id:
        scope_id = str(user.id)

    p_name = req.get("provider")
    enabled = req.get("enabled")
    order = req.get("order")
    
    if not p_name:
        raise HTTPException(400, "provider name is required")

    if not user.is_admin and enabled:
        # Check if globally disabled by admin
        row = await (await db.execute(
            "SELECT is_enabled FROM provider_configs WHERE scope='system' AND provider_name=?", 
            (p_name,)
        )).fetchone()
        if row and not row[0]:
            raise HTTPException(403, "This provider is disabled by administrator")
        
    if enabled is None or order is None:
        async with db.execute(
            "SELECT is_enabled, sort_order FROM provider_configs WHERE scope=? AND scope_id=? AND provider_name=?",
            (scope, scope_id, p_name)
        ) as cursor:
            row = await cursor.fetchone()
            if row:
                if enabled is None: enabled = bool(row[0])
                if order is None: order = int(row[1]) if row[1] is not None else 999
    if enabled:
        p = registry.get(p_name)
        if p and not await p.has_auth():
            raise HTTPException(400, f"Provider {p_name} requires API key configuration before enabling")

    await registry.set_state(db, scope, scope_id, p_name, enabled, order)
    
    # If provider was enabled, immediately re-check its health status
    if enabled:
        p = registry.get(p_name)
        if p:
            async def check_just_one():
                try:
                    async for db_inst in get_db():
                        ok, err = await asyncio.wait_for(p.health(), timeout=10.0)
                        auth = await asyncio.wait_for(p.has_auth(), timeout=5.0)
                        await registry.update_health(p.name, ok, err, auth, db=db_inst)
                        break
                except: pass
            asyncio.create_task(check_just_one())

    return {"ok": True}
    
# ---------- Charts Management (Admin) ----------

@router.get("/charts")
async def list_admin_charts(
    user: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    """List all chart sources with global settings from DB."""
    from providers import registry
    from providers.charts import TopChartsProvider
    p = registry.get("top_charts")
    if not p or getattr(p, "name", None) != "top_charts":
        return []
        
    # Get ALL sources ignoring search provider filters
    sources = await p.list_sources(ignore_allowed=True, include_disabled=True)
    
    # Fetch configs from DB (order and enabled status)
    rows = await (await db.execute(
        "SELECT scope, scope_id, provider_name, is_enabled, sort_order FROM provider_configs "
        f"WHERE scope IN ('charts', 'user') AND (scope != 'user' OR scope_id = ?)",
        (str(user.id),)
    )).fetchall()
    
    configs = {}
    for r in rows:
        sc, sid, s_name = r["scope"], r["scope_id"], r["provider_name"]
        configs.setdefault(sc, {}).setdefault(sid, {})[s_name] = {
            "enabled": bool(r["is_enabled"]), 
            "order": r["sort_order"]
        }
    
    res = []
    for s in sources:
        source_obj = next((src for src in p._sources if src.slug == s["slug"]), None)
        can_enable = await source_obj.is_available() if source_obj else True

        conf = configs.get("charts", {}).get("", {}).get(s["slug"], {"enabled": s.get("available", True), "order": 999})
        my_conf = configs.get("user", {}).get(str(user.id), {}).get(s["slug"], {"enabled": None})
        
        if not user.is_admin and not conf["enabled"]:
            continue

        res.append({
            **s,
            "enabled": conf["enabled"],
            "order": conf["order"],
            "can_enable": can_enable,
            "my": my_conf
        })
        
    res.sort(key=lambda x: x.get("order") if x.get("order") is not None else 999)
    return res

@router.post("/charts/save")
async def save_admin_chart(
    req: dict, # {provider, enabled, order}
    user: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Save chart source status."""
    from providers import registry
    p_name = req.get("provider")
    enabled = req.get("enabled")
    order = req.get("order")
    
    scope = "charts"
    scope_id = ""
    if not user.is_admin:
        scope = "user"
        scope_id = str(user.id)
        if enabled:
            row = await (await db.execute(
                "SELECT is_enabled FROM provider_configs WHERE scope='system' AND provider_name=?", 
                (p_name,)
            )).fetchone()
            if row and not row[0]:
                raise HTTPException(403, "This provider is disabled by administrator")
    
    if not p_name:
        raise HTTPException(400, "provider name is required")
        
    if enabled:
        from providers import registry
        from providers.charts import TopChartsProvider
        p = registry.get("top_charts")
        if p and getattr(p, "name", None) == "top_charts":
            source_obj = next((src for src in p._sources if src.slug == p_name), None)
            if source_obj and not await source_obj.is_available():
                raise HTTPException(400, f"Chart source {p_name} requires API key configuration")

    await registry.set_state(db, scope, scope_id, p_name, enabled, order)
    return {"ok": True}

# ---------- Import/Export Modules (providers, charts, visualizers) ----------

import re as _mod_re

_MODULE_FILE_RE = _mod_re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_MAX_MODULE_SIZE = 5 * 1024 * 1024


def _module_kind_info(kind: str) -> dict:
    app_dir = Path(__file__).parent.parent
    kinds = {
        "provider": {
            "dir": app_dir / "providers",
            "ext": ".py",
            "pkg": "providers",
            "protected": {"__init__.py", "base.py", "countries_data.py"},
        },
        "chart": {
            "dir": app_dir / "providers" / "charts",
            "ext": ".py",
            "pkg": "providers.charts",
            "protected": {"__init__.py", "base.py"},
        },
        "visualizer": {
            "dir": app_dir / "static" / "js" / "visualizers",
            "ext": ".js",
            "pkg": None,
            "protected": set(),
        },
    }
    info = kinds.get(kind)
    if not info:
        raise HTTPException(404, "Unknown module kind")
    return info


def _require_full_admin(user: AuthUser) -> None:
    if not user.is_admin:
        raise HTTPException(403, "Only an administrator can manage modules")


def _resolve_module_file(kind: str, name: str) -> Path:
    """Map item id (provider name / chart slug / visualizer file name) to its source file."""
    import inspect
    from providers import registry

    info = _module_kind_info(kind)
    if kind == "provider":
        p = registry.get(name)
        if not p:
            raise HTTPException(404, "Provider not found")
        path = Path(inspect.getfile(p.__class__))
    elif kind == "chart":
        top = registry.get("top_charts")
        src = next((s for s in getattr(top, "_sources", []) if s.slug == name), None)
        if not src:
            raise HTTPException(404, "Chart source not found")
        path = Path(inspect.getfile(src.__class__))
    else:
        fname = Path(name).name
        if not _MODULE_FILE_RE.match(fname) or not fname.endswith(info["ext"]):
            raise HTTPException(400, "Invalid module name")
        path = info["dir"] / fname

    path = path.resolve()
    if not path.is_relative_to(info["dir"].resolve()) or not path.is_file():
        raise HTTPException(404, "Module file not found")
    return path


@router.get("/modules/{kind}/{name}/export")
async def export_module(
    kind: str,
    name: str,
    user: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
):
    _require_full_admin(user)
    path = _resolve_module_file(kind, name)
    return FileResponse(path, filename=path.name, media_type="application/octet-stream")


@router.post("/modules/{kind}/import")
async def import_module(
    kind: str,
    file: UploadFile = File(...),
    user: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
):
    _require_full_admin(user)
    info = _module_kind_info(kind)

    fname = Path(file.filename or "").name
    if not _MODULE_FILE_RE.match(fname) or not fname.endswith(info["ext"]):
        raise HTTPException(400, f"Expected module file of type {info['ext']}")
    if fname in info["protected"]:
        raise HTTPException(400, "Filename is reserved by system")

    data = await file.read()
    if not data:
        raise HTTPException(400, "Empty file")
    if len(data) > _MAX_MODULE_SIZE:
        raise HTTPException(400, "File is too large")

    if info["ext"] == ".py":
        import ast
        try:
            ast.parse(data.decode("utf-8"))
        except (UnicodeDecodeError, SyntaxError) as e:
            raise HTTPException(400, f"Invalid Python module: {e}")

    target = info["dir"] / fname
    old_content = target.read_bytes() if target.exists() else None
    target.write_bytes(data)

    if info["pkg"]:
        import importlib
        from providers import registry
        mod_name = f"{info['pkg']}.{fname[:-3]}"
        try:
            importlib.invalidate_caches()
            if mod_name in sys.modules:
                importlib.reload(sys.modules[mod_name])
            else:
                importlib.import_module(mod_name)
        except Exception as e:
            # roll back a module that fails to load
            if old_content is None:
                target.unlink(missing_ok=True)
                sys.modules.pop(mod_name, None)
            else:
                target.write_bytes(old_content)
                try:
                    importlib.reload(sys.modules[mod_name])
                except Exception:
                    pass
            raise HTTPException(400, f"Module failed to load: {e}")
        registry.rediscover()

    return {"ok": True, "file": fname, "updated": old_content is not None}


@router.delete("/modules/{kind}/{name}")
async def delete_module(
    kind: str,
    name: str,
    user: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
):
    _require_full_admin(user)
    info = _module_kind_info(kind)
    path = _resolve_module_file(kind, name)
    if path.name in info["protected"]:
        raise HTTPException(400, "Protected module cannot be deleted")

    try:
        path.unlink()
    except OSError as e:
        raise HTTPException(500, f"Failed to delete module file: {e}")

    if info["pkg"]:
        from providers import registry
        registry.rediscover()

    return {"ok": True, "deleted": path.name}


@router.post("/charts/order")
async def save_admin_charts_order(
    req: dict, # {order: ["s1", "s2", ...]}
    user: AuthUser = Depends(require_permission(Permission.ACCESS_ADMIN_PANEL)),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Bulk save chart source order."""
    from providers import registry
    order_list = req.get("order", [])
    
    scope = "charts"
    scope_id = ""
    if not user.is_admin:
        scope = "user"
        scope_id = str(user.id)
        
    for idx, p_name in enumerate(order_list):
        await db.execute(
            f"""
            INSERT INTO provider_configs (scope, scope_id, provider_name, sort_order, is_enabled)
            VALUES (?, ?, ?, ?, (
                SELECT is_enabled FROM provider_configs 
                WHERE scope=? AND scope_id=? AND provider_name=?
                UNION ALL SELECT 1 LIMIT 1
            ))
            ON CONFLICT(scope, scope_id, provider_name) DO UPDATE SET sort_order=excluded.sort_order
            """,
            (scope, scope_id, p_name, idx, scope, scope_id, p_name)
        )
    await db.commit()
    return {"ok": True}

