"""NDJSON snapshot of the library for the client's offline store.

One SQL statement per request, rows serialised in a worker thread from a
private connection and handed to the response in chunks: the event loop never
holds the library, however big it is. The first line is a header (library
version, root names, downloads root), then one compact track per line, then a
`done` line. Fields the client derives from (library_root_id, rel_path) — urls,
filename, folder, root name, cache key — are not sent.
"""
from __future__ import annotations

import asyncio
import json
import logging
import queue
import sqlite3
import threading
from typing import Any, Iterator

from config import settings
import covers_store
import storage
import text_utils
from local_library import _safe_year

log = logging.getLogger(__name__)

CHUNK_ROWS = 2000
QUEUE_DEPTH = 8
_CLAP = "clap-audio:tracks:v1"

# downloads rows are keyed by file_path: the rel_path for the downloads root,
# 'local-root:<root>:<rel>' for every other root — one indexed equality.
_FP = ("CASE WHEN t.root_id = :dl THEN t.rel_path "
       "ELSE 'local-root:' || CAST(t.root_id AS TEXT) || ':' || t.rel_path END")

_SQL = f"""
SELECT t.root_id, t.rel_path, t.filename, t.folder_path, t.size, t.ext, t.bitrate,
       t.title, t.artist, t.album, t.year, t.duration, t.has_cover, t.mtime,
       t.file_hash, t.cover_hash, t.ext_cover_url,
       (SELECT d.id FROM downloads d WHERE d.file_path = {_FP}
          ORDER BY (d.user_id IS :uid) DESC, d.id LIMIT 1) AS db_id,
       (SELECT d.user_id FROM downloads d WHERE d.file_path = {_FP}
          ORDER BY (d.user_id IS :uid) DESC, d.id LIMIT 1) AS user_id,
       (SELECT d.provider FROM downloads d WHERE d.file_path = {_FP}
          ORDER BY (d.user_id IS :uid) DESC, d.id LIMIT 1) AS provider,
       (SELECT d.source_id FROM downloads d WHERE d.file_path = {_FP}
          ORDER BY (d.user_id IS :uid) DESC, d.id LIMIT 1) AS source_id,
       EXISTS (SELECT 1 FROM downloads d WHERE d.file_path = {_FP} AND d.is_18plus = 1) AS is_18plus,
       {storage.REFS_BY_FILE_PATH.format(fp=_FP)} AS storage_refs,
       (SELECT d.cover_url FROM downloads d WHERE d.file_path = {_FP}
          AND d.cover_url IS NOT NULL AND d.cover_url != '' ORDER BY d.id LIMIT 1) AS dl_cover_url,
       EXISTS (SELECT 1 FROM track_embeddings e WHERE e.root_id = t.root_id
          AND e.rel_path = t.rel_path AND e.model_id = '{_CLAP}') AS has_clap,
       EXISTS (SELECT 1 FROM track_embeddings e WHERE e.root_id = t.root_id
          AND e.rel_path = t.rel_path AND e.model_id != '{_CLAP}') AS has_embed
FROM local_library_tracks t
JOIN local_library_roots r ON r.id = t.root_id
WHERE r.is_enabled = TRUE AND t.is_deleted = FALSE
  AND NOT EXISTS (SELECT 1 FROM user_hidden_tracks h WHERE h.user_id = :uid
                  AND h.rel_path = t.rel_path AND (h.root_id IS NULL OR h.root_id = t.root_id))
  {{adult}}{{vis}}{{ext}}
ORDER BY CASE WHEN t.root_id = :dl THEN 0 ELSE 1 END,
         CASE WHEN t.root_id = :dl THEN -COALESCE(db_id, 0) ELSE 0 END,
         t.mtime DESC, t.rel_path
"""

_ADULT = f" AND NOT EXISTS (SELECT 1 FROM downloads d WHERE d.file_path = {_FP} AND d.is_18plus = 1)"


def _connect() -> sqlite3.Connection:
    con = sqlite3.connect(str(settings.database_path), timeout=15)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=15000")
    return con


def _generated_map(con: sqlite3.Connection) -> dict[tuple[int, str], sqlite3.Row]:
    rows = con.execute("SELECT root_id, album_key, seed, file_rel FROM generated_covers").fetchall()
    return {(int(r["root_id"]), r["album_key"]): r for r in rows}


