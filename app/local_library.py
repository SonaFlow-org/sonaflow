from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import aiosqlite

from config import settings
import text_utils
import library
import tagtool
import track_tags

log = logging.getLogger(__name__)


# Variants the UI actually requests: both are built at ingest/scan time so a
# view request only ever reads a finished file.
SERVED_VARIANTS = ("thumb", "medium")


def _normalize_search(*parts: Any) -> str:
    text = " ".join(str(p or "") for p in parts)
    return re.sub(r"\s+", " ", text.lower()).strip()


def _safe_year(value: Any) -> int | None:
    """Coerce a stored year to int, tolerating legacy garbage in the column.

    A past enrich bug could write a file hash into `year`; a single bad row must
    never fail the whole /api/library response with a pydantic ValidationError.
    """
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _safe_root(path: str) -> Path:
    root = Path(path).expanduser().resolve()
    if not root.exists() or not root.is_dir():
        raise ValueError("Library root folder does not exist")
    return root


async def add_root(
    db: aiosqlite.Connection,
    *,
    path: str,
    name: str | None,
    owner_id: int | None,
    scan: bool = True,
) -> dict[str, Any]:
    root = _safe_root(path)
    display_name = (name or root.name or str(root)).strip()
    import edition
    # A new folder follows its disk by itself; one added again keeps its switch.
    cur = await db.execute(
        """INSERT INTO local_library_roots (owner_id, name, path, auto_scan)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(path) DO UPDATE SET
             name=excluded.name,
             is_enabled=TRUE""",
        (owner_id, display_name, str(root), edition.feature("auto_scan")),
    )
    await db.commit()
    root_id = cur.lastrowid
    if not root_id:
        row = await (await db.execute(
            "SELECT id FROM local_library_roots WHERE path = ?",
            (str(root),),
        )).fetchone()
        root_id = int(row["id"])
    
    if scan:
        return await scan_root(db, root_id)
    return {"ok": True, "id": root_id}


async def list_roots(db: aiosqlite.Connection) -> list[dict[str, Any]]:
    rows = await (await db.execute(
        """SELECT id, owner_id, name, path, is_enabled, last_scanned_at, track_count, created_at,
                  is_upload_target, is_private, visibility, auto_scan
           FROM local_library_roots
           ORDER BY name COLLATE NOCASE"""
    )).fetchall()

    return [dict(r) for r in rows]


async def delete_root(db: aiosqlite.Connection, root_id: int) -> bool:
    cur = await db.execute("DELETE FROM local_library_roots WHERE id = ?", (root_id,))
    await db.commit()
    return cur.rowcount > 0


# Downloads folder is just another indexed root. Same name/path as the embeddings
# mirror root (embeddings.py) so ON CONFLICT(path) keeps a single row.
DOWNLOADS_ROOT_NAME = "Downloads"


async def ensure_downloads_root(db: aiosqlite.Connection) -> int:
    """Register downloads_dir as an enabled indexed root; return its id."""
    path = str(settings.downloads_dir)
    row = await (await db.execute(
        "SELECT id FROM local_library_roots WHERE path = ?", (path,)
    )).fetchone()
    if row:
        root_id = int(row["id"])
        await db.execute(
            "UPDATE local_library_roots SET is_enabled = TRUE WHERE id = ?",
            (root_id,)
        )
        await db.commit()
        return root_id

    cur = await db.execute(
        """INSERT INTO local_library_roots (owner_id, name, path, is_enabled)
           VALUES (NULL, ?, ?, TRUE)""",
        (DOWNLOADS_ROOT_NAME, path),
    )
    await db.commit()
    return cur.lastrowid


async def downloads_root_id(db: aiosqlite.Connection) -> int | None:
    row = await (await db.execute(
        "SELECT id FROM local_library_roots WHERE path = ?",
        (str(settings.downloads_dir),),
    )).fetchone()
    return int(row["id"]) if row else None


