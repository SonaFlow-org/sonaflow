"""
SQLite infrastructure.

Tables:
  users          — system users
  sessions       — persistent user sessions (until logout)
  downloads      — download history tied to users
  labels         — virtual folders/tags (per-user)
  label_access   — access list for restricted labels
  track_labels   — map label to specific download
"""
from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import AsyncGenerator

import aiosqlite

from config import settings

log = logging.getLogger(__name__)

SCHEMA_VERSION = 3

_SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    login         TEXT    UNIQUE NOT NULL,
    display_name  TEXT,
    password_hash TEXT    NOT NULL,
    is_admin      BOOLEAN NOT NULL DEFAULT FALSE,
    role          TEXT    NOT NULL DEFAULT 'user',
    created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at  DATETIME,
    subsonic_token TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    token         TEXT    PRIMARY KEY,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    user_agent    TEXT,
    ip            TEXT,
    device_name TEXT,
    device_kind TEXT,
    last_online_at DATETIME,
    device_id TEXT,
    fingerprint_hash TEXT,
    fingerprint_data TEXT,
    caps TEXT
);

CREATE TABLE IF NOT EXISTS downloads (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
    provider      TEXT    NOT NULL,
    source_id     TEXT    NOT NULL,
    title         TEXT,
    artist        TEXT,
    album         TEXT,
    year          INTEGER,
    duration      INTEGER,
    format        TEXT    NOT NULL,
    bitrate       INTEGER,
    file_path     TEXT,
    file_size     INTEGER,
    cover_url     TEXT,
    is_18plus     BOOLEAN NOT NULL DEFAULT FALSE,
    file_hash     TEXT,
    downloaded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    origin TEXT,
    UNIQUE(user_id, provider, source_id)
);

CREATE TABLE IF NOT EXISTS labels (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT    NOT NULL,
    color      TEXT,
    icon       TEXT,
    visibility TEXT    NOT NULL DEFAULT 'public',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    parent_id INTEGER REFERENCES labels(id),
    UNIQUE(owner_id, name)
);

CREATE TABLE IF NOT EXISTS label_access (
    label_id INTEGER NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (label_id, user_id)
);

CREATE TABLE IF NOT EXISTS track_labels (
    download_id INTEGER NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
    label_id    INTEGER NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
    assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (download_id, label_id)
);

CREATE TABLE IF NOT EXISTS kv_cache (
    key        TEXT    PRIMARY KEY,
    value      TEXT    NOT NULL,
    expires_at DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS track_registry (
    provider   TEXT NOT NULL,
    source_id  TEXT NOT NULL,
    data       TEXT NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider, source_id)
);

CREATE INDEX IF NOT EXISTS idx_track_registry_updated_at ON track_registry(updated_at);

CREATE TABLE IF NOT EXISTS image_cache (
    key              TEXT PRIMARY KEY,
    source_type      TEXT NOT NULL,
    source_ref       TEXT NOT NULL,
    file_path        TEXT,
    mime             TEXT,
    size             INTEGER NOT NULL DEFAULT 0,
    width            INTEGER,
    height           INTEGER,
    created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at       DATETIME NOT NULL,
    last_accessed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    etag             TEXT
);

CREATE INDEX IF NOT EXISTS idx_image_cache_expires_at ON image_cache(expires_at);

CREATE INDEX IF NOT EXISTS idx_image_cache_last_accessed_at ON image_cache(last_accessed_at);

CREATE TABLE IF NOT EXISTS charts_provider_countries (
    provider      TEXT NOT NULL,
    country_code  TEXT NOT NULL,
    provider_id   TEXT NOT NULL,
    name          TEXT NOT NULL,
    updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider, country_code)
);

CREATE TABLE IF NOT EXISTS user_hidden_tracks (
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rel_path TEXT    NOT NULL,
    root_id INTEGER,
    PRIMARY KEY (user_id, rel_path)
);