def _artist_title(r) -> tuple[str, str]:
    title = text_utils.usable_tag(r["title"])
    artist = text_utils.usable_tag(r["artist"])
    if not title or not artist:
        file_artist, file_title = text_utils.split_filename(r["filename"])
        title = title or file_title
        artist = artist or file_artist
    return artist, title


def row_to_record(r: sqlite3.Row, dl_root_id: int | None, generated: dict) -> dict[str, Any]:
    """The client record: only truthy, non-derivable fields."""
    root_id = int(r["root_id"])
    artist, title = _artist_title(r)
    album = text_utils.usable_tag(r["album"])
    d: dict[str, Any] = {
        "rel_path": r["rel_path"], "size": r["size"], "ext": r["ext"],
        "mtime": r["mtime"], "library_root_id": root_id,
    }
    if root_id == dl_root_id:
        d["source_kind"] = "download"
    if title:
        d["title"] = title
    if artist:
        d["artist"] = artist
    if album:
        d["album"] = album
    year = _safe_year(r["year"])
    if year:
        d["year"] = year
    if r["duration"]:
        d["duration"] = r["duration"]
    if r["bitrate"]:
        d["bitrate"] = r["bitrate"]
    if r["has_cover"]:
        d["has_cover"] = True
        if r["cover_hash"]:
            d["cover_hash"] = r["cover_hash"]
    else:
        gen = generated.get((root_id, covers_store.album_key_of(r))) if generated else None
        if gen:
            d["has_cover"] = True
            d["has_generated_cover"] = True
            d["cover_seed"] = str(gen["seed"])[:8]
            d["cover_file"] = gen["file_rel"]
        elif r["ext_cover_url"]:
            d["cover_url"] = r["ext_cover_url"]
        elif r["dl_cover_url"]:
            # Provider artwork of a downloaded track, proxied — the same
            # fallback the list endpoint applies until enrichment runs.
            from image_cache import external_cover_url
            proxied = external_cover_url(r["dl_cover_url"])
            if proxied and (proxied.startswith("/") or proxied.startswith("http")):
                d["cover_url"] = proxied
    if r["db_id"]:
        d["db_id"] = r["db_id"]
    if r["user_id"] is not None:
        d["user_id"] = r["user_id"]
    if r["provider"]:
        d["provider"] = r["provider"]
    if r["source_id"]:
        d["source_id"] = r["source_id"]
    if r["is_18plus"]:
        d["is_18plus"] = True
    refs = storage.parse_refs(r["storage_refs"])
    if refs:
        d["storage_refs"] = refs
    if r["file_hash"]:
        d["file_hash"] = r["file_hash"]
    if r["has_clap"]:
        d["has_embeddings_clap"] = True
    if r["has_embed"]:
        d["has_embeddings_embed"] = True
    return d


def _dedup_keep(d: dict, by_hash: bool, by_meta: bool, seen_hash: set, seen_meta: set) -> bool:
    """Rows arrive newest-first, so the first copy per key is the one to keep."""
    if by_hash:
        h = d.get("file_hash")
        if h:
            if h in seen_hash:
                return False
            seen_hash.add(h)
    if by_meta:
        k = " ".join((d.get("artist") or "").lower().split()) + ":" + \
            " ".join((d.get("title") or "").lower().split())
        if k != ":":
            if k in seen_meta:
                return False
            seen_meta.add(k)
    return True


# Same rows and order as the stream, only what dedup reads.
_DEDUP_SQL = f"""
SELECT t.root_id, t.rel_path, t.filename, t.title, t.artist, t.file_hash, t.mtime,
       (SELECT d.id FROM downloads d WHERE d.file_path = {_FP}
          ORDER BY (d.user_id IS :uid) DESC, d.id LIMIT 1) AS db_id
""" + _SQL[_SQL.index("FROM local_library_tracks t"):]