async def upsert_one(db: aiosqlite.Connection, root_id: int, abs_path: Path, *, wait_cover: bool = False) -> None:
    """Index/refresh a single file row (used on download completion — no full scan).

    wait_cover: a pass over many files draws one cover at a time."""
    log.debug(f"upsert_one started: root_id={root_id}, abs_path={abs_path}")
    row = await (await db.execute(
        "SELECT path FROM local_library_roots WHERE id = ?", (root_id,)
    )).fetchone()
    if not row:
        log.debug(f"upsert_one error: root_id {root_id} not found in DB")
        log.warning("upsert_one: root_id %d not found in DB", root_id)
        return
    root = _safe_root(row["path"])
    try:
        abs_path = abs_path.resolve()
        if os.name == "nt":
            abs_str = str(abs_path).lower().replace("\\", "/")
            root_str = str(root).lower().replace("\\", "/")
            if not abs_str.startswith(root_str):
                log.debug(f"upsert_one error: path {abs_path} is not under root {root}")
                log.warning("upsert_one: path %s is not under root %s", abs_path, root)
                return
        else:
            abs_path.relative_to(root)
    except (ValueError, OSError) as e:
        log.debug(f"upsert_one error: relative_to check failed for {abs_path}: {e}")
        log.warning("upsert_one: relative_to check failed for %s: %s", abs_path, e)
        return
    if not abs_path.is_file():
        log.debug(f"upsert_one error: path {abs_path} is not a file")
        log.warning("upsert_one: path %s is not a file", abs_path)
        return
    try:
        tr = await asyncio.to_thread(_read_track_for_scan, abs_path, root)
        await db.execute(
            """INSERT INTO local_library_tracks (
                 root_id, rel_path, folder_path, filename, size, ext, bitrate, title, artist,
                 album, year, duration, has_cover, mtime, search_text, file_hash,
                 sidecar_cover_rel_path, sidecar_cover_mtime, sidecar_cover_size, cover_hash, is_deleted, indexed_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, FALSE, strftime('%Y-%m-%d %H:%M:%f', 'now'))
               ON CONFLICT(root_id, rel_path) DO UPDATE SET
                 folder_path=excluded.folder_path, filename=excluded.filename, size=excluded.size,
                 ext=excluded.ext, bitrate=excluded.bitrate, title=excluded.title,
                 artist=excluded.artist, album=excluded.album, year=excluded.year,
                 duration=excluded.duration, has_cover=excluded.has_cover, mtime=excluded.mtime,
                 search_text=excluded.search_text, file_hash=excluded.file_hash,
                 sidecar_cover_rel_path=excluded.sidecar_cover_rel_path,
                 sidecar_cover_mtime=excluded.sidecar_cover_mtime,
                 sidecar_cover_size=excluded.sidecar_cover_size,
                 cover_hash=excluded.cover_hash,
                 indexed_at=strftime('%Y-%m-%d %H:%M:%f', 'now'), is_deleted=FALSE""",
            _track_row(root_id, tr),
        )
        await _save_tags(db, root_id, [tr])
        await db.execute(
            "DELETE FROM local_library_deletions WHERE root_id = ? AND rel_path = ?",
            (root_id, tr.rel_path),
        )
        await db.commit()
        log.debug(f"upsert_one success: indexed {abs_path}")
        # Pre-encode the webp variants right at ingest (download/upload/import)
        # so serving never has to extract and re-encode on a view request.
        if tr.has_cover:
            async def _warm(rel_path: str = tr.rel_path) -> None:
                try:
                    import image_cache
                    await image_cache.warm_local_root_cover_variants(root_id, rel_path, SERVED_VARIANTS)
                except Exception as e:
                    log.debug("upsert_one cover warmup failed %s: %s", rel_path, e)
            work = _warm()
        else:
            # Nothing to extract, so draw one instead. This is the single hook
            # that covers every ingest path — download, upload and imports all
            # land here.
            async def _draw(rel_path: str = tr.rel_path) -> None:
                try:
                    import cache as settings_cache
                    if str(await settings_cache.get_setting("covers_auto", "1")) not in ("1", "true", "True"):
                        return
                    style = await settings_cache.get_setting("covers_auto_style", "random")
                    import covers_job
                    async with aiosqlite.connect(str(settings.database_path)) as own_db:
                        own_db.row_factory = aiosqlite.Row
                        await own_db.execute("PRAGMA busy_timeout=15000")
                        await covers_job.generate_for_track(own_db, root_id, rel_path, style)
                except Exception as e:
                    log.debug("upsert_one cover generation failed %s: %s", rel_path, e)
            work = _draw()
        if wait_cover:
            await work
        else:
            asyncio.create_task(work)
    except Exception as e:
        log.debug(f"upsert_one db error: {e}")
        raise e


