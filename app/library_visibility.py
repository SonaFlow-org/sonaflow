from __future__ import annotations
"""Per-user library visibility (admin managed).

Decides which indexed tracks a given user gets in listings. Two layers:

  1. four switches in `user_library_prefs` (missing row = everything visible):
     shared roots / other users' downloads / uploads / imports;
  2. explicit folder grants in `user_library_grants` — they win over the
     switches, so a folder inside an otherwise hidden root stays visible.

Listings filter by these rules here; direct file URLs apply the same ones
through file_access.py.
"""

import hashlib
import json
import logging
import os
from dataclasses import dataclass
from pathlib import Path

import aiosqlite

log = logging.getLogger(__name__)

_DEBUG = os.getenv("SF_DEBUG_LIBVIS", "0").lower() in ("1", "true", "yes")


def dlog(msg: str, *args) -> None:
    """Single switch for this module's debug trail (SF_DEBUG_LIBVIS=1)."""
    if _DEBUG:
        log.info("libvis: " + msg, *args)


PREF_KEYS = (
    "see_shared_roots",
    "see_others_downloads",
    "see_others_uploads",
    "see_others_imports",
)

# Personal-folder modes (local_library_roots.visibility). NULL there = ordinary
# mounted root: no per-folder mode, the switches above decide alone.
VIS_PRIVATE = "private"   # only the users the folder is granted to
VIS_ADMIN = "admin"       # those users plus any admin
VIS_SHARED = "shared"     # everyone, like a normal mounted root
VIS_MODES = (VIS_PRIVATE, VIS_ADMIN, VIS_SHARED)

# downloads.origin of tracks a plugin imported from elsewhere.
IMPORT_ORIGIN = "import"
_UPLOAD_PROVIDERS = {"upload"}
# Synthetic index rows, not a real owner.
_ANONYMOUS_PROVIDERS = {"local_root", "local_file"}


@dataclass(frozen=True)
class Grant:
    root_id: int
    prefix: str  # "" = whole root, else a folder_path prefix ("kids", "a/b")
    name: str

    @property
    def key(self) -> str:
        return f"{self.root_id}:{self.prefix}"


@dataclass
class Visibility:
    user_id: int
    prefs: dict[str, bool]
    grants: tuple[Grant, ...]
    private_root_ids: frozenset[int]
    shared_root_ids: frozenset[int]  # visible through the switches alone
    downloads_root_id: int | None
    owners: dict[str, dict[int, str]]  # rel_path -> {user_id: provider}
    has_hidden: bool = False  # user deleted-for-me rows exist

    @property
    def unrestricted(self) -> bool:
        """True when the user sees the whole index — lets callers keep fast paths."""
        return (
            all(self.prefs.values())
            and not self.private_root_ids
            and not self.grants
            and not self.has_hidden
        )


def _norm(path: str | None) -> str:
    return (path or "").replace("\\", "/").strip("/")


async def load_prefs(db: aiosqlite.Connection, user_id: int) -> dict[str, bool]:
    row = await (await db.execute(
        f"SELECT {', '.join(PREF_KEYS)} FROM user_library_prefs WHERE user_id = ?",
        (user_id,),
    )).fetchone()
    if not row:
        return {k: True for k in PREF_KEYS}
    return {k: bool(row[k]) for k in PREF_KEYS}


async def load_grants(db: aiosqlite.Connection, user_id: int) -> tuple[Grant, ...]:
    rows = await (await db.execute(
        """SELECT g.root_id, g.path_prefix, COALESCE(g.name, r.name) AS name
           FROM user_library_grants g
           JOIN local_library_roots r ON r.id = g.root_id
           WHERE g.user_id = ?""",
        (user_id,),
    )).fetchall()
    return tuple(
        Grant(root_id=int(r["root_id"]), prefix=_norm(r["path_prefix"]), name=r["name"] or "")
        for r in rows
    )