def dedup_diff(rows, new_keys: set, by_hash: bool, by_meta: bool) -> dict:
    """Stream dedup run over the same ordered rows with and without the delta's
    new rows: what the client must drop, and what it never had but now sees."""
    now_hash: set = set()
    now_meta: set = set()
    base_hash: set = set()
    base_meta: set = set()
    keep_now: set = set()
    keep_base: set = set()
    for r in rows:
        key = (int(r["root_id"]), r["rel_path"])
        artist, title = _artist_title(r)
        d = {"file_hash": r["file_hash"], "artist": artist, "title": title}
        if _dedup_keep(d, by_hash, by_meta, now_hash, now_meta):
            keep_now.add(key)
        if key not in new_keys and _dedup_keep(d, by_hash, by_meta, base_hash, base_meta):
            keep_base.add(key)
    return {
        "keep": keep_now,
        "removed": keep_base - keep_now,
        "revived": keep_now - keep_base - new_keys,
    }


def dedup_delta(*, uid: int, dl_root_id: int | None, adult_filter: bool, vis_sql: str | None,
                ext: str | None, by_hash: bool, by_meta: bool, new_keys: set) -> dict:
    """Blocking: call through asyncio.to_thread."""
    con = _connect()
    try:
        sql = _DEDUP_SQL.format(
            adult=_ADULT if adult_filter else "",
            vis=f" AND ({vis_sql})" if vis_sql else "",
            ext=" AND t.ext = :ext" if ext else "",
        )
        params = {"uid": uid, "dl": dl_root_id if dl_root_id is not None else -1, "ext": ext}
        return dedup_diff(con.execute(sql, params), new_keys, by_hash, by_meta)
    finally:
        con.close()


def _produce(out: queue.Queue, stop: threading.Event, *, header: dict, uid: int,
             dl_root_id: int | None, adult_filter: bool, vis_sql: str | None,
             ext: str | None, by_hash: bool, by_meta: bool) -> None:
    dumps = json.JSONEncoder(ensure_ascii=False, separators=(",", ":")).encode
    lines: list[str] = [dumps({"header": header}) + "\n"]
    count = 0

    def flush() -> bool:
        nonlocal lines
        data = "".join(lines).encode("utf-8")
        lines = []
        while not stop.is_set():
            try:
                out.put(data, timeout=0.5)
                return True
            except queue.Full:
                continue
        return False

    try:
        con = _connect()
        try:
            generated = _generated_map(con)
            sql = _SQL.format(
                adult=_ADULT if adult_filter else "",
                vis=f" AND ({vis_sql})" if vis_sql else "",
                ext=" AND t.ext = :ext" if ext else "",
            )
            params = {"uid": uid, "dl": dl_root_id if dl_root_id is not None else -1, "ext": ext}
            seen_hash: set = set()
            seen_meta: set = set()
            for r in con.execute(sql, params):
                d = row_to_record(r, dl_root_id, generated)
                if (by_hash or by_meta) and not _dedup_keep(d, by_hash, by_meta, seen_hash, seen_meta):
                    continue
                lines.append(dumps(d) + "\n")
                count += 1
                if len(lines) >= CHUNK_ROWS and not flush():
                    return
        finally:
            con.close()
        lines.append(dumps({"done": count}) + "\n")
        flush()
    except Exception as exc:  # noqa: BLE001
        log.exception("library stream failed")
        lines = [dumps({"error": str(exc)}) + "\n"]
        flush()
    finally:
        try:
            out.put(None, timeout=1)
        except queue.Full:
            pass


async def iter_chunks(**kwargs) -> Iterator[bytes]:
    """Async generator over the producer thread's chunks; closing it stops the thread."""
    out: queue.Queue = queue.Queue(maxsize=QUEUE_DEPTH)
    stop = threading.Event()
    worker = threading.Thread(target=_produce, args=(out, stop), kwargs=kwargs, daemon=True,
                              name="library-stream")
    worker.start()
    loop = asyncio.get_running_loop()
    try:
        while True:
            chunk = await loop.run_in_executor(None, out.get)
            if chunk is None:
                break
            yield chunk
    finally:
        # The producer's put loop watches `stop`, so it needs nothing from us.
        # The executor thread parked in out.get() does: a queue that is empty
        # (which is what parks it) always accepts this one item, and without it
        # that thread would sit there for the life of the process.
        stop.set()
        try:
            out.put_nowait(None)
        except queue.Full:
            pass