async def reread_empty_covers() -> int:
    """Rows that took an empty picture block for a cover get folder art or a drawn one."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        await db.execute("PRAGMA busy_timeout=15000")
        rows = await (await db.execute(
            """SELECT t.root_id, t.rel_path, r.path FROM local_library_tracks t
               JOIN local_library_roots r ON r.id = t.root_id
               WHERE t.cover_hash = ? AND t.is_deleted = FALSE AND r.is_enabled = TRUE""",
            (library.EMPTY_COVER_HASH,),
        )).fetchall()
        for row in rows:
            try:
                await upsert_one(db, row["root_id"], Path(row["path"]) / row["rel_path"], wait_cover=True)
            except Exception as exc:
                log.warning("cover re-read failed for %s: %s", row["rel_path"], exc)
    if rows:
        log.info("re-read %d tracks with an empty picture in their tags", len(rows))
    return len(rows)


async def _warm_covers(root_id: int, rel_paths: list[str]) -> None:
    """Pre-encode the served variants of freshly indexed artwork. A few workers
    over one list: a coroutine per track would allocate the whole root first."""
    import image_cache
    todo = iter(rel_paths)

    async def _worker() -> None:
        for rel_path in todo:
            try:
                await image_cache.warm_local_root_cover_variants(root_id, rel_path, SERVED_VARIANTS)
            except Exception as e:
                log.debug("cover warmup failed %s: %s", rel_path, e)

    await asyncio.gather(*[_worker() for _ in range(_COVER_WORKERS)])


async def missing_cover_tracks(db: aiosqlite.Connection) -> list[tuple[int, str]]:
    """(root_id, rel_path) of has_cover tracks without a cached webp thumb.

    Matched via image_cache.source_ref ('{root_id}:{rel_path}') instead of the
    mtime-hashed key, so a track counts as covered if it was warmed at least
    once for its current identity.
    """
    cached = {
        r[0] for r in await (await db.execute(
            "SELECT source_ref FROM image_cache"
            " WHERE source_type='local_root' AND file_path IS NOT NULL"
            "   AND key LIKE 'local_root_thumb%'"
        )).fetchall()
    }
    rows = await (await db.execute(
        """SELECT t.root_id, t.rel_path FROM local_library_tracks t
           JOIN local_library_roots r ON r.id = t.root_id
           WHERE t.is_deleted = FALSE AND t.has_cover = TRUE AND r.is_enabled = TRUE"""
    )).fetchall()
    return [
        (int(r["root_id"]), r["rel_path"])
        for r in rows
        if f"{r['root_id']}:{r['rel_path']}" not in cached
    ]


# ---------------- Scan: incremental, batched, bounded ----------------
# A rescan reads only files whose mtime/size or folder art differ from the
# index; the rest is a dict lookup. Tags come from one tagtool process per
# _TAG_CHUNK files, rows are written per wave, so RAM holds a wave, not a root.
_TAG_CHUNK = 200
_PRESENT_CHUNK = 5000
_COVER_WORKERS = 6
_NO_SIDECAR: tuple = (None, None, None)
_SCAN_CLAIMED: set[int] = set()


def scan_running(root_id: int) -> bool:
    return root_id in _SCAN_CLAIMED


def _claim_scan(root_id: int) -> None:
    """Mark the root as scanning with no await in between, so two requests
    arriving in the same tick cannot both pass the check."""
    if root_id in _SCAN_CLAIMED:
        raise RuntimeError("A scan of this folder is already running")
    _SCAN_CLAIMED.add(root_id)


class _ScanFeed:
    """Progress sink for the streaming scan; detached once the client is gone."""

    def __init__(self) -> None:
        self.queue: asyncio.Queue = asyncio.Queue()
        self.detached = False

    def emit(self, evt: dict[str, Any]) -> None:
        if not self.detached:
            self.queue.put_nowait(evt)


_COVER_NAMES = tuple(f"{stem}{ext}" for stem in library._SIDECAR_COVER_STEMS
                     for ext in library._SIDECAR_COVER_EXTS)
_COVER_NAME_SET = frozenset(_COVER_NAMES)


class _Walk:
    """One scandir pass: audio files plus, per directory, the folder-art
    candidates and art subfolders seen in the same listing, so the compare
    phase never touches the disk again."""
    __slots__ = ("files", "dirs", "unreadable", "mtimes", "gone")

    def __init__(self) -> None:
        self.files: list[tuple[str, str, float, int]] = []  # abs, rel, mtime, size
        self.dirs: dict[str, tuple[str, dict[str, str], list[str]]] = {}  # rel_dir -> (abs, {lower: name}, art subdirs)
        self.unreadable: int = 0  # directories that refused to list
        self.mtimes: dict[str, int] = {}  # rel_dir -> mtime_ns taken before the listing
        self.gone: set[str] = set()  # asked for, no longer on disk

    def list_dir(self, abs_dir: str, rel_dir: str):
        """Open the folder; its mtime is taken first, so a later change is never missed."""
        mtime = os.stat(abs_dir).st_mtime_ns
        listing = os.scandir(abs_dir)
        self.mtimes[rel_dir] = mtime
        return listing

    def mark_failed(self, rel_dir: str, exc: OSError) -> bool:
        """True when the folder is no longer there, False when it would not list."""
        self.mtimes.pop(rel_dir, None)
        if isinstance(exc, FileNotFoundError):
            self.gone.add(rel_dir)
            return True
        self.unreadable += 1
        return False

    def covers_folder(self, rel_dir: str) -> bool:
        """Whether this walk can tell what is in the folder now."""
        if rel_dir in self.dirs:
            return True
        while rel_dir not in self.gone:
            if not rel_dir:
                return False
            rel_dir = rel_dir.rpartition("/")[0]
        return True


def _walk_audio(root: Path, only: set[str] | None = None, known: Any = ()) -> _Walk:
    """Symlinked directories are not followed; entry type and stat come with the listing.

    With `only` just those folders are listed, plus their art subfolders and any
    subfolder missing from `known`."""
    walk = _Walk()
    base = str(root)
    stack: list[tuple[str, str]] = [(base, "")] if only is None else [
        (os.path.join(base, *rel.split("/")) if rel else base, rel) for rel in only]
    while stack:
        abs_dir, rel_dir = stack.pop()
        if rel_dir in walk.dirs:
            continue
        covers: dict[str, str] = {}
        art_subdirs: list[str] = []
        try:
            with walk.list_dir(abs_dir, rel_dir) as it:
                for entry in it:
                    name = entry.name
                    low = name.lower()
                    rel = f"{rel_dir}/{name}" if rel_dir else name
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if only is None or rel not in known or low in library._SIDECAR_COVER_SUBDIRS:
                                stack.append((entry.path, rel))
                            if low in library._SIDECAR_COVER_SUBDIRS:
                                art_subdirs.append(name)
                        elif entry.is_file():
                            if low in _COVER_NAME_SET:
                                covers[low] = name
                            elif os.path.splitext(low)[1] in library._AUDIO_EXT:
                                st = entry.stat()
                                walk.files.append((entry.path, rel, st.st_mtime, st.st_size))
                    except OSError:
                        continue
        except OSError as exc:
            if walk.mark_failed(rel_dir, exc):
                continue
            log.warning("scan: cannot list %s: %s", abs_dir, exc)
        walk.dirs[rel_dir] = (abs_dir, covers, art_subdirs)
    return walk


def _pick_cover(rel_dir: str, walk: _Walk) -> tuple[str, str] | None:
    """(abs, rel) of the folder art, same priority as library.find_dir_cover."""
    entry = walk.dirs.get(rel_dir)
    if not entry:
        return None
    abs_dir, covers, art_subdirs = entry
    for name in _COVER_NAMES:
        real = covers.get(name)
        if real:
            return os.path.join(abs_dir, real), f"{rel_dir}/{real}" if rel_dir else real
    for sub in art_subdirs:
        sub_rel = f"{rel_dir}/{sub}" if rel_dir else sub
        sub_entry = walk.dirs.get(sub_rel)
        if not sub_entry:
            continue
        for name in _COVER_NAMES:
            real = sub_entry[1].get(name)
            if real:
                return os.path.join(sub_entry[0], real), f"{sub_rel}/{real}"
    return None


def _dir_sidecar(rel_dir: str, walk: _Walk, memo: dict) -> tuple[Path | None, tuple]:
    """Folder art once per directory: (path, (rel, mtime, size)); one stat per hit."""
    hit = memo.get(rel_dir)
    if hit is None:
        cover = _pick_cover(rel_dir, walk)
        state: tuple = _NO_SIDECAR
        if cover is not None:
            try:
                st = os.stat(cover[0])
                state = (cover[1], st.st_mtime, st.st_size)
            except OSError:
                cover = None
        hit = memo[rel_dir] = (Path(cover[0]) if cover else None, state)
    return hit


async def _known_rows(db: aiosqlite.Connection, root_id: int) -> dict[str, tuple]:
    rows = await (await db.execute(
        """SELECT rel_path, mtime, size, has_cover, sidecar_cover_rel_path,
                  sidecar_cover_mtime, sidecar_cover_size
           FROM local_library_tracks WHERE root_id = ?""",
        (root_id,),
    )).fetchall()
    return {r[0]: (r[1], r[2], bool(r[3]), r[4], r[5], r[6]) for r in rows}


def _partition(walk: _Walk, known: dict[str, tuple]) -> tuple[list[str], list[str], dict]:
    """Files to read, every present rel_path, and the folder-art memo."""
    memo: dict = {}
    changed: list[str] = []
    present: list[str] = []
    for abs_path, rel, mtime, size in walk.files:
        present.append(rel)
        row = known.get(rel)
        if row is None or row[0] != mtime or row[1] != size:
            changed.append(abs_path)
            continue
        has_cover, sc_rel, sc_mtime, sc_size = row[2], row[3], row[4], row[5]
        if has_cover and not sc_rel:
            continue  # embedded art: folder art plays no part
        if (sc_rel, sc_mtime, sc_size) != _dir_sidecar(rel.rpartition("/")[0], walk, memo)[1]:
            changed.append(abs_path)
    return changed, present, memo


def _read_track_for_scan(path: Path, root: Path) -> library.LibraryTrack:
    """One file outside a bulk scan (ingest paths): tags plus folder art."""
    tr = library._read_track(path, root)
    if not tr.has_cover:
        library.apply_sidecar_cover_metadata(path, root, tr)
    return tr


def _read_batch(paths: list[str], root: Path, walk: _Walk, memo: dict) -> list[library.LibraryTrack]:
    rows = tagtool.read(paths)
    out: list[library.LibraryTrack] = []
    for p in paths:
        try:
            path = Path(p)
            tr = library._read_track(path, root, tag_row=rows.get(p))
            if not tr.has_cover:
                sidecar = _dir_sidecar(tr.rel_path.rpartition("/")[0], walk, memo)[0]
                library.apply_sidecar_cover_metadata(path, root, tr, sidecar=sidecar)
            out.append(tr)
        except Exception as exc:
            log.warning("local library: bad file %s: %s", p, exc)
    return out


# An unattended scan that would drop this many tracks and over half of the index is
# looking at an unplugged disk more often than at a cleanup: only a manual scan may.
_MASS_LOSS_MIN = 50


def _is_mass_loss(lost: int, known: int, on_disk: int) -> bool:
    return bool(lost) and (not on_disk or (lost >= _MASS_LOSS_MIN and lost * 2 > known))


async def _run_scan(root_id: int, root: Path, feed: _ScanFeed | None = None, *,
                    walk: _Walk | None = None, skip: frozenset[str] = frozenset(),
                    unattended: bool = False) -> dict[str, Any]:
    """`walk`: a listing the caller already made; it may cover a part of the root,
    everything outside it stays as indexed. `skip`: rel paths still being written.
    `unattended`: nobody asked for this scan, so it never drops a library at once."""
    emit = feed.emit if feed else (lambda evt: None)
    try:
        try:
            # Own connection: a request's db dies with the request, the scan must not.
            async with aiosqlite.connect(str(settings.database_path)) as db:
                db.row_factory = aiosqlite.Row
                await db.execute("PRAGMA foreign_keys=ON")
                await db.execute("PRAGMA busy_timeout=15000")
                t0 = time.monotonic()
                partial = walk is not None
                if walk is None:
                    walk = await asyncio.to_thread(_walk_audio, root)
                t_walk = time.monotonic() - t0
                known = await _known_rows(db, root_id)
                changed, present, memo = await asyncio.to_thread(_partition, walk, known)
                walk.files = []  # the listing served its purpose; keep only the folder index
                if skip:
                    prefix = len(str(root).rstrip(os.sep)) + 1
                    changed = [p for p in changed if p[prefix:].replace(os.sep, "/") not in skip]
                if partial:
                    present += [rel for rel in known if not walk.covers_folder(rel.rpartition("/")[0])]
                lost = len(known.keys() - set(present)) if unattended else 0
                held = _is_mass_loss(lost, len(known), len(present))
                if held:
                    log.warning("scan root %d: %d of %d tracks are gone from disk, too many for an automatic "
                                "scan: kept, a manual rescan drops them", root_id, lost, len(known))
                    present = list(set(present) | known.keys())
                del known
                total, todo = len(present), len(changed)
                log.info("scan root %d: %d files, %d to read, %d unchanged (walk %.1fs, compare %.1fs)",
                         root_id, total, todo, total - todo, t_walk, time.monotonic() - t0 - t_walk)
                t0 = time.monotonic()
                emit({"type": "start", "total": todo, "files": total})

                await db.execute("CREATE TEMP TABLE IF NOT EXISTS scan_rel_paths (rel_path TEXT PRIMARY KEY)")
                await db.execute("DELETE FROM scan_rel_paths")
                for i in range(0, total, _PRESENT_CHUNK):
                    await db.executemany(
                        "INSERT OR IGNORE INTO scan_rel_paths (rel_path) VALUES (?)",
                        [(p,) for p in present[i:i + _PRESENT_CHUNK]],
                    )
                del present

                covers: list[str] = []
                done = 0
                n_workers = min(os.cpu_count() or 4, 16)
                wave = n_workers * 2
                chunks = [changed[i:i + _TAG_CHUNK] for i in range(0, todo, _TAG_CHUNK)]
                del changed
                loop = asyncio.get_running_loop()
                with ThreadPoolExecutor(max_workers=n_workers) as pool:
                    for w in range(0, len(chunks), wave):
                        batch = chunks[w:w + wave]
                        results = await asyncio.gather(
                            *[loop.run_in_executor(pool, _read_batch, c, root, walk, memo) for c in batch]
                        )
                        tracks = [t for group in results for t in group]
                        await _upsert_tracks(db, root_id, tracks)
                        await db.commit()
                        covers.extend(t.rel_path for t in tracks if t.has_cover)
                        done += sum(len(c) for c in batch)
                        emit({"type": "progress", "done": done, "total": todo})
                t_read = time.monotonic() - t0
                t0 = time.monotonic()
                if walk.unreadable:
                    log.warning("scan root %d: %d directories could not be listed — keeping "
                                "every indexed track, nothing is pruned this run", root_id, walk.unreadable)
                removed = await _finish_scan(db, root_id, total, prune=not (walk.unreadable or held))
                # Every indexed track gets its downloads row here, once per scan,
                # instead of on the request that reads the library.
                await ensure_download_rows(db)
                await db.commit()
                log.info("scan root %d: read %.1fs, finish %.1fs, removed %d", root_id, t_read,
                         time.monotonic() - t0, removed)
        finally:
            _SCAN_CLAIMED.discard(root_id)
    except Exception as exc:
        log.exception("scan root %d failed", root_id)
        emit({"type": "error", "message": str(exc)})
        raise
    if covers:
        asyncio.create_task(_warm_covers(root_id, covers))
    if todo or removed or not unattended:
        asyncio.create_task(_post_scan_jobs(root_id, root))
    result = {"ok": True, "root_id": root_id, "track_count": total, "changed": todo, "removed": removed}
    emit({"type": "done", "track_count": total, "changed": todo, "removed": removed})
    return result


async def auto_scan_loop() -> None:
    """Rescan every enabled root on a timer. Interval 0 (the default) means the
    library only changes when someone asks for it. Pro only."""
    import cache as settings_cache
    import edition
    while True:
        if not edition.feature("auto_scan"):
            await asyncio.sleep(600)
            continue
        try:
            raw = await settings_cache.get_setting("scan_interval_hours", "0")
            hours = max(0.0, float(raw or 0))
        except (TypeError, ValueError):
            hours = 0.0
        if hours <= 0:
            await asyncio.sleep(600)         # cheap poll: the switch may come on
            continue
        await asyncio.sleep(hours * 3600)
        if not edition.feature("auto_scan"):
            continue
        try:
            async with aiosqlite.connect(str(settings.database_path)) as db:
                db.row_factory = aiosqlite.Row
                rows = await (await db.execute(
                    "SELECT id, path FROM local_library_roots WHERE is_enabled = TRUE"
                )).fetchall()
                for row in rows:
                    if row["id"] in _SCAN_CLAIMED:
                        continue
                    log.info("auto scan: root %s", row["id"])
                    try:
                        await scan_root(db, row["id"], unattended=True)
                    except Exception as exc:  # noqa: BLE001
                        log.warning("auto scan failed for root %s: %s", row["id"], exc)
        except Exception as exc:  # noqa: BLE001
            log.warning("auto scan pass failed: %s", exc)


async def _post_scan_jobs(root_id: int, root: Path) -> None:
    """What a finished scan may start on its own. Both passes are background
    work on a library that is already usable, and both can be switched off:
    a server with the wave hidden should not spend half a second per track.
    """
    import cache as settings_cache

    async def _on(key: str, default: str) -> bool:
        return str(await settings_cache.get_setting(key, default)) in ("1", "true", "True")

    try:
        if await _on("waveform_auto", "1"):
            import waveform
            await waveform.backfill_root(root_id, root)
        if await _on("covers_auto_scan", "0"):
            import covers_job
            style = await settings_cache.get_setting("covers_auto_style", "random")
            await covers_job.start(root_id, style, "incremental")
    except Exception as exc:  # noqa: BLE001
        log.warning("post-scan jobs failed for root %s: %s", root_id, exc)


async def _scan_root_row(db: aiosqlite.Connection, root_id: int) -> aiosqlite.Row | None:
    return await (await db.execute(
        "SELECT id, name, path, is_enabled FROM local_library_roots WHERE id = ?",
        (root_id,),
    )).fetchone()


async def scan_root(db: aiosqlite.Connection, root_id: int, *, unattended: bool = False) -> dict[str, Any]:
    row = await _scan_root_row(db, root_id)
    if not row:
        raise ValueError("Library root not found")
    root = _safe_root(row["path"])
    _claim_scan(root_id)
    return await _run_scan(root_id, root, unattended=unattended)


async def scan_listing(root_id: int, root: Path, walk: _Walk, skip: frozenset[str]) -> dict[str, Any]:
    """Index what the folder watch listed itself; the rest of the root stays as it is."""
    _claim_scan(root_id)
    return await _run_scan(root_id, root, walk=walk, skip=skip, unattended=True)


async def _run_scan_detached(root_id: int, root: Path, feed: _ScanFeed) -> None:
    try:
        await _run_scan(root_id, root, feed)
    except Exception:
        pass  # logged and reported through the feed by _run_scan


async def scan_root_gen(db: aiosqlite.Connection, root_id: int):
    """NDJSON progress. The scan itself runs as its own task, so a client that
    leaves mid-way neither cancels it nor loses the files read so far."""
    row = await _scan_root_row(db, root_id)
    if not row:
        yield {"type": "error", "message": "Library root not found"}
        return
    try:
        _claim_scan(root_id)
    except RuntimeError as exc:
        yield {"type": "error", "message": str(exc)}
        return
    feed = _ScanFeed()
    asyncio.create_task(_run_scan_detached(root_id, _safe_root(row["path"]), feed))
    try:
        while True:
            evt = await feed.queue.get()
            yield evt
            if evt["type"] in ("done", "error"):
                return
    finally:
        feed.detached = True


def _track_row(root_id: int, t: library.LibraryTrack) -> tuple:
    return (
        root_id,
        t.rel_path,
        str(Path(t.rel_path).parent).replace("\\", "/") if "/" in t.rel_path else "",
        t.filename,
        t.size,
        t.ext,
        t.bitrate,
        t.title,
        t.artist,
        t.album,
        t.year,
        t.duration,
        t.has_cover,
        t.mtime,
        _normalize_search(t.title, t.artist, t.album, t.filename),
        t.file_hash,
        t.sidecar_cover_rel_path,
        t.sidecar_cover_mtime,
        t.sidecar_cover_size,
        t.cover_hash,
    )


_UPSERT_SQL = """INSERT INTO local_library_tracks (
                 root_id, rel_path, folder_path, filename, size, ext, bitrate, title, artist,
                 album, year, duration, has_cover, mtime, search_text, file_hash,
                 sidecar_cover_rel_path, sidecar_cover_mtime, sidecar_cover_size, cover_hash, indexed_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))
               ON CONFLICT(root_id, rel_path) DO UPDATE SET
                 folder_path=excluded.folder_path,
                 filename=excluded.filename,
                 size=excluded.size,
                 ext=excluded.ext,
                 bitrate=excluded.bitrate,
                 title=excluded.title,
                 artist=excluded.artist,
                 album=excluded.album,
                 year=excluded.year,
                 duration=excluded.duration,
                 has_cover=excluded.has_cover,
                 mtime=excluded.mtime,
                 search_text=excluded.search_text,
                 file_hash=excluded.file_hash,
                 sidecar_cover_rel_path=excluded.sidecar_cover_rel_path,
                 sidecar_cover_mtime=excluded.sidecar_cover_mtime,
                 sidecar_cover_size=excluded.sidecar_cover_size,
                 cover_hash=excluded.cover_hash,
                 indexed_at=strftime('%Y-%m-%d %H:%M:%f', 'now')
                 -- is_deleted intentionally omitted: preserve soft-delete across rescans
               WHERE local_library_tracks.mtime IS NOT excluded.mtime
                  OR local_library_tracks.size IS NOT excluded.size
                  OR local_library_tracks.file_hash IS NOT excluded.file_hash
                  OR local_library_tracks.folder_path IS NOT excluded.folder_path
                  OR local_library_tracks.filename IS NOT excluded.filename
                  OR local_library_tracks.ext IS NOT excluded.ext
                  OR local_library_tracks.bitrate IS NOT excluded.bitrate
                  OR local_library_tracks.title IS NOT excluded.title
                  OR local_library_tracks.artist IS NOT excluded.artist
                  OR local_library_tracks.album IS NOT excluded.album
                  OR local_library_tracks.year IS NOT excluded.year
                  OR local_library_tracks.duration IS NOT excluded.duration
                  OR local_library_tracks.has_cover IS NOT excluded.has_cover
                  OR local_library_tracks.search_text IS NOT excluded.search_text
                  OR local_library_tracks.sidecar_cover_rel_path IS NOT excluded.sidecar_cover_rel_path
                  OR local_library_tracks.sidecar_cover_mtime IS NOT excluded.sidecar_cover_mtime
                  OR local_library_tracks.sidecar_cover_size IS NOT excluded.sidecar_cover_size
                  OR local_library_tracks.cover_hash IS NOT excluded.cover_hash"""


async def _upsert_tracks(db: aiosqlite.Connection, root_id: int, tracks: list[library.LibraryTrack]) -> None:
    """The DO UPDATE WHERE clause skips rows with no real change, so indexed_at
    (the /delta cursor) moves only for genuinely new/modified files."""
    if tracks:
        await db.executemany(_UPSERT_SQL, [_track_row(root_id, t) for t in tracks])
        await _save_tags(db, root_id, tracks)


async def _save_tags(db: aiosqlite.Connection, root_id: int, tracks: list[library.LibraryTrack]) -> None:
    dl_root = await downloads_root_id(db)
    await track_tags.save(db, [(track_tags.key(root_id, t.rel_path, dl_root), t._tags) for t in tracks])


async def record_deletion(db: aiosqlite.Connection, root_id: int, rel_path: str) -> None:
    """Tombstone a removed index entry so /delta can propagate the removal."""
    await db.execute(
        """INSERT INTO local_library_deletions (root_id, rel_path, deleted_at)
           VALUES (?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))
           ON CONFLICT(root_id, rel_path) DO UPDATE SET deleted_at=excluded.deleted_at""",
        (root_id, rel_path),
    )


_MISSING_ROOT_ROWS_SQL = """
    INSERT OR IGNORE INTO downloads (user_id, provider, source_id, title, artist, album,
      year, duration, format, file_path, file_size, is_18plus)
    SELECT NULL, 'local_root', CAST(t.root_id AS TEXT) || ':' || t.rel_path,
      t.title, t.artist, t.album, t.year, t.duration, t.ext,
      'local-root:' || CAST(t.root_id AS TEXT) || ':' || t.rel_path, t.size, 0
    FROM local_library_tracks t
    JOIN local_library_roots r ON r.id = t.root_id
    WHERE r.is_enabled = TRUE AND t.is_deleted = 0 AND t.root_id IS NOT ?
      AND NOT EXISTS (SELECT 1 FROM downloads d WHERE d.provider = 'local_root'
                      AND d.source_id = CAST(t.root_id AS TEXT) || ':' || t.rel_path)"""

_MISSING_DOWNLOAD_ROWS_SQL = """
    INSERT OR IGNORE INTO downloads (user_id, provider, source_id, title, artist, album,
      year, duration, format, file_path, file_size, is_18plus)
    SELECT NULL, 'local_file', t.rel_path, t.title, t.artist, t.album, t.year,
      t.duration, t.ext, t.rel_path, t.size, 0
    FROM local_library_tracks t
    WHERE t.root_id = ? AND t.is_deleted = 0
      AND NOT EXISTS (SELECT 1 FROM downloads d WHERE d.file_path = t.rel_path)"""


async def ensure_download_rows(db: aiosqlite.Connection) -> None:
    """A downloads row for every indexed track (18+ flags, stable ids). Two
    statements; the caller commits."""
    dl_root_id = await downloads_root_id(db)
    await db.execute(_MISSING_ROOT_ROWS_SQL, (dl_root_id,))
    if dl_root_id is not None:
        await db.execute(_MISSING_DOWNLOAD_ROWS_SQL, (dl_root_id,))


async def _finish_scan(db: aiosqlite.Connection, root_id: int, track_count: int,
                       prune: bool = True) -> int:
    """Tombstone and drop what the walk did not see (scan_rel_paths), stamp the root.

    prune=False when a directory refused to list: those files are missing from
    the walk, not from the disk, and tombstoning them would delete them from
    every client's snapshot through /delta."""
    if not prune:
        await db.execute("DELETE FROM scan_rel_paths")
        await db.execute(
            """UPDATE local_library_roots
               SET last_scanned_at = CURRENT_TIMESTAMP, track_count = ?
               WHERE id = ?""",
            (track_count, root_id),
        )
        return 0
    # Files present again cancel their tombstones (moved back / restored).
    await db.execute(
        """DELETE FROM local_library_deletions
           WHERE root_id = ?
             AND rel_path IN (SELECT rel_path FROM scan_rel_paths)""",
        (root_id,),
    )
    # Tombstone vanished paths BEFORE removing them so /delta clients drop them too.
    await db.execute(
        """INSERT INTO local_library_deletions (root_id, rel_path, deleted_at)
           SELECT root_id, rel_path, strftime('%Y-%m-%d %H:%M:%f', 'now')
           FROM local_library_tracks
           WHERE root_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM scan_rel_paths s
               WHERE s.rel_path = local_library_tracks.rel_path
             )
           ON CONFLICT(root_id, rel_path) DO UPDATE SET deleted_at=excluded.deleted_at""",
        (root_id,),
    )
    cur = await db.execute(
        """DELETE FROM local_library_tracks
           WHERE root_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM scan_rel_paths s
               WHERE s.rel_path = local_library_tracks.rel_path
             )""",
        (root_id,),
    )
    removed = int(cur.rowcount or 0)
    await db.execute("DELETE FROM scan_rel_paths")
    await db.execute(
        """UPDATE local_library_roots
           SET last_scanned_at = CURRENT_TIMESTAMP, track_count = ?
           WHERE id = ?""",
        (track_count, root_id),
    )
    return removed


