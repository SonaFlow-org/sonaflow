"""
Virtual folders (labels) — CRUD + track assignment.
"""
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
import aiosqlite

from auth import AuthUser, require_user
from db import get_db
import local_library

router = APIRouter(prefix="/api/labels", tags=["labels"])


class LabelCreate(BaseModel):
    name: str


class LabelUpdate(BaseModel):
    name: str


class TrackAdd(BaseModel):
    download_id: int


class BatchTrackAdd(BaseModel):
    download_ids: list[int]


class ReorderBody(BaseModel):
    order: list[int]  # label IDs in desired order


# ---- POST /api/labels/reorder  (must be before /{label_id}) ----

@router.post("/reorder")
async def reorder_labels(
    body: ReorderBody,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    for i, label_id in enumerate(body.order):
        await db.execute(
            "UPDATE labels SET sort_order=? WHERE id=? AND owner_id=?",
            (i, label_id, user.id),
        )
    await db.commit()
    return {"ok": True}


# ---- GET /api/labels/assignments  (must be before /{label_id}) ----

@router.get("/assignments")
async def get_assignments(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Returns { download_id: [label_id, ...] } for tracks visible to this user."""
    import library_visibility
    vis_sql = library_visibility.sql_predicate_downloads(
        await library_visibility.load(db, user, with_owners=False)
    )
    cur = await db.execute(
        f"""
        SELECT tl.download_id, tl.label_id
        FROM track_labels tl
        JOIN labels l ON l.id = tl.label_id
        JOIN downloads d ON d.id = tl.download_id
        WHERE l.owner_id = ? AND {vis_sql}
        """,
        (user.id,),
    )
    rows = await cur.fetchall()
    result: dict[int, list[int]] = {}
    for r in rows:
        did = r["download_id"]
        if did not in result:
            result[did] = []
        result[did].append(r["label_id"])
    return result


# ---- GET /api/labels/orders  (must be before /{label_id}) ----

@router.get("/orders")
async def get_orders(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Returns { label_id: [download_id, ...] } for folders with an order of their own."""
    cur = await db.execute(
        """
        SELECT tl.label_id, tl.download_id
        FROM track_labels tl
        JOIN labels l ON l.id = tl.label_id
        WHERE l.owner_id = ? AND tl.position IS NOT NULL
        ORDER BY tl.label_id, tl.position
        """,
        (user.id,),
    )
    result: dict[int, list[int]] = {}
    for r in await cur.fetchall():
        result.setdefault(r["label_id"], []).append(r["download_id"])
    return result


# ---- GET /api/labels ----

# A row is "alive" when the file it points at is still in the index — the SAME
# predicate the client folder view effectively applies. local_root rows are
# checked via their `root:rel_path` source_id; downloads-root rows (a provider,
# provider-download, local_file, …) via file_path against the downloads root.
_ALIVE_SQL = """
    CASE WHEN d.provider = 'local_root' THEN EXISTS (
           SELECT 1 FROM local_library_tracks llt
           JOIN local_library_roots r ON r.id = llt.root_id
           WHERE llt.root_id = CAST(SUBSTR(d.source_id, 1, INSTR(d.source_id, ':') - 1) AS INTEGER)
             AND llt.rel_path = SUBSTR(d.source_id, INSTR(d.source_id, ':') + 1)
             AND llt.is_deleted = FALSE
             AND r.is_enabled = TRUE
         )
         ELSE (? IS NULL OR EXISTS (
           SELECT 1 FROM local_library_tracks llt
           WHERE llt.root_id = ? AND llt.rel_path = d.file_path AND llt.is_deleted = FALSE
         ))
    END
"""


async def _migrate_ghost_label_links(
    db: aiosqlite.Connection, owner_id: int, dl_root_id: int
) -> None:
    """Re-attach label links whose downloads row lost its file (moved on disk,
    re-downloaded, re-indexed under a new path) to the live row via file_hash.
    Without this a moved file silently drops out of its virtual folders: the
    old downloads row keeps the label, the new row has the track."""
    ghosts = await (await db.execute(
        f"""
        SELECT DISTINCT tl.download_id, d.file_hash
        FROM track_labels tl
        JOIN labels l ON l.id = tl.label_id
        JOIN downloads d ON d.id = tl.download_id
        WHERE l.owner_id = ?
          AND d.file_hash IS NOT NULL AND d.file_hash != ''
          AND NOT {_ALIVE_SQL}
        """,
        (owner_id, dl_root_id, dl_root_id),
    )).fetchall()
    if not ghosts:
        return

    changed = False
    for g in ghosts:
        live = await (await db.execute(
            """SELECT llt.root_id, llt.rel_path
               FROM local_library_tracks llt
               JOIN local_library_roots r ON r.id = llt.root_id
               WHERE llt.file_hash = ? AND llt.is_deleted = FALSE AND r.is_enabled = TRUE
               ORDER BY (llt.root_id = ?) DESC, llt.root_id, llt.rel_path
               LIMIT 1""",
            (g["file_hash"], dl_root_id),
        )).fetchone()
        if not live:
            continue
        if live["root_id"] == dl_root_id:
            target = await (await db.execute(
                """SELECT id FROM downloads
                   WHERE provider != 'local_root' AND file_path = ?
                   ORDER BY (user_id = ?) DESC, (user_id IS NOT NULL) DESC, id
                   LIMIT 1""",
                (live["rel_path"], owner_id),
            )).fetchone()
        else:
            target = await (await db.execute(
                "SELECT id FROM downloads WHERE provider = 'local_root' AND source_id = ? LIMIT 1",
                (f"{live['root_id']}:{live['rel_path']}",),
            )).fetchone()
        if not target:
            # The live row is created lazily by /api/library; retry next call.
            continue
        await db.execute(
            "UPDATE OR IGNORE track_labels SET download_id = ? WHERE download_id = ?",
            (target["id"], g["download_id"]),
        )
        await db.execute(
            "DELETE FROM track_labels WHERE download_id = ?", (g["download_id"],)
        )
        changed = True
    if changed:
        await db.commit()


@router.get("")
async def list_labels(
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    # Deleting/rescanning/moving files never touches the `downloads` /
    # `track_labels` rows they created (no FK between them) — a plain COUNT(*)
    # would keep counting those ghost assignments forever while the folder view
    # (an intersection with the live index) shows nothing. First heal moved
    # files by re-attaching their links via file_hash, then count only rows
    # still present in the index.
    dl_root_id = await local_library.downloads_root_id(db)
    if dl_root_id is not None:
        await _migrate_ghost_label_links(db, user.id, dl_root_id)
    import library_visibility
    vis_sql = library_visibility.sql_predicate_downloads(
        await library_visibility.load(db, user, with_owners=False)
    )
    cur = await db.execute(
        f"""
        SELECT l.id, l.name, l.sort_order,
               COUNT(CASE WHEN {_ALIVE_SQL} AND {vis_sql} THEN tl.download_id END) AS track_count
        FROM labels l
        LEFT JOIN track_labels tl ON tl.label_id = l.id
        LEFT JOIN downloads d ON d.id = tl.download_id
        WHERE l.owner_id = ?
        GROUP BY l.id
        ORDER BY l.sort_order, l.created_at
        """,
        (dl_root_id, dl_root_id, user.id),
    )
    rows = await cur.fetchall()
    return [{"id": r["id"], "name": r["name"], "track_count": r["track_count"]} for r in rows]


# ---- POST /api/labels ----

@router.post("")
async def create_label(
    body: LabelCreate,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "Name cannot be empty")
    try:
        cur = await db.execute(
            "INSERT INTO labels (owner_id, name) VALUES (?, ?)",
            (user.id, name),
        )
        await db.commit()
        return {"id": cur.lastrowid, "name": name, "track_count": 0}
    except Exception:
        raise HTTPException(409, "Folder with this name already exists")


# ---- PATCH /api/labels/{label_id} ----

@router.patch("/{label_id}")
async def update_label(
    label_id: int,
    body: LabelUpdate,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "Name cannot be empty")
    cur = await db.execute(
        "SELECT id FROM labels WHERE id=? AND owner_id=?", (label_id, user.id)
    )
    if not await cur.fetchone():
        raise HTTPException(404, "Folder not found")
    try:
        await db.execute("UPDATE labels SET name=? WHERE id=?", (name, label_id))
        await db.commit()
        return {"ok": True}
    except Exception:
        raise HTTPException(409, "Folder with this name already exists")


# ---- DELETE /api/labels/{label_id} ----

@router.delete("/{label_id}")
async def delete_label(
    label_id: int,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    cur = await db.execute(
        "SELECT id FROM labels WHERE id=? AND owner_id=?", (label_id, user.id)
    )
    if not await cur.fetchone():
        raise HTTPException(404, "Folder not found")
    await db.execute("DELETE FROM labels WHERE id=?", (label_id,))
    await db.commit()
    return {"ok": True}


# ---- GET /api/labels/{label_id}/tracks ----

@router.get("/{label_id}/tracks")
async def get_label_tracks(
    label_id: int,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    cur = await db.execute(
        "SELECT id FROM labels WHERE id=? AND owner_id=?", (label_id, user.id)
    )
    if not await cur.fetchone():
        raise HTTPException(404, "Folder not found")
    import library_visibility
    vis_sql = library_visibility.sql_predicate_downloads(
        await library_visibility.load(db, user, with_owners=False)
    )
    cur = await db.execute(
        f"""SELECT tl.download_id FROM track_labels tl
            JOIN downloads d ON d.id = tl.download_id
            WHERE tl.label_id = ? AND {vis_sql}""",
        (label_id,),
    )
    rows = await cur.fetchall()
    return [r["download_id"] for r in rows]


# ---- PUT /api/labels/{label_id}/tracks ----

@router.put("/{label_id}/tracks")
async def replace_label_tracks(
    label_id: int,
    body: BatchTrackAdd,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    """Make the folder hold exactly these tracks, in this order."""
    cur = await db.execute(
        "SELECT id FROM labels WHERE id=? AND owner_id=?", (label_id, user.id)
    )
    if not await cur.fetchone():
        raise HTTPException(404, "Folder not found")
    wanted = list(dict.fromkeys(body.download_ids))
    known: set[int] = set()
    for i in range(0, len(wanted), 500):
        chunk = wanted[i:i + 500]
        cur = await db.execute(
            f"SELECT id FROM downloads WHERE id IN ({','.join('?' * len(chunk))})", chunk
        )
        known.update(r["id"] for r in await cur.fetchall())
    rows = [(did, label_id, pos) for pos, did in enumerate(d for d in wanted if d in known)]
    await db.execute("DELETE FROM track_labels WHERE label_id=?", (label_id,))
    await db.executemany(
        "INSERT INTO track_labels (download_id, label_id, position) VALUES (?, ?, ?)", rows
    )
    await db.commit()
    return {"ok": True, "total": len(rows)}


async def _append_tracks(db: aiosqlite.Connection, label_id: int, ids: list[int]) -> None:
    """Add tracks in the given order. A folder filled before orders existed keeps the library's."""
    cur = await db.execute(
        "SELECT COUNT(*), MAX(position) FROM track_labels WHERE label_id=?", (label_id,)
    )
    count, last = await cur.fetchone()
    ordered = count == 0 or last is not None
    start = 0 if last is None else last + 1
    await db.executemany(
        "INSERT OR IGNORE INTO track_labels (download_id, label_id, position) VALUES (?, ?, ?)",
        [(did, label_id, start + i if ordered else None) for i, did in enumerate(ids)],
    )


# ---- POST /api/labels/{label_id}/tracks ----

@router.post("/{label_id}/tracks")
async def add_track_to_label(
    label_id: int,
    body: TrackAdd,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    cur = await db.execute(
        "SELECT id FROM labels WHERE id=? AND owner_id=?", (label_id, user.id)
    )
    if not await cur.fetchone():
        raise HTTPException(404, "Folder not found")
    cur = await db.execute(
        "SELECT id FROM downloads WHERE id=?", (body.download_id,)
    )
    if not await cur.fetchone():
        raise HTTPException(404, "Track not found")
    await _append_tracks(db, label_id, [body.download_id])
    await db.commit()
    return {"ok": True}


# ---- POST /api/labels/{label_id}/tracks/batch ----

@router.post("/{label_id}/tracks/batch")
async def batch_add_tracks(
    label_id: int,
    body: BatchTrackAdd,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    cur = await db.execute(
        "SELECT id FROM labels WHERE id=? AND owner_id=?", (label_id, user.id)
    )
    if not await cur.fetchone():
        raise HTTPException(404, "Folder not found")
    if not body.download_ids:
        return {"ok": True, "added": 0}

    # Count tracks in folder before insertion
    cur = await db.execute(
        "SELECT COUNT(*) FROM track_labels WHERE label_id=?", (label_id,)
    )
    before = (await cur.fetchone())[0]

    # Verify download_id exists (without user_id check —
    # some rows created with user_id=NULL via _ensure_download_rows_for_tracks)
    placeholders = ",".join("?" * len(body.download_ids))
    cur = await db.execute(
        f"SELECT id FROM downloads WHERE id IN ({placeholders})",
        tuple(body.download_ids),
    )
    known = {r["id"] for r in await cur.fetchall()}
    await _append_tracks(db, label_id, [d for d in dict.fromkeys(body.download_ids) if d in known])
    await db.commit()

    # Count actually inserted (INSERT OR IGNORE skips duplicates)
    cur = await db.execute(
        "SELECT COUNT(*) FROM track_labels WHERE label_id=?", (label_id,)
    )
    after = (await cur.fetchone())[0]

    return {"ok": True, "added": after - before, "total": after}


# ---- DELETE /api/labels/{label_id}/tracks/batch ---- (must be before /{download_id})

@router.delete("/{label_id}/tracks/batch")
async def batch_remove_tracks(
    label_id: int,
    body: BatchTrackAdd,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    cur = await db.execute(
        "SELECT id FROM labels WHERE id=? AND owner_id=?", (label_id, user.id)
    )
    if not await cur.fetchone():
        raise HTTPException(404, "Folder not found")
    if not body.download_ids:
        return {"ok": True, "removed": 0}
    placeholders = ",".join("?" * len(body.download_ids))
    await db.execute(
        f"DELETE FROM track_labels WHERE label_id=? AND download_id IN ({placeholders})",
        (label_id, *body.download_ids),
    )
    await db.commit()
    return {"ok": True, "removed": len(body.download_ids)}


# ---- DELETE /api/labels/{label_id}/tracks/{download_id} ----

@router.delete("/{label_id}/tracks/{download_id}")
async def remove_track_from_label(
    label_id: int,
    download_id: int,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
):
    cur = await db.execute(
        "SELECT id FROM labels WHERE id=? AND owner_id=?", (label_id, user.id)
    )
    if not await cur.fetchone():
        raise HTTPException(404, "Folder not found")
    await db.execute(
        "DELETE FROM track_labels WHERE download_id=? AND label_id=?",
        (download_id, label_id),
    )
    await db.commit()
    return {"ok": True}