async def _root_sets(
    db: aiosqlite.Connection, *, admin: bool = False
) -> tuple[frozenset[int], frozenset[int]]:
    """(private root ids, plain shared root ids) over enabled roots. A folder in
    VIS_ADMIN mode is not private for an admin — it joins the shared set."""
    rows = await (await db.execute(
        "SELECT id, is_private, is_enabled, visibility FROM local_library_roots"
    )).fetchall()
    private = frozenset(
        int(r["id"]) for r in rows
        if r["is_private"] and not (admin and r["visibility"] == VIS_ADMIN)
    )
    shared = frozenset(
        int(r["id"]) for r in rows if r["is_enabled"] and int(r["id"]) not in private
    )
    return private, shared


async def _load_owners(db: aiosqlite.Connection) -> dict[str, dict[int, str]]:
    """rel_path -> {user_id: provider} for real (user-owned) download rows;
    imported rows report IMPORT_ORIGIN instead of their provider."""
    rows = await (await db.execute(
        "SELECT file_path, user_id, provider, origin FROM downloads "
        "WHERE user_id IS NOT NULL AND file_path IS NOT NULL"
    )).fetchall()
    owners: dict[str, dict[int, str]] = {}
    for r in rows:
        fp = _norm(r["file_path"])
        if not fp or fp.startswith("local-root:"):
            continue
        kind = IMPORT_ORIGIN if r["origin"] == IMPORT_ORIGIN else (r["provider"] or "")
        owners.setdefault(fp, {})[int(r["user_id"])] = kind
    return owners


async def load(db: aiosqlite.Connection, user, *, with_owners: bool = True) -> Visibility:
    prefs = await load_prefs(db, user.id)
    grants = await load_grants(db, user.id)
    private, shared = await _root_sets(db, admin=bool(getattr(user, "is_admin", False)))
    import local_library
    dl_root_id = await local_library.downloads_root_id(db)

    hidden_row = await (await db.execute(
        "SELECT EXISTS (SELECT 1 FROM user_hidden_tracks WHERE user_id = ?) AS n", (user.id,)
    )).fetchone()

    vis = Visibility(
        user_id=user.id,
        prefs=prefs,
        grants=grants,
        private_root_ids=private,
        shared_root_ids=shared if prefs["see_shared_roots"] else frozenset(),
        downloads_root_id=dl_root_id,
        owners={},
        has_hidden=bool(hidden_row["n"]) if hidden_row else False,
    )
    if with_owners and not vis.unrestricted:
        vis.owners = await _load_owners(db)
    dlog(
        "loaded user=%s prefs=%s grants=%d private=%d unrestricted=%s",
        user.id, prefs, len(grants), len(private), vis.unrestricted,
    )
    return vis


def match_grant(vis: Visibility, root_id: int | None, folder_path: str) -> Grant | None:
    """Longest matching grant for a track's folder, or None."""
    if root_id is None or not vis.grants:
        return None
    fp = _norm(folder_path).lower()
    best: Grant | None = None
    for g in vis.grants:
        if g.root_id != root_id:
            continue
        pref = g.prefix.lower()
        if pref and not (fp == pref or fp.startswith(pref + "/")):
            continue
        if best is None or len(g.prefix) > len(best.prefix):
            best = g
    return best


def _owner_category(providers: set[str]) -> str:
    if IMPORT_ORIGIN in providers:
        return "see_others_imports"
    if providers & _UPLOAD_PROVIDERS:
        return "see_others_uploads"
    return "see_others_downloads"


def _downloads_track_visible(vis: Visibility, rel_path: str) -> bool:
    owners = vis.owners.get(_norm(rel_path))
    if owners and vis.user_id in owners:
        return True  # own download/upload/import is always visible
    providers = {p for p in (owners or {}).values() if p not in _ANONYMOUS_PROVIDERS}
    return vis.prefs[_owner_category(providers)]