async def list_indexed_tracks(
    db: aiosqlite.Connection,
    *,
    limit: int | None = None,
    ext: str | None = None,
    where_sql: str | None = None,
    where_params: tuple = (),
) -> list[library.LibraryTrack]:
    """where_sql: extra SQL condition over the `t` alias (per-user visibility,
    delta cursor), where_params its placeholders — filtering in the query keeps
    a caller from materialising the whole index just to drop most of it."""
    sql = """SELECT
             r.id AS root_id, r.name AS root_name,
             t.rel_path, t.folder_path, t.filename, t.size, t.ext, t.bitrate, t.title,
             t.artist, t.album, t.year, t.duration, t.has_cover, t.mtime, t.file_hash,
             t.ext_cover_url, t.sidecar_cover_rel_path, t.sidecar_cover_mtime,
             t.sidecar_cover_size, t.cover_hash
           FROM local_library_tracks t
           JOIN local_library_roots r ON r.id = t.root_id
           WHERE r.is_enabled = TRUE AND t.is_deleted = FALSE"""
    params: list[str | int] = []
    if where_sql:
        sql += f" AND {where_sql}"
        params.extend(where_params)
    if ext:
        sql += " AND t.ext = ?"
        params.append(ext.lower().lstrip("."))
    sql += " ORDER BY t.mtime DESC"
    if limit and limit > 0:
        sql += " LIMIT ?"
        params.append(limit)

    rows = await (await db.execute(sql, tuple(params))).fetchall()

    # One query for every generated cover in play, rather than a lookup per
    # track: the album key is computed in Python, so it cannot be joined in SQL.
    import covers_store
    generated = await covers_store.load_map(db, {r["root_id"] for r in rows})
    return _rows_to_library_tracks(rows, generated)


