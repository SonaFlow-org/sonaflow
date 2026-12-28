from enum import Enum
from typing import Set
from models import AuthUser

class Permission(Enum):
    # --- System (Admin) ---
    ACCESS_ADMIN_PANEL = "access_admin_panel"
    MANAGE_USERS = "manage_users"
    EDIT_GLOBAL_SETTINGS = "edit_global_settings"
    CLEAR_GLOBAL_LIBRARY = "clear_global_library"

    # --- Content ---
    SEE_18_PLUS = "see_18_plus"
    MARK_18_PLUS = "mark_18_plus"
    UPLOAD_TRACKS = "upload_tracks"
    DOWNLOAD_TRACKS = "download_tracks"
    SEARCH_MUSIC = "search_music"
    VIEW_CHARTS = "view_charts"
    STREAM_MUSIC = "stream_music"

    # --- Personal Settings ---
    CHANGE_SELF_PASSWORD = "change_self_password"
    USE_PERSONAL_STORAGE = "use_personal_storage"
    MANAGE_SELF_PROVIDERS = "manage_self_providers"

# Role permission mappings
ROLE_PERMISSIONS: dict[str, Set[Permission]] = {
    "admin": {p for p in Permission},
    "user": {
        Permission.SEE_18_PLUS,
        Permission.MARK_18_PLUS,
        Permission.UPLOAD_TRACKS,
        Permission.DOWNLOAD_TRACKS,
        Permission.SEARCH_MUSIC,
        Permission.VIEW_CHARTS,
        Permission.STREAM_MUSIC,
        Permission.CHANGE_SELF_PASSWORD,
        Permission.USE_PERSONAL_STORAGE,
        Permission.MANAGE_SELF_PROVIDERS,
    },
    "children": {
        Permission.SEARCH_MUSIC,
        Permission.VIEW_CHARTS,
        Permission.STREAM_MUSIC,
        Permission.CHANGE_SELF_PASSWORD,
        Permission.USE_PERSONAL_STORAGE,
    }
}

# Rights an admin can switch per user (columns of user_rights; NULL = as the role)
USER_RIGHTS: dict[str, Permission] = {
    "can_upload": Permission.UPLOAD_TRACKS,
    "can_download": Permission.DOWNLOAD_TRACKS,
    "can_mark_18plus": Permission.MARK_18_PLUS,
}
_RIGHT_OF = {permission: name for name, permission in USER_RIGHTS.items()}


def right_locked(role: str, name: str) -> bool:
    """True when the role alone decides: an admin has every right, and marking
    18+ makes no sense for a role that never sees such tracks."""
    if role == "admin":
        return True
    return name == "can_mark_18plus" and Permission.SEE_18_PLUS not in ROLE_PERMISSIONS.get(role, set())


def has_permission(user: AuthUser, permission: Permission) -> bool:
    """Centralized permission check: the role, then the per-user override."""
    name = _RIGHT_OF.get(permission)
    if name in user.rights and not right_locked(user.role, name):
        return user.rights[name]
    return permission in ROLE_PERMISSIONS.get(user.role, set())


def effective_rights(user: AuthUser) -> dict[str, bool]:
    return {name: has_permission(user, permission) for name, permission in USER_RIGHTS.items()}

def filter_tracks(user: AuthUser, tracks: list):
    """Filters track list (Track models) based on user permissions."""
    if has_permission(user, Permission.SEE_18_PLUS):
        return tracks
    # If 18+ content is prohibited, filter out marked tracks
    return [t for t in tracks if not getattr(t, 'is_18plus', False)]