def _rewrite_to_grant(track, grant: Grant) -> None:
    """Present a granted subtree as its own top-level folder."""
    if not grant.name:
        return
    fp = _norm(getattr(track, "folder_path", ""))
    tail = fp[len(grant.prefix):].strip("/") if grant.prefix else fp
    track.folder_path = f"{grant.name}/{tail}" if tail else grant.name
    track.library_root_name = grant.name


def track_allowed(vis: Visibility, track) -> tuple[bool, Grant | None]:
    """(visible, grant that pulled it in). Grant is set only when the track would
    otherwise be hidden — that is when it gets re-homed under the grant name."""
    root_id = track.library_root_id
    folder = getattr(track, "folder_path", "") or ""
    grant = match_grant(vis, root_id, folder)

    is_downloads = (
        track.source_kind == "download"
        or (vis.downloads_root_id is not None and root_id == vis.downloads_root_id)
    )
    if is_downloads:
        # The downloads root is never hidden wholesale (own files always show),
        # so a grant here only unhides — it never re-homes the folder.
        if _downloads_track_visible(vis, track.rel_path or ""):
            return True, None
        return (True, None) if grant else (False, None)

    if root_id in vis.private_root_ids:
        return (True, grant) if grant else (False, None)

    if vis.prefs["see_shared_roots"]:
        return True, None
    return (True, grant) if grant else (False, None)


def apply(vis: Visibility, tracks: list, *, already_filtered: bool = False) -> list:
    """Filter a track list (returns a new list). With already_filtered the rows
    came from a query that used sql_predicate(), so only the grant re-homing is
    left to do — no need to load the ownership map."""
    if vis.unrestricted:
        return tracks
    out = []
    for t in tracks:
        if already_filtered:
            grant = None
            root_id = t.library_root_id
            is_downloads = (
                t.source_kind == "download"
                or (vis.downloads_root_id is not None and root_id == vis.downloads_root_id)
            )
            if not is_downloads and root_id not in vis.shared_root_ids:
                grant = match_grant(vis, root_id, getattr(t, "folder_path", "") or "")
        else:
            ok, grant = track_allowed(vis, t)
            if not ok:
                continue
        if grant is not None:
            _rewrite_to_grant(t, grant)
        out.append(t)
    dlog("apply user=%s in=%d out=%d", vis.user_id, len(tracks), len(out))
    return out


async def visible_root_ids(db: aiosqlite.Connection, vis: Visibility) -> set[int]:
    """Roots whose tracks may show up for this user (whole root or via a grant)."""
    rows = await (await db.execute(
        "SELECT id FROM local_library_roots WHERE is_enabled = TRUE"
    )).fetchall()
    all_ids = {int(r["id"]) for r in rows}
    if vis.unrestricted:
        return all_ids
    granted = {g.root_id for g in vis.grants}
    out: set[int] = set()
    for rid in all_ids:
        if rid == vis.downloads_root_id:
            out.add(rid)  # own tracks always visible
            continue
        if rid in vis.private_root_ids:
            if rid in granted:
                out.add(rid)
            continue
        if vis.prefs["see_shared_roots"] or rid in granted:
            out.add(rid)
    return out


def _lit(value: str) -> str:
    return str(value).replace("'", "''")