def _rows_to_library_tracks(rows, generated: dict | None = None) -> list[library.LibraryTrack]:
    out: list[library.LibraryTrack] = []
    for r in rows:
        rel_path = r["rel_path"]
        root_id = int(r["root_id"])
        file_url = f"/api/library/roots/{root_id}/file?path={_quote_path(rel_path)}"
        cover_url = f"/api/library/roots/{root_id}/cover?path={_quote_path(rel_path)}"

        # Tags written in a broken encoding come back as literal "???????".
        # Nothing can decode those, but the file name usually survived, so it
        # stands in — otherwise the whole row reads as question marks even
        # though searching by that very name finds the track.
        title = text_utils.usable_tag(r["title"])
        artist = text_utils.usable_tag(r["artist"])
        album = text_utils.usable_tag(r["album"])
        if not title or not artist:
            file_artist, file_title = text_utils.split_filename(r["filename"])
            title = title or file_title
            artist = artist or file_artist

        tr = library.LibraryTrack(
            rel_path=rel_path,
            filename=r["filename"],
            size=r["size"],
            ext=r["ext"],
            title=title or None,
            artist=artist or None,
            album=album or None,
            year=_safe_year(r["year"]),
            duration=r["duration"],
            bitrate=r["bitrate"],
            has_cover=bool(r["has_cover"]),
            mtime=r["mtime"],
            file_hash=r["file_hash"],
        )

        tr.source_kind = "local_root"
        tr.library_root_id = root_id
        tr.library_root_name = r["root_name"]
        tr.library_rel_path = rel_path
        tr.folder_path = r["folder_path"] or ""
        tr.file_url = file_url
        tr.download_url = file_url
        ext_cover = r["ext_cover_url"] if "ext_cover_url" in r.keys() else None
        if "sidecar_cover_rel_path" in r.keys():
            tr.sidecar_cover_rel_path = r["sidecar_cover_rel_path"]
            tr.sidecar_cover_mtime = r["sidecar_cover_mtime"]
            tr.sidecar_cover_size = r["sidecar_cover_size"]
        if tr.has_cover:
            tr.cover_url = cover_url
            if "cover_hash" in r.keys():
                tr.cover_hash = r["cover_hash"]
        elif generated:
            import covers_store
            gen = generated.get((root_id, covers_store.album_key_of(r)))
            if gen:
                # has_cover reads "there is artwork to show" to every client, so
                # nothing downstream needs to learn about generated art; the
                # separate flag is what tells them apart where it matters.
                tr.has_generated_cover = True
                tr.has_cover = True
                # Cover responses are served immutable, so a redraw has to change
                # the URL or browsers keep the previous picture forever.
                tr.cover_seed = str(gen["seed"])[:8]
                tr.cover_url = f"{cover_url}&g={tr.cover_seed}"
                # Album-shared identity: one fetch for the whole album, and a
                # redraw lands on a new file_rel, so the URL self-busts.
                tr.cover_file = gen["file_rel"]
        elif ext_cover:
            # Last: a URL on someone else's CDN, left over from provider
            # downloads. Our own art is local, instant and always there.
            tr.cover_url = ext_cover
        tr.cache_key = f"local-root:{root_id}:{rel_path}"
        out.append(tr)
    return out