CREATE TABLE IF NOT EXISTS local_library_roots (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
    name            TEXT    NOT NULL,
    path            TEXT    NOT NULL UNIQUE,
    is_enabled      BOOLEAN NOT NULL DEFAULT TRUE,
    last_scanned_at DATETIME,
    track_count     INTEGER NOT NULL DEFAULT 0,
    created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    is_upload_target BOOLEAN NOT NULL DEFAULT FALSE,
    is_private BOOLEAN NOT NULL DEFAULT FALSE,
    visibility TEXT,
    auto_scan  BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS local_library_tracks (
    root_id     INTEGER NOT NULL REFERENCES local_library_roots(id) ON DELETE CASCADE,
    rel_path    TEXT    NOT NULL,
    folder_path TEXT,
    filename    TEXT    NOT NULL,
    size        INTEGER NOT NULL DEFAULT 0,
    ext         TEXT    NOT NULL,
    bitrate     INTEGER,
    title       TEXT,
    artist      TEXT,
    album       TEXT,
    year        INTEGER,
    duration    INTEGER,
    has_cover   BOOLEAN NOT NULL DEFAULT FALSE,
    mtime       REAL    NOT NULL DEFAULT 0,
    search_text TEXT,
    file_hash   TEXT,
    sidecar_cover_rel_path TEXT,
    sidecar_cover_mtime REAL,
    sidecar_cover_size INTEGER,
    indexed_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    is_deleted  BOOLEAN NOT NULL DEFAULT FALSE,
    ext_cover_url TEXT,
    meta_enriched_at DATETIME,
    cover_hash TEXT,
    PRIMARY KEY (root_id, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_local_library_tracks_search ON local_library_tracks(search_text);

CREATE INDEX IF NOT EXISTS idx_local_library_tracks_folder ON local_library_tracks(root_id, folder_path);

CREATE INDEX IF NOT EXISTS idx_local_library_tracks_mtime ON local_library_tracks(mtime DESC);

CREATE INDEX IF NOT EXISTS idx_local_library_tracks_ext_mtime ON local_library_tracks(ext, mtime DESC);

CREATE INDEX IF NOT EXISTS idx_local_library_tracks_hash ON local_library_tracks(file_hash);

CREATE TABLE IF NOT EXISTS local_library_deletions (
    root_id    INTEGER NOT NULL REFERENCES local_library_roots(id) ON DELETE CASCADE,
    rel_path   TEXT    NOT NULL,
    deleted_at DATETIME NOT NULL,
    PRIMARY KEY (root_id, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_local_library_deletions_at ON local_library_deletions(deleted_at);

CREATE TABLE IF NOT EXISTS track_waveforms (
    root_id    INTEGER NOT NULL,
    rel_path   TEXT    NOT NULL,
    size       INTEGER NOT NULL,
    mtime      REAL    NOT NULL,
    points     INTEGER NOT NULL,
    peaks      BLOB    NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (root_id, rel_path)
);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_configs (
    scope         TEXT    NOT NULL,
    scope_id      TEXT    NOT NULL,
    provider_name TEXT    NOT NULL,
    is_enabled    BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order    INTEGER,
    last_healthy     BOOLEAN,
    last_health_err  TEXT,
    last_health_auth BOOLEAN,
    last_health_ts   DATETIME,
    PRIMARY KEY (scope, scope_id, provider_name)
);

CREATE TABLE IF NOT EXISTS user_storage (
    user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    data       TEXT    NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_device_settings (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id  TEXT    NOT NULL,
    key        TEXT    NOT NULL,
    value      TEXT    NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, device_id, key)
);

CREATE TABLE IF NOT EXISTS user_device_storage (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id  TEXT    NOT NULL,
    data       TEXT    NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE IF NOT EXISTS artist_embeddings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    artist_name TEXT    NOT NULL,
    model_id    TEXT    NOT NULL,
    x           REAL,
    y           REAL,
    cluster     INTEGER DEFAULT 0,
    created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(artist_name, model_id)
);

CREATE TABLE IF NOT EXISTS track_embeddings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    root_id     INTEGER NOT NULL,
    rel_path    TEXT    NOT NULL,
    model_id    TEXT    NOT NULL,
    x           REAL,
    y           REAL,
    cluster     INTEGER DEFAULT 0,
    vec_norm    REAL    DEFAULT 0,
    vector_blob BLOB,
    created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(root_id, rel_path, model_id),
    FOREIGN KEY (root_id, rel_path) REFERENCES local_library_tracks(root_id, rel_path) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_track_embeddings_model ON track_embeddings(model_id);

CREATE INDEX IF NOT EXISTS idx_track_embeddings_model_xy ON track_embeddings(model_id, x, y);

CREATE TABLE IF NOT EXISTS generated_covers (
    root_id    INTEGER NOT NULL REFERENCES local_library_roots(id) ON DELETE CASCADE,
    album_key  TEXT    NOT NULL,
    style      TEXT    NOT NULL,
    archetype  TEXT    NOT NULL,
    palette    TEXT    NOT NULL,
    source     TEXT    NOT NULL DEFAULT 'hash',
    seed       TEXT    NOT NULL,
    width      INTEGER NOT NULL DEFAULT 1024,
    file_rel   TEXT    NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (root_id, album_key)
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_device ON sessions(user_id, device_id);

CREATE INDEX IF NOT EXISTS idx_sessions_user_fp ON sessions(user_id, fingerprint_hash);

CREATE TABLE IF NOT EXISTS share_tokens (
    id                 INTEGER  PRIMARY KEY AUTOINCREMENT,
    token              TEXT     UNIQUE NOT NULL,
    created_by_user_id INTEGER  NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at         DATETIME,
    revoked_at         DATETIME,
    title              TEXT,
    tracks_json        TEXT     NOT NULL,
    allow_download     BOOLEAN  NOT NULL DEFAULT TRUE,
    settings_json TEXT,
    view_count INTEGER NOT NULL DEFAULT 0,
    play_count INTEGER NOT NULL DEFAULT 0,
    last_seen DATETIME
);

CREATE INDEX IF NOT EXISTS idx_share_tokens_token ON share_tokens(token);

CREATE INDEX IF NOT EXISTS idx_share_tokens_owner ON share_tokens(created_by_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_share_tokens_expires ON share_tokens(expires_at);

CREATE TABLE IF NOT EXISTS user_library_prefs (
    user_id              INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    see_shared_roots     BOOLEAN NOT NULL DEFAULT TRUE,
    see_others_downloads BOOLEAN NOT NULL DEFAULT TRUE,
    see_others_uploads   BOOLEAN NOT NULL DEFAULT TRUE,
    see_others_imports   BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_rights (
    user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    can_upload      BOOLEAN,
    can_download    BOOLEAN,
    can_mark_18plus BOOLEAN,
    updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_library_grants (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    root_id     INTEGER NOT NULL REFERENCES local_library_roots(id) ON DELETE CASCADE,
    path_prefix TEXT    NOT NULL DEFAULT '',
    name        TEXT,
    created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, root_id, path_prefix)
);

CREATE INDEX IF NOT EXISTS idx_user_library_grants_user ON user_library_grants(user_id);

CREATE INDEX IF NOT EXISTS idx_downloads_file_path ON downloads(file_path);

CREATE INDEX IF NOT EXISTS idx_downloads_provider_source ON downloads(provider, source_id);

CREATE INDEX IF NOT EXISTS idx_local_library_tracks_cover_hash ON local_library_tracks(cover_hash);

CREATE INDEX IF NOT EXISTS idx_image_cache_etag ON image_cache(etag);

CREATE INDEX IF NOT EXISTS idx_image_cache_file_path ON image_cache(file_path);

CREATE INDEX IF NOT EXISTS idx_local_library_tracks_indexed_at ON local_library_tracks(indexed_at);

CREATE INDEX IF NOT EXISTS idx_local_library_tracks_deleted ON local_library_tracks(is_deleted);

CREATE TABLE IF NOT EXISTS storage_refs (
    download_id INTEGER NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
    storage     TEXT NOT NULL,
    ref         TEXT NOT NULL,
    created_at  REAL NOT NULL,
    PRIMARY KEY (download_id, storage)
);

CREATE INDEX IF NOT EXISTS idx_storage_refs_ref ON storage_refs(ref);

-- path is spelled the way downloads.file_path is
CREATE TABLE IF NOT EXISTS track_tags (
    path     TEXT PRIMARY KEY,
    genre    TEXT,
    track_no INTEGER,
    disc_no  INTEGER
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_track_tags_genre ON track_tags(genre);

-- item: a downloads id, an artist name, or artist and album joined by char(31)
CREATE TABLE IF NOT EXISTS user_stars (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT    NOT NULL,
    item       TEXT    NOT NULL,
    starred_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, kind, item)
) WITHOUT ROWID;
"""


# Re-downloading a track must keep its row id: INSERT OR REPLACE deleted the row
# and the ON DELETE CASCADE on track_labels wiped its virtual-folder links.
DOWNLOAD_UPSERT_SQL = """
INSERT INTO downloads
    (user_id, provider, source_id, title, artist, album,
     year, duration, format, file_path, file_size, cover_url, file_hash)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(user_id, provider, source_id) DO UPDATE SET
    title=excluded.title, artist=excluded.artist, album=excluded.album,
    year=excluded.year, duration=excluded.duration, format=excluded.format,
    file_path=excluded.file_path, file_size=excluded.file_size,
    cover_url=excluded.cover_url,
    file_hash=excluded.file_hash, downloaded_at=CURRENT_TIMESTAMP
RETURNING id
"""





async def add_column_if_missing(db: aiosqlite.Connection, table: str, column: str, decl: str) -> None:
    """For plugin migrations: add a column unless the table already has it."""
    cols = [r[1] for r in await (await db.execute(f"PRAGMA table_info({table})")).fetchall()]
    if cols and column not in cols:
        await db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")


async def table_exists(db: aiosqlite.Connection, table: str) -> bool:
    row = await (await db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (table,),
    )).fetchone()
    return row is not None


async def init_db() -> None:
    """Create tables and seed the default admin if ADMIN_PASSWORD is set."""
    db_path = Path(settings.database_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)

    async with aiosqlite.connect(str(db_path)) as db:
        await db.executescript(_SCHEMA)
        await add_column_if_missing(db, "local_library_roots", "auto_scan", "BOOLEAN NOT NULL DEFAULT FALSE")
        await add_column_if_missing(db, "track_labels", "position", "INTEGER")
        # A fresh file starts at the current version; plugins add their own tables.
        if (await (await db.execute("PRAGMA user_version")).fetchone())[0] == 0:
            await db.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
        await db.commit()

    if settings.admin_login and settings.admin_password:
        from auth import hash_password
        async with aiosqlite.connect(str(db_path)) as db:
            row = await (await db.execute("SELECT COUNT(*) FROM users")).fetchone()
            if row and row[0] == 0:
                pwd_hash = hash_password(settings.admin_password)
                await db.execute(
                    "INSERT OR IGNORE INTO users "
                    "(login, display_name, password_hash, is_admin, role) "
                    "VALUES (?, ?, ?, TRUE, 'admin')",
                    (settings.admin_login, settings.admin_login, pwd_hash),
                )
                await db.commit()
                log.info("Created initial admin account: %s", settings.admin_login)


async def get_db() -> AsyncGenerator[aiosqlite.Connection, None]:
    """FastAPI Dependency: active DB connection per request."""
    async with aiosqlite.connect(str(settings.database_path)) as db:
        db.row_factory = aiosqlite.Row
        await db.execute("PRAGMA foreign_keys=ON")
        # User-facing API requests should wait a bit longer while background
        # jobs (e.g. embeddings generation) perform short write bursts.
        await db.execute("PRAGMA busy_timeout=15000")
        yield db


_read_db: aiosqlite.Connection | None = None
_read_db_lock = asyncio.Lock()


async def read_db() -> aiosqlite.Connection:
    """Shared long-lived read-only connection for hot read paths.

    Every aiosqlite.connect spawns a dedicated thread; per-request connections
    put 2-3 thread spawns on each cover request. WAL keeps this reader
    independent of writers, aiosqlite serializes commands through the
    connection's own queue, and query_only guards against accidental writes
    (which would interleave transactions between concurrent tasks).
    """
    global _read_db
    if _read_db is not None:
        return _read_db
    async with _read_db_lock:
        if _read_db is None:
            db = await aiosqlite.connect(str(settings.database_path))
            db.row_factory = aiosqlite.Row
            await db.execute("PRAGMA busy_timeout=15000")
            await db.execute("PRAGMA query_only=ON")
            _read_db = db
    return _read_db


async def close_read_db() -> None:
    global _read_db
    if _read_db is not None:
        try:
            await _read_db.close()
        except Exception:
            pass
        _read_db = None