def sql_predicate(vis: Visibility, tracks: str = "t") -> str:
    """SQL mirror of track_allowed() for queries over local_library_tracks.
    Returns "1" when the user is unrestricted. Used by Galaxy/Lab queries that
    cannot go through the python filter."""
    if vis.unrestricted:
        return "1"

    dl = vis.downloads_root_id
    folder = f"REPLACE(COALESCE({tracks}.folder_path, ''), '\\', '/')"
    grants: dict[int, list[str]] = {}
    for g in vis.grants:
        grants.setdefault(g.root_id, []).append(g.prefix)

    terms: list[str] = []
    if vis.prefs["see_shared_roots"]:
        private = ",".join(str(i) for i in sorted(vis.private_root_ids)) or "-1"
        skip_dl = f" AND {tracks}.root_id != {dl}" if dl is not None else ""
        terms.append(f"({tracks}.root_id NOT IN ({private}){skip_dl})")

    for rid, prefixes in grants.items():
        if dl is not None and rid == dl:
            continue
        for prefix in prefixes:
            if prefix:
                p = _lit(prefix)
                terms.append(
                    f"({tracks}.root_id = {rid} AND ({folder} = '{p}' OR {folder} LIKE '{p}/%'))"
                )
            else:
                terms.append(f"{tracks}.root_id = {rid}")

    if dl is not None:
        def _exists(cond: str) -> str:
            return (
                f"EXISTS (SELECT 1 FROM downloads d WHERE d.file_path = {tracks}.rel_path "
                f"AND d.user_id IS NOT NULL AND {cond})"
            )
        own = [_exists(f"d.user_id = {vis.user_id}")]
        if vis.prefs["see_others_imports"]:
            own.append(_exists(f"d.origin = '{IMPORT_ORIGIN}'"))
        if vis.prefs["see_others_uploads"]:
            own.append(_exists("d.provider = 'upload'"))
        if vis.prefs["see_others_downloads"]:
            own.append(_exists(f"d.provider != 'upload' AND d.origin IS NOT '{IMPORT_ORIGIN}'"))
            # Files nobody claims (dropped into the downloads folder by hand).
            own.append(
                f"NOT EXISTS (SELECT 1 FROM downloads d WHERE d.file_path = {tracks}.rel_path "
                f"AND d.user_id IS NOT NULL)"
            )
        for prefix in grants.get(dl, []):
            if prefix:
                p = _lit(prefix)
                own.append(f"({folder} = '{p}' OR {folder} LIKE '{p}/%')")
        terms.append(f"({tracks}.root_id = {dl} AND ({' OR '.join(own)}))")

    allowed = "(" + " OR ".join(terms) + ")" if terms else "0"
    if not vis.has_hidden:
        return allowed
    not_hidden = (
        f"NOT EXISTS (SELECT 1 FROM user_hidden_tracks h WHERE h.user_id = {vis.user_id} "
        f"AND h.rel_path = {tracks}.rel_path "
        f"AND (h.root_id IS NULL OR h.root_id = {tracks}.root_id))"
    )
    return f"({allowed} AND {not_hidden})"


def sql_folder_expr(vis: Visibility, tracks: str = "llt") -> str:
    """folder_path as the user sees it: granted subtrees of an otherwise hidden
    root are re-homed under the grant name (same rule as _rewrite_to_grant)."""
    base = f"REPLACE(COALESCE({tracks}.folder_path, ''), '\\', '/')"
    if vis.unrestricted:
        return base
    expr = base
    for g in vis.grants:
        if not g.name or g.root_id in vis.shared_root_ids:
            continue  # root visible on its own → no re-homing
        if vis.downloads_root_id is not None and g.root_id == vis.downloads_root_id:
            continue
        name = _lit(g.name)
        if g.prefix:
            p = _lit(g.prefix)
            cond = f"{tracks}.root_id = {g.root_id} AND ({base} = '{p}' OR {base} LIKE '{p}/%')"
            new = f"'{name}' || SUBSTR({base}, {len(g.prefix) + 1})"
        else:
            cond = f"{tracks}.root_id = {g.root_id}"
            new = f"CASE WHEN {base} = '' THEN '{name}' ELSE '{name}' || '/' || {base} END"
        expr = f"CASE WHEN {cond} THEN {new} ELSE {expr} END"
    return expr