def robust_resolve(base: Path, rel_path: str) -> Path | None:
    # First, try direct path resolution
    try:
        target = (base / rel_path).resolve()
        if target.is_file():
            target.relative_to(base)
            return target
    except Exception:
        pass

    # Fallback: case-insensitive and normalization-insensitive lookup
    import unicodedata
    def norm(s: str) -> str:
        return unicodedata.normalize('NFC', s).lower()

    norm_rel = rel_path.replace('\\', '/')
    parts = [norm(p) for p in norm_rel.split('/') if p]

    current = base
    for part in parts:
        found = False
        try:
            for entry in current.iterdir():
                if norm(entry.name) == part:
                    current = entry
                    found = True
                    break
        except OSError:
            return None
        if not found:
            return None

    try:
        if current.is_file():
            current.relative_to(base)
            return current
    except Exception:
        pass
    return None


async def root_path(root_id: int) -> Path | None:
    """Filesystem path of an enabled root, as the scan sees it."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        row = await (await db.execute(
            "SELECT path FROM local_library_roots WHERE id = ? AND is_enabled = TRUE",
            (root_id,),
        )).fetchone()
    return _safe_root(row["path"]) if row else None


async def resolve_file(root_id: int, rel_path: str) -> Path | None:
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        row = await (await db.execute(
            "SELECT path FROM local_library_roots WHERE id = ? AND is_enabled = TRUE",
            (root_id,),
        )).fetchone()
        if not row:
            return None
    base = Path(row["path"]).resolve()
    target = robust_resolve(base, rel_path)
    if not target or target.suffix.lower() not in library._AUDIO_EXT:
        return None
    return target


async def delete_root_file(root_id: int, rel_path: str) -> bool:
    """Remove a file living inside a library root. False when the mount is
    read-only or the file is already gone — callers fall back to a soft delete."""
    target = await resolve_file(root_id, rel_path)
    if not target:
        return False
    try:
        await asyncio.to_thread(target.unlink)
        return True
    except OSError as e:
        log.info("delete_root_file: %s kept (%s)", target, e)
        return False


async def extract_cover(root_id: int, rel_path: str) -> tuple[bytes, str] | None:
    target = await resolve_file(root_id, rel_path)
    if not target:
        return None
    embedded = await asyncio.to_thread(library._extract_cover_sync, target, target.suffix.lower())
    if embedded:
        return embedded
    sidecar = await resolve_sidecar_cover_file(root_id, rel_path)
    if sidecar:
        return await asyncio.to_thread(_read_sidecar_cover_file, sidecar)
    return None


def _sidecar_candidate_from_row(row: aiosqlite.Row, base: Path) -> Path | None:
    if not row["sidecar_cover_rel_path"]:
        return None
    target = (base / row["sidecar_cover_rel_path"]).resolve()
    try:
        target.relative_to(base)
    except ValueError:
        return None
    if not target.is_file() or target.suffix.lower() not in library._SIDECAR_COVER_EXTS:
        return None
    try:
        stat = target.stat()
    except OSError:
        return None
    expected_mtime = row["sidecar_cover_mtime"]
    expected_size = row["sidecar_cover_size"]
    if expected_size is not None and int(expected_size) != stat.st_size:
        return None
    if expected_mtime is not None and abs(float(expected_mtime) - stat.st_mtime) > 0.001:
        return None
    return target


async def _track_root_row(root_id: int, rel_path: str) -> aiosqlite.Row | None:
    from db import read_db
    db = await read_db()
    return await (await db.execute(
        """SELECT r.path AS root_path, t.sidecar_cover_rel_path, t.sidecar_cover_mtime,
                  t.sidecar_cover_size
           FROM local_library_tracks t
           JOIN local_library_roots r ON r.id = t.root_id
           WHERE t.root_id = ? AND t.rel_path = ? AND r.is_enabled = TRUE""",
        (root_id, rel_path),
    )).fetchone()


async def resolve_cover_source(root_id: int, rel_path: str) -> Path | None:
    # Single DB round trip for the common cover-request hot path: the joined
    # row already carries the root path, so the audio-file fallback below is
    # resolved from disk instead of a second resolve_file() connection.
    row = await _track_root_row(root_id, rel_path)
    if not row:
        return None
    base = Path(row["root_path"]).resolve()
    sidecar = _sidecar_candidate_from_row(row, base)
    if sidecar:
        return sidecar
    target = robust_resolve(base, rel_path)
    if not target or target.suffix.lower() not in library._AUDIO_EXT:
        return None
    return target


async def resolve_sidecar_cover_file(root_id: int, rel_path: str) -> Path | None:
    row = await _track_root_row(root_id, rel_path)
    if not row:
        return None
    base = Path(row["root_path"]).resolve()
    return _sidecar_candidate_from_row(row, base)


def _read_sidecar_cover_file(path: Path) -> tuple[bytes, str] | None:
    try:
        data = path.read_bytes()
    except OSError:
        return None
    if not library._has_real_cover(data):
        return None
    mime = library._SIDECAR_COVER_MIMES.get(path.suffix.lower(), "image/jpeg")
    return data, mime


def _quote_path(path: str) -> str:
    from urllib.parse import quote
    # JS encodeURIComponent encodes !'()*
    # urllib.parse.quote treats them as safe by default. Overriding this behavior.
    return "/".join(quote(part, safe="") for part in path.split("/"))