def sql_predicate_downloads(vis: Visibility, alias: str = "d") -> str:
    """Same rules expressed over `downloads` rows (Subsonic, labels): connected
    folders arrive as provider='local_root' with source_id "<root_id>:<rel>",
    everything else is a downloads-folder file owned by user_id."""
    if vis.unrestricted:
        return "1"

    grants: dict[int, list[str]] = {}
    for g in vis.grants:
        grants.setdefault(g.root_id, []).append(g.prefix)

    local_terms: list[str] = []
    for rid in sorted({*grants.keys(), *_shared_root_ids(vis)}):
        if vis.downloads_root_id is not None and rid == vis.downloads_root_id:
            continue
        if rid in _shared_root_ids(vis):
            local_terms.append(f"{alias}.source_id LIKE '{rid}:%'")
            continue
        for prefix in grants.get(rid, []):
            local_terms.append(
                f"{alias}.source_id LIKE '{rid}:{_lit(prefix)}/%'" if prefix
                else f"{alias}.source_id LIKE '{rid}:%'"
            )
    parts = [
        f"({alias}.provider != 'local_root' OR ({' OR '.join(local_terms)}))"
        if local_terms else f"{alias}.provider != 'local_root'"
    ]

    own_terms = [f"{alias}.user_id = {vis.user_id}"]
    if vis.prefs["see_others_imports"]:
        own_terms.append(f"{alias}.origin = '{IMPORT_ORIGIN}'")
    if vis.prefs["see_others_uploads"]:
        own_terms.append(f"{alias}.provider = 'upload'")
    if vis.prefs["see_others_downloads"]:
        own_terms.append(f"({alias}.provider NOT IN ('upload', 'local_root') AND {alias}.origin IS NOT '{IMPORT_ORIGIN}')")
    for prefix in grants.get(vis.downloads_root_id or -1, []):
        if prefix:
            own_terms.append(f"{alias}.file_path LIKE '{_lit(prefix)}/%'")
    parts.append(f"({alias}.provider = 'local_root' OR ({' OR '.join(own_terms)}))")

    if vis.has_hidden:
        # "deleted for me" rows: keyed by rel_path, which is file_path for
        # downloads rows and the tail of source_id for connected-folder rows.
        root_expr = f"CAST(SUBSTR({alias}.source_id, 1, INSTR({alias}.source_id, ':') - 1) AS INTEGER)"
        rel_expr = f"SUBSTR({alias}.source_id, INSTR({alias}.source_id, ':') + 1)"
        dl_id = vis.downloads_root_id if vis.downloads_root_id is not None else -1
        parts.append(
            f"NOT EXISTS (SELECT 1 FROM user_hidden_tracks h WHERE h.user_id = {vis.user_id} AND ("
            f"({alias}.provider != 'local_root' AND h.rel_path = {alias}.file_path"
            f" AND (h.root_id IS NULL OR h.root_id = {dl_id}))"
            f" OR ({alias}.provider = 'local_root' AND h.rel_path = {rel_expr}"
            f" AND (h.root_id IS NULL OR h.root_id = {root_expr}))))"
        )
    return "(" + " AND ".join(parts) + ")"


def _shared_root_ids(vis: Visibility) -> set[int]:
    """Roots the switches alone make visible — filled by load() at build time."""
    return vis.shared_root_ids


async def signature(db: aiosqlite.Connection, user) -> str:
    """Short hash of everything that changes what this user may see. Feeds
    library_revision so a settings change invalidates the client-side cache."""
    vis = await load(db, user, with_owners=False)
    payload = {
        "prefs": {k: vis.prefs[k] for k in PREF_KEYS},
        "grants": sorted(f"{g.key}:{g.name}" for g in vis.grants),
        "private": sorted(vis.private_root_ids),
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


# ---------- admin-side helpers ----------

def notify_access(user_id: int) -> None:
    """Push the change to the user's open sessions so the library refreshes
    without waiting for a tab switch or a re-login."""
    import file_access
    file_access.invalidate()
    try:
        from device_bus import device_bus
        sent = device_bus.broadcast_user(user_id, {"type": "library_access_changed"})
        dlog("access change pushed to %d session(s) of user %s", sent, user_id)
    except Exception as e:
        dlog("access notify failed for %s: %s", user_id, e)


async def root_audience(db: aiosqlite.Connection, root_id: int) -> set[int]:
    """Users whose listings a mode change on this root can move: everyone it is
    granted to, its owner, plus the admins (VIS_ADMIN targets them)."""
    rows = await (await db.execute(
        "SELECT user_id FROM user_library_grants WHERE root_id = ?", (root_id,)
    )).fetchall()
    out = {int(r["user_id"]) for r in rows}
    owner = await (await db.execute(
        "SELECT owner_id FROM local_library_roots WHERE id = ?", (root_id,)
    )).fetchone()
    if owner and owner["owner_id"] is not None:
        out.add(int(owner["owner_id"]))
    admins = await (await db.execute(
        "SELECT id FROM users WHERE is_admin = TRUE OR role = 'admin'"
    )).fetchall()
    return out | {int(r["id"]) for r in admins}


async def root_owner_names(db: aiosqlite.Connection) -> dict[int, list[str]]:
    """root_id -> display names of the users the folder is granted to."""
    rows = await (await db.execute(
        """SELECT g.root_id, COALESCE(NULLIF(u.display_name, ''), u.login) AS name
           FROM user_library_grants g
           JOIN users u ON u.id = g.user_id
           ORDER BY name COLLATE NOCASE"""
    )).fetchall()
    out: dict[int, list[str]] = {}
    for r in rows:
        names = out.setdefault(int(r["root_id"]), [])
        if r["name"] and r["name"] not in names:
            names.append(r["name"])
    return out


async def resolve_path(db: aiosqlite.Connection, path: str) -> tuple[int, str] | None:
    """Map an absolute path onto (root_id, folder prefix), or None when the path
    is not covered by any indexed root (caller then creates a private root)."""
    try:
        target = Path(path).expanduser().resolve()
    except OSError:
        return None
    rows = await (await db.execute("SELECT id, path FROM local_library_roots")).fetchall()
    best: tuple[int, str] | None = None
    best_len = -1
    for r in rows:
        try:
            root = Path(r["path"]).resolve()
        except OSError:
            continue
        try:
            rel = target.relative_to(root).as_posix()
        except ValueError:
            continue
        if len(str(root)) > best_len:
            best_len = len(str(root))
            best = (int(r["id"]), _norm(rel))
    return best


async def covering_grant(
    db: aiosqlite.Connection, user_id: int, root_id: int, prefix: str
) -> dict | None:
    """Existing grant of this user that already covers (root_id, prefix)."""
    rows = await (await db.execute(
        "SELECT id, path_prefix, name FROM user_library_grants WHERE user_id = ? AND root_id = ?",
        (user_id, root_id),
    )).fetchall()
    target = _norm(prefix).lower()
    for r in rows:
        pref = _norm(r["path_prefix"]).lower()
        if not pref or target == pref or target.startswith(pref + "/"):
            return dict(r)
    return None


async def grant_track_count(db: aiosqlite.Connection, grant: Grant) -> int:
    if not grant.prefix:
        row = await (await db.execute(
            "SELECT COUNT(*) AS n FROM local_library_tracks WHERE root_id = ? AND is_deleted = FALSE",
            (grant.root_id,),
        )).fetchone()
        return int(row["n"] if row else 0)
    row = await (await db.execute(
        """SELECT COUNT(*) AS n FROM local_library_tracks
           WHERE root_id = ? AND is_deleted = FALSE
             AND (folder_path = ? OR folder_path LIKE ? OR folder_path LIKE ?)""",
        (grant.root_id, grant.prefix, grant.prefix + "/%", grant.prefix.replace("/", "\\") + "\\%"),
    )).fetchone()
    return int(row["n"] if row else 0)
