import asyncio
import hashlib
import hmac
import logging
from pathlib import Path
from xml.sax.saxutils import escape as _xml_escape, quoteattr as _xml_quoteattr
from typing import Optional, Dict, Any, List
from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse
import aiosqlite
import login_guard
import subsonic_store
from db import get_db
from auth import verify_password
from config import settings
from request_utils import get_client_ip
from routes.stream import _AUDIO_MIMES

log = logging.getLogger("sonaflow.subsonic")
router = APIRouter(prefix="/rest", tags=["subsonic"])

# Protocol version we emulate
SUBSONIC_VERSION = "1.16.1"
SERVER_TYPE = "sonaflow"


def _fmt(v: Any) -> str:
    """XML attribute/text form: schema booleans are lowercase, None is empty."""
    if isinstance(v, bool):
        return "true" if v else "false"
    return "" if v is None else str(v)


class SubsonicResponse:
    """Build responses in XML (default) or JSON."""

    @staticmethod
    def _root(status: str) -> Dict[str, Any]:
        return {
            "status": status,
            "version": SUBSONIC_VERSION,
            "type": SERVER_TYPE,
            "serverVersion": settings.app_version,
            "openSubsonic": True,
        }

    @staticmethod
    def _xml_root(status: str) -> str:
        return (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<subsonic-response xmlns="http://subsonic.org/restapi" status="{status}" '
            f'version="{SUBSONIC_VERSION}" type="{SERVER_TYPE}" '
            f'serverVersion={_xml_quoteattr(settings.app_version)} openSubsonic="true">\n'
        )

    @staticmethod
    def create(data: Dict[str, Any], format: str = "xml") -> Response:
        if format == "json":
            return JSONResponse(content={"subsonic-response": {
                **SubsonicResponse._root("ok"), **SubsonicResponse._strip_attrs(data)
            }})
        xml = SubsonicResponse._xml_root("ok") + SubsonicResponse._dict_to_xml(data) + "</subsonic-response>"
        return Response(content=xml, media_type="application/xml")

    @staticmethod
    def _strip_attrs(v: Any) -> Any:
        """Remove "@" attribute prefixes for JSON output; element text is "value" there."""
        if isinstance(v, dict):
            return {("value" if k == "#text" else k[1:] if k.startswith("@") else k): SubsonicResponse._strip_attrs(x) for k, x in v.items()}
        if isinstance(v, list):
            return [SubsonicResponse._strip_attrs(x) for x in v]
        return v

    @staticmethod
    def _dict_to_xml(data: Dict[str, Any], indent: int = 2) -> str:
        res = ""
        sp = " " * indent
        for k, v in data.items():
            if isinstance(v, dict):
                attrs = " ".join(f"{ak[1:]}={_xml_quoteattr(_fmt(av))}" for ak, av in v.items() if ak.startswith("@"))
                inner = {ik: iv for ik, iv in v.items() if not ik.startswith("@")}
                if "#text" in inner:
                    res += f"{sp}<{k} {attrs}>{_xml_escape(_fmt(inner['#text']))}</{k}>\n"
                elif not inner:
                    res += f"{sp}<{k} {attrs}/>\n"
                else:
                    res += f"{sp}<{k} {attrs}>\n{SubsonicResponse._dict_to_xml(inner, indent + 2)}{sp}</{k}>\n"
            elif isinstance(v, list):
                for item in v:
                    res += SubsonicResponse._dict_to_xml({k: item}, indent)
            else:
                res += f"{sp}<{k}>{_xml_escape(_fmt(v))}</{k}>\n"
        return res

    @staticmethod
    def error(code: int, message: str, format: str = "xml") -> Response:
        if format == "json":
            return JSONResponse(content={"subsonic-response": {
                **SubsonicResponse._root("failed"),
                "error": {"code": code, "message": message},
            }})
        xml = (SubsonicResponse._xml_root("failed")
               + f'  <error code="{int(code)}" message={_xml_quoteattr(str(message))}/>\n'
               + "</subsonic-response>")
        return Response(content=xml, media_type="application/xml")


# ---------- Auth ----------

class SubsonicAuthError(Exception):
    """Raised by the auth dependency; the app-level handler renders it as a Subsonic error."""
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


async def subsonic_auth_error_handler(request: Request, exc: SubsonicAuthError) -> Response:
    return SubsonicResponse.error(exc.code, exc.message, format=request.query_params.get("f", "xml"))


def _same(a: Optional[str], b: Optional[str]) -> bool:
    return bool(a) and bool(b) and hmac.compare_digest(a.encode(), b.encode())


_USER_COLS = "id, login, password_hash, is_admin, role, subsonic_token"

# Clients that send the password repeat it with every cover: bcrypt runs once per password.
_VERIFIED: Dict[int, bytes] = {}


def _password_mark(password: str, password_hash: str) -> bytes:
    return hashlib.sha256(f"{password_hash}\0{password}".encode()).digest()


async def _password_ok(row: Any, password: str) -> bool:
    mark = _password_mark(password, row["password_hash"])
    if hmac.compare_digest(_VERIFIED.get(row["id"], b""), mark):
        return True
    if not await asyncio.to_thread(verify_password, password, row["password_hash"]):
        return False
    _VERIFIED[row["id"]] = mark
    return True


def _begin(ip: str, account: str) -> tuple[str, str]:
    """Counts an attempt apart from the web login: an app with an old password must not lock that one."""
    keys = f"rest:{ip}", f"rest:{account}"
    wait = login_guard.begin(*keys)
    if wait:
        raise SubsonicAuthError(40, f"Too many attempts. Try again in {wait} s.")
    return keys


async def get_subsonic_user(
    request: Request,
    u: Optional[str] = Query(None),
    p: Optional[str] = Query(None),
    t: Optional[str] = Query(None),
    s: Optional[str] = Query(None),
    apiKey: Optional[str] = Query(None),
    db: aiosqlite.Connection = Depends(get_db)
):
    """Subsonic authorization: apiKey (OpenSubsonic), p=password or token, or t+s digest of the token."""
    if apiKey:
        if u or p or t or s:
            raise SubsonicAuthError(43, "Multiple conflicting authentication mechanisms provided")
        attempt = _begin(get_client_ip(request), f"key:{get_client_ip(request)}")
        row = await (await db.execute(
            f"SELECT {_USER_COLS} FROM users WHERE subsonic_token = ?", (apiKey,)
        )).fetchone()
        if not row:
            log.warning("Subsonic auth failed: invalid apiKey")
            raise SubsonicAuthError(44, "Invalid API key")
        login_guard.passed(*attempt)
        return row

    if not u:
        raise SubsonicAuthError(10, "Required parameter is missing")

    row = await (await db.execute(
        f"SELECT {_USER_COLS} FROM users WHERE login = ?", (u,)
    )).fetchone()
    attempt = _begin(get_client_ip(request), u)
    if row:
        token = row["subsonic_token"] or ""
        if p:
            if p.startswith("enc:"):
                try:
                    p = bytes.fromhex(p[4:]).decode()
                except ValueError:
                    pass
            # Cheap token match first; bcrypt only as a fallback and off the event loop
            if _same(p, token) or await _password_ok(row, p):
                login_guard.passed(*attempt)
                return row
        if t and s and token:
            expected = hashlib.md5((token + s).encode()).hexdigest()
            if _same(t, expected):
                login_guard.passed(*attempt)
                return row

    log.warning(f"Subsonic auth failed for user {u}: invalid credentials")
    if t:  # The digest cannot be checked against a password: only its hash is stored
        raise SubsonicAuthError(40, "Wrong login or token. Use the token from your SonaFlow profile, not the password")
    raise SubsonicAuthError(40, "Wrong username or password")


@router.get("/ping.view")
async def ping(f: str = "xml", user: Any = Depends(get_subsonic_user)):
    return SubsonicResponse.create({}, format=f)

@router.get("/getLicense.view")
async def get_license(f: str = "xml", user: Any = Depends(get_subsonic_user)):
    return SubsonicResponse.create({
        "license": {
            "@valid": True,
            "@email": "admin@sonaflow.org",
            "@licenseExpires": "2099-01-01T00:00:00Z"
        }
    }, format=f)

@router.get("/getMusicFolders.view")
async def get_music_folders(f: str = "xml", user: Any = Depends(get_subsonic_user)):
    return SubsonicResponse.create({
        "musicFolders": [
            {"@id": 1, "@name": "Music"}
        ]
    }, format=f)

# ---------- Shared library helpers ----------
# The whole library lives in `downloads` (most rows have user_id = NULL and are
# shared); Subsonic exposes it like the web UI does, filtering 18+ for children.

def _tag(column: str) -> str:
    return f"(SELECT g.{column} FROM track_tags g WHERE g.path = downloads.file_path)"


_SONG_COLS = ("id, title, artist, album, year, duration, format, file_size, cover_url, is_18plus, downloaded_at, file_path, "
              f"{_tag('genre')} AS genre, {_tag('track_no')} AS track_no, {_tag('disc_no')} AS disc_no")
_GENRE_MATCH = " AND EXISTS (SELECT 1 FROM track_tags g WHERE g.path = downloads.file_path AND g.genre = ? COLLATE NOCASE)"
_ALBUM_MATCH = "COALESCE(artist, '') = ? AND COALESCE(album, '') = ?"
_LIKE = "LIKE ? ESCAPE '\\'"

# id -> name lookups so getArtist/getAlbum need no full-library rehash
_ARTIST_BY_ID: Dict[str, str] = {}
_ALBUM_BY_ID: Dict[str, tuple] = {}


def _iso(ts: Any) -> str:
    s = str(ts or "").strip().replace(" ", "T")
    if not s:
        return "2000-01-01T00:00:00Z"
    return s if s.endswith("Z") else s + "Z"


def _like(q: str) -> str:
    esc = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{esc}%"


def _adult_where(user: Any) -> str:
    return " AND COALESCE(is_18plus, 0) = 0" if user["role"] == "children" else ""


async def _vis_where(db: aiosqlite.Connection, user: Any) -> str:
    """Per-user library visibility as a WHERE fragment — same rules the web UI
    applies (admin switches + folder grants). Empty when the user sees it all."""
    from types import SimpleNamespace
    import library_visibility

    vis = await library_visibility.load(db, SimpleNamespace(id=int(user["id"])), with_owners=False)
    if vis.unrestricted:
        return ""
    return " AND " + library_visibility.sql_predicate_downloads(vis, alias="downloads")


async def _scope(db: aiosqlite.Connection, user: Any) -> str:
    """Adult + visibility WHERE fragment, computed once per request."""
    return _adult_where(user) + await _vis_where(db, user)


def _artist_id(name: str) -> str:
    aid = f"art_{hashlib.md5(name.encode()).hexdigest()}"
    _ARTIST_BY_ID[aid] = name
    return aid


def _album_id(artist: Optional[str], album: Optional[str]) -> str:
    artist, album = artist or "", album or ""
    key = (artist + "\x1f" + album).encode()
    aid = f"alb_{hashlib.md5(key).hexdigest()}"
    _ALBUM_BY_ID[aid] = (artist, album)
    return aid


def _content_type(fmt: Optional[str]) -> str:
    return _AUDIO_MIMES.get("." + (fmt or "mp3").lower(), "audio/mpeg")


def _star(entry: Dict[str, Any], stars: subsonic_store.Stars, kind: str, item: str) -> Dict[str, Any]:
    when = stars.get((kind, item))
    if when:
        entry["@starred"] = _iso(when)
    return entry


def _artist_entry(name: str, album_count: int, stars: subsonic_store.Stars) -> Dict[str, Any]:
    aid = _artist_id(name)
    return _star({"@id": aid, "@name": name, "@coverArt": aid, "@albumCount": album_count}, stars, "artist", name)


def _song_entry(t: Any, stars: subsonic_store.Stars, parent: Optional[str] = None) -> Dict[str, Any]:
    entry = {
        "@id": str(t["id"]),
        "@parent": parent or _album_id(t["artist"], t["album"]),
        "@title": t["title"] or "Unknown",
        "@artist": t["artist"] or "Unknown",
        "@album": t["album"] or "",
        "@isDir": False,
        "@type": "music",
        "@duration": t["duration"] or 0,
        "@size": t["file_size"] or 0,
        "@contentType": _content_type(t["format"]),
        "@suffix": t["format"] or "mp3",
        "@coverArt": str(t["id"]),
        # Clients build the album/artist tree from these links
        "@albumId": _album_id(t["artist"], t["album"]),
        "@created": _iso(t["downloaded_at"]),
    }
    if t["artist"]:
        entry["@artistId"] = _artist_id(t["artist"])
    for name, column in (("@year", "year"), ("@genre", "genre"), ("@track", "track_no"), ("@discNumber", "disc_no")):
        if t[column]:
            entry[name] = t[column]
    return _star(entry, stars, "song", str(t["id"]))


_MISSING_LOCAL_ROOT_SQL = """
    FROM local_library_tracks llt
    JOIN local_library_roots lr ON lr.id = llt.root_id
    WHERE lr.is_enabled = TRUE AND lr.path != ? AND llt.is_deleted = 0
      AND NOT EXISTS (SELECT 1 FROM downloads d WHERE d.provider = 'local_root'
                      AND d.source_id = CAST(llt.root_id AS TEXT) || ':' || llt.rel_path)"""
_sync_seen: Optional[tuple] = None


async def _sync_local_root_downloads(db: aiosqlite.Connection) -> None:
    """Backfill downloads rows for freshly indexed root tracks. The web UI does
    this lazily when the library page opens; Subsonic clients may sync first."""
    global _sync_seen
    sig = tuple(await (await db.execute(
        """SELECT (SELECT COUNT(*) FROM local_library_tracks WHERE is_deleted = 0),
                  (SELECT MAX(indexed_at) FROM local_library_tracks),
                  (SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) FROM local_library_roots WHERE is_enabled = TRUE)"""
    )).fetchone())
    if sig == _sync_seen:
        return
    downloads_root = str(settings.downloads_dir.resolve())
    missing = await (await db.execute(
        f"SELECT EXISTS (SELECT 1 {_MISSING_LOCAL_ROOT_SQL})", (downloads_root,)
    )).fetchone()
    if missing[0]:
        await db.execute(
            f"""INSERT INTO downloads (user_id, provider, source_id, title, artist, album,
                 year, duration, format, file_path, file_size, cover_url, is_18plus)
               SELECT NULL, 'local_root',
                 CAST(llt.root_id AS TEXT) || ':' || llt.rel_path,
                 llt.title, llt.artist, llt.album, llt.year, llt.duration, llt.ext,
                 'local-root:' || CAST(llt.root_id AS TEXT) || ':' || llt.rel_path,
                 llt.size, llt.ext_cover_url, 0
               {_MISSING_LOCAL_ROOT_SQL}""",
            (downloads_root,)
        )
        await db.commit()
        log.info("Subsonic: backfilled local root tracks into downloads")
    _sync_seen = sig


async def _artist_rows(db: aiosqlite.Connection, scope: str):
    return await (await db.execute(
        "SELECT artist, COUNT(DISTINCT COALESCE(album, '')) AS album_count "
        "FROM downloads WHERE artist IS NOT NULL AND TRIM(artist) != ''" + scope +
        " GROUP BY artist ORDER BY artist COLLATE NOCASE"
    )).fetchall()


async def _resolve_artist(db: aiosqlite.Connection, scope: str, artist_id: str) -> Optional[str]:
    name = _ARTIST_BY_ID.get(artist_id)
    if name is None:
        # Cold cache: the listing repopulates it
        for r in await _artist_rows(db, scope):
            if _artist_id(r["artist"]) == artist_id:
                return r["artist"]
        return None
    hit = await (await db.execute(
        "SELECT 1 FROM downloads WHERE artist = ?" + scope + " LIMIT 1", (name,)
    )).fetchone()
    return name if hit else None


async def _resolve_album(db: aiosqlite.Connection, scope: str, album_id: str) -> Optional[tuple]:
    pair = _ALBUM_BY_ID.get(album_id)
    if pair is None:
        rows = await (await db.execute(
            "SELECT DISTINCT COALESCE(artist, '') AS artist, COALESCE(album, '') AS album "
            "FROM downloads WHERE title IS NOT NULL" + scope
        )).fetchall()
        for r in rows:
            if _album_id(r["artist"], r["album"]) == album_id:
                return (r["artist"], r["album"])
        return None
    hit = await (await db.execute(
        f"SELECT 1 FROM downloads WHERE {_ALBUM_MATCH}" + scope + " LIMIT 1", pair
    )).fetchone()
    return pair if hit else None


async def _album_songs(db: aiosqlite.Connection, scope: str, pair: tuple):
    # Files without a track number keep the order of their names
    return await (await db.execute(
        f"SELECT {_SONG_COLS} FROM downloads WHERE {_ALBUM_MATCH}" + scope +
        " ORDER BY COALESCE(disc_no, 1), track_no IS NULL, track_no, file_path COLLATE NOCASE, title COLLATE NOCASE",
        pair
    )).fetchall()


async def _album_rows_for_artist(db: aiosqlite.Connection, scope: str, artist: str):
    return await (await db.execute(
        "SELECT COALESCE(album, '') AS album, COUNT(*) AS song_count, SUM(COALESCE(duration, 0)) AS total_duration, "
        "MAX(year) AS year, MAX(downloaded_at) AS created "
        "FROM downloads WHERE artist = ?" + scope +
        " GROUP BY COALESCE(album, '') ORDER BY album COLLATE NOCASE",
        (artist,)
    )).fetchall()


def _album_entry(artist: str, r: Any, stars: subsonic_store.Stars) -> Dict[str, Any]:
    albid = _album_id(artist, r["album"])
    entry = {
        "@id": albid,
        "@name": r["album"] or "Unknown Album",
        "@artist": artist or "Unknown",
        "@artistId": _artist_id(artist) if artist else "",
        "@coverArt": albid,
        "@songCount": r["song_count"],
        "@duration": r["total_duration"] or 0,
        # "created" is required by the AlbumID3 schema; clients drop albums without it
        "@created": _iso(r["created"]),
    }
    if r["year"]:
        entry["@year"] = r["year"]
    return _star(entry, stars, "album", artist + subsonic_store.ALBUM_SEP + r["album"])


async def _album_groups(db: aiosqlite.Connection, where: str, params: tuple, order: str, limit: int, offset: int):
    return await (await db.execute(
        "SELECT COALESCE(artist, '') AS artist, COALESCE(album, '') AS album, COUNT(*) AS song_count, "
        "SUM(COALESCE(duration, 0)) AS total_duration, MAX(year) AS year, MAX(downloaded_at) AS created "
        f"FROM downloads WHERE {where} GROUP BY COALESCE(artist, ''), COALESCE(album, '') "
        f"ORDER BY {order} LIMIT ? OFFSET ?",
        (*params, limit, offset)
    )).fetchall()


@router.get("/getIndexes.view")
async def get_indexes(f: str = "xml", musicFolderId: Optional[int] = None, user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    await _sync_local_root_downloads(db)
    scope = await _scope(db, user)

    indexes: Dict[str, list] = {}
    for r in await _artist_rows(db, scope):
        artist = r["artist"]
        letter = artist[0].upper()
        if not letter.isalpha(): letter = "#"
        indexes.setdefault(letter, []).append({
            "@id": _artist_id(artist),
            "@name": artist
        })

    result = [{"@name": letter, "artist": indexes[letter]} for letter in sorted(indexes.keys())]
    return SubsonicResponse.create({"indexes": {"@lastModified": 0, "index": result}}, format=f)

@router.get("/getArtists.view")
async def get_artists(f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    await _sync_local_root_downloads(db)
    scope = await _scope(db, user)

    stars = await subsonic_store.stars(db, user["id"])
    artists = [_artist_entry(r["artist"], r["album_count"], stars) for r in await _artist_rows(db, scope)]

    return SubsonicResponse.create({"artists": {"index": [{"@name": "All", "artist": artists}]}}, format=f)

@router.get("/getArtist.view")
async def get_artist(id: str, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    scope = await _scope(db, user)
    artist = await _resolve_artist(db, scope, id)
    if artist is None:
        return SubsonicResponse.error(70, "Artist not found", format=f)

    stars = await subsonic_store.stars(db, user["id"])
    albums = [_album_entry(artist, r, stars) for r in await _album_rows_for_artist(db, scope, artist)]
    return SubsonicResponse.create({"artist": {**_artist_entry(artist, len(albums), stars), "album": albums}}, format=f)

@router.get("/getAlbum.view")
async def get_album(id: str, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    scope = await _scope(db, user)
    pair = await _resolve_album(db, scope, id)
    if pair is None:
        return SubsonicResponse.error(70, "Album not found", format=f)

    rows = await _album_songs(db, scope, pair)
    stars = await subsonic_store.stars(db, user["id"])
    entry = _album_entry(pair[0], {
        "album": pair[1], "song_count": len(rows), "total_duration": sum(t["duration"] or 0 for t in rows),
        "year": max((t["year"] or 0 for t in rows), default=0),
        "created": max((t["downloaded_at"] or "" for t in rows), default=""),
    }, stars)
    genre = next((t["genre"] for t in rows if t["genre"]), None)
    if genre:
        entry["@genre"] = genre
    entry["song"] = [_song_entry(t, stars, parent=id) for t in rows]
    return SubsonicResponse.create({"album": entry}, format=f)


async def _track_row(db: aiosqlite.Connection, scope: str, id: str):
    try:
        track_id = int(id)
    except (TypeError, ValueError):
        return None
    return await (await db.execute(
        f"SELECT {_SONG_COLS} FROM downloads WHERE id = ?" + scope,
        (track_id,)
    )).fetchone()


async def _resolve_track_file(db: aiosqlite.Connection, file_path: str) -> Optional[Path]:
    import local_library
    if file_path.startswith("local-root:"):
        root_id, _, rel = file_path[len("local-root:"):].partition(":")
        root = await (await db.execute(
            "SELECT path FROM local_library_roots WHERE id = ?", (root_id,)
        )).fetchone()
        if not root:
            return None
        return local_library.robust_resolve(Path(root["path"]).resolve(), rel)
    return local_library.robust_resolve(settings.downloads_dir.resolve(), file_path)


@router.get("/stream.view")
async def stream(id: str, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    row = await _track_row(db, await _scope(db, user), id)
    if not row or not row["file_path"]:
        return SubsonicResponse.error(70, "Track not found", format=f)

    target = await _resolve_track_file(db, row["file_path"])
    if not target:
        return SubsonicResponse.error(70, "File not found", format=f)

    mime = _AUDIO_MIMES.get(target.suffix.lower(), "audio/mpeg")
    return FileResponse(target, media_type=mime, headers={"Accept-Ranges": "bytes"})

@router.get("/download.view")
async def download(id: str, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    return await stream(id=id, f=f, user=user, db=db)

def _cover_variant(size: Optional[int]) -> str:
    """The smallest stored picture that is not blurry at this size; no size asks for the original."""
    import image_cache
    for name in ("thumb", "medium"):
        if size and 0 < size <= image_cache.COVER_VARIANTS[name]["max_side"]:
            return name
    return "source"


@router.get("/getCoverArt.view")
async def get_cover_art(id: str, size: Optional[int] = None, user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    scope = await _scope(db, user)
    # Album cover: use any track of the album that has cover metadata
    if id.startswith("alb_"):
        pair = await _resolve_album(db, scope, id)
        if not pair:
            return Response(status_code=404)
        row = await (await db.execute(
            f"SELECT {_SONG_COLS} FROM downloads WHERE {_ALBUM_MATCH}" + scope +
            " ORDER BY cover_url IS NULL LIMIT 1",
            pair
        )).fetchone()
    elif id.startswith("art_"):
        # No artist photos: the artist's latest album stands in
        row = await (await db.execute(
            f"SELECT {_SONG_COLS} FROM downloads WHERE artist = ?" + scope +
            " ORDER BY cover_url IS NULL, year DESC, id LIMIT 1",
            (await _resolve_artist(db, scope, id),)
        )).fetchone()
    else:
        row = await _track_row(db, scope, id)
    if not row:
        return Response(status_code=404)

    import image_cache
    variant = _cover_variant(size)
    img = None
    if row["cover_url"]:
        try:
            img = await image_cache.get_external_cover(row["cover_url"], variant=variant)
        except Exception as e:
            log.debug(f"Subsonic cover fetch failed for {row['cover_url']}: {e}")
    # Embedded/sidecar art from the local file
    if not img and row["file_path"]:
        try:
            fp = row["file_path"]
            if fp.startswith("local-root:"):
                root_id, _, rel = fp[len("local-root:"):].partition(":")
                img = await image_cache.get_local_root_cover(int(root_id), rel, variant=variant)
            else:
                img = await image_cache.get_local_cover(fp, variant=variant)
        except Exception as e:
            log.debug(f"Subsonic local cover failed for {row['file_path']}: {e}")
    if not img and row["artist"] and row["title"] and not id.startswith("alb_"):
        try:
            img = await image_cache.get_meta_cover(row["artist"], row["title"], variant=variant)
        except Exception as e:
            log.debug(f"Subsonic meta cover failed: {e}")
    if not img:
        return Response(status_code=404)
    return FileResponse(img.path, media_type=img.mime)

@router.get("/getSong.view")
async def get_song(id: str, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    row = await _track_row(db, await _scope(db, user), id)
    if not row:
        return SubsonicResponse.error(70, "Track not found", format=f)
    return SubsonicResponse.create({"song": _song_entry(row, await subsonic_store.stars(db, user["id"]))}, format=f)

@router.get("/getMusicDirectory.view")
async def get_music_directory(id: str, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    scope = await _scope(db, user)

    # 1. Root -> list of artists
    if id == "1":
        children = [{
            "@id": _artist_id(r["artist"]),
            "@parent": "1",
            "@title": r["artist"],
            "@isDir": True
        } for r in await _artist_rows(db, scope)]
        return SubsonicResponse.create({"directory": {"@id": "1", "@name": "Music", "child": children}}, format=f)

    # 2. Artist -> albums
    if id.startswith("art_"):
        artist = await _resolve_artist(db, scope, id)
        if artist is None:
            return SubsonicResponse.error(70, "Artist not found", format=f)
        children = []
        for r in await _album_rows_for_artist(db, scope, artist):
            albid = _album_id(artist, r["album"])
            children.append({
                "@id": albid,
                "@parent": id,
                "@title": r["album"] or "Unknown Album",
                "@artist": artist,
                "@isDir": True,
                "@coverArt": albid
            })
        return SubsonicResponse.create({"directory": {"@id": id, "@name": artist, "child": children}}, format=f)

    # 3. Album -> tracks
    if id.startswith("alb_"):
        pair = await _resolve_album(db, scope, id)
        if pair is None:
            return SubsonicResponse.error(70, "Album not found", format=f)
        stars = await subsonic_store.stars(db, user["id"])
        children = [_song_entry(t, stars, parent=id) for t in await _album_songs(db, scope, pair)]
        return SubsonicResponse.create({"directory": {"@id": id, "@name": pair[1] or "Unknown Album", "child": children}}, format=f)

    return SubsonicResponse.error(70, "Resource not found", format=f)


_ALBUM_LIST_ORDER = {
    "newest": "MAX(downloaded_at) DESC",
    "recent": "MAX(downloaded_at) DESC",
    "frequent": "COUNT(*) DESC",
    "random": "RANDOM()",
    "alphabeticalByArtist": "artist COLLATE NOCASE, album COLLATE NOCASE",
}


@router.get("/getAlbumList2.view")
async def get_album_list2(type: str = "alphabeticalByName", size: int = 10, offset: int = 0,
                          fromYear: Optional[int] = None, toYear: Optional[int] = None, genre: str = "",
                          f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    await _sync_local_root_downloads(db)
    scope = await _scope(db, user)

    stars = await subsonic_store.stars(db, user["id"])
    size, offset = min(max(size, 1), 500), max(offset, 0)

    if type == "starred":
        albums = (await _starred(db, scope, stars))["album"][offset:offset + size]
        return SubsonicResponse.create({"albumList2": {"album": albums}}, format=f)
    # No ratings: an empty list beats pretending the whole library qualifies
    if type == "highest":
        return SubsonicResponse.create({"albumList2": {"album": []}}, format=f)

    where, params = "", []
    order = _ALBUM_LIST_ORDER.get(type, "album COLLATE NOCASE")
    if type == "byGenre":
        where, params = _GENRE_MATCH, [genre]
    elif type == "byYear":
        if fromYear is None or toYear is None:
            return SubsonicResponse.error(10, "Required parameter is missing: fromYear, toYear", format=f)
        where = " AND year BETWEEN ? AND ?"
        params = [min(fromYear, toYear), max(fromYear, toYear)]
        order = "year DESC" if fromYear > toYear else "year ASC"

    rows = await _album_groups(db, "title IS NOT NULL" + scope + where, tuple(params), order, size, offset)
    return SubsonicResponse.create({"albumList2": {"album": [_album_entry(r["artist"], r, stars) for r in rows]}}, format=f)

@router.get("/getAlbumList.view")
async def get_album_list(type: str = "alphabeticalByName", size: int = 10, offset: int = 0,
                         fromYear: Optional[int] = None, toYear: Optional[int] = None, genre: str = "",
                         f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    return await get_album_list2(type=type, size=size, offset=offset, fromYear=fromYear, toYear=toYear, genre=genre, f=f, user=user, db=db)

@router.get("/getRandomSongs.view")
async def get_random_songs(size: int = 10, genre: str = "", fromYear: Optional[int] = None, toYear: Optional[int] = None,
                           f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    where, params = "", []
    for clause, value in ((_GENRE_MATCH, genre or None), (" AND year >= ?", fromYear), (" AND year <= ?", toYear)):
        if value is not None:
            where += clause
            params.append(value)
    rows = await (await db.execute(
        f"SELECT {_SONG_COLS} FROM downloads WHERE title IS NOT NULL" + await _scope(db, user) + where +
        " ORDER BY RANDOM() LIMIT ?",
        (*params, min(max(size, 1), 500))
    )).fetchall()
    stars = await subsonic_store.stars(db, user["id"])
    return SubsonicResponse.create({"randomSongs": {"song": [_song_entry(t, stars) for t in rows]}}, format=f)

@router.get("/search3.view")
async def search3(query: str = "", artistCount: int = 20, artistOffset: int = 0, albumCount: int = 20, albumOffset: int = 0, songCount: int = 50, songOffset: int = 0, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    await _sync_local_root_downloads(db)
    scope = await _scope(db, user)

    # Clients send query="" (or a quoted empty string) to fetch the whole library
    # page by page; offsets must be honored or pagination never terminates
    q = _like(query.strip('"').strip())

    artist_rows = await (await db.execute(
        "SELECT artist, COUNT(DISTINCT COALESCE(album, '')) AS album_count FROM downloads "
        f"WHERE artist IS NOT NULL AND TRIM(artist) != '' AND artist {_LIKE}" + scope +
        " GROUP BY artist ORDER BY artist COLLATE NOCASE LIMIT ? OFFSET ?",
        (q, min(max(artistCount, 0), 500), max(artistOffset, 0))
    )).fetchall()
    album_rows = await _album_groups(
        db, f"album IS NOT NULL AND (album {_LIKE} OR artist {_LIKE})" + scope, (q, q),
        "album COLLATE NOCASE", min(max(albumCount, 0), 500), max(albumOffset, 0))
    song_rows = await (await db.execute(
        f"SELECT {_SONG_COLS} FROM downloads WHERE title IS NOT NULL "
        f"AND (title {_LIKE} OR artist {_LIKE} OR album {_LIKE})" + scope +
        " ORDER BY id LIMIT ? OFFSET ?",
        (q, q, q, min(max(songCount, 0), 500), max(songOffset, 0))
    )).fetchall()

    stars = await subsonic_store.stars(db, user["id"])
    return SubsonicResponse.create({"searchResult3": {
        "artist": [_artist_entry(r["artist"], r["album_count"], stars) for r in artist_rows],
        "album": [_album_entry(r["artist"], r, stars) for r in album_rows],
        "song": [_song_entry(t, stars) for t in song_rows]
    }}, format=f)

@router.get("/search2.view")
async def search2(query: str = "", f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    return await search3(query=query, f=f, user=user, db=db)

# ---------- Favourites ----------

async def _starred(db: aiosqlite.Connection, scope: str, stars: subsonic_store.Stars) -> Dict[str, list]:
    """Everything starred that the user still sees, the newest star first."""
    out: Dict[str, list] = {"artist": [], "album": [], "song": []}
    for (kind, item), _ in sorted(stars.items(), key=lambda s: s[1], reverse=True):
        if kind == "song":
            row = await _track_row(db, scope, item)
            entry = _song_entry(row, stars) if row else None
        elif kind == "album":
            pair = tuple(item.split(subsonic_store.ALBUM_SEP, 1))
            rows = await _album_groups(db, _ALBUM_MATCH + scope, pair, "album", 1, 0)
            entry = _album_entry(pair[0], rows[0], stars) if rows else None
        else:
            albums = await _album_rows_for_artist(db, scope, item)
            entry = _artist_entry(item, len(albums), stars) if albums else None
        if entry:
            out[kind].append(entry)
    return out


@router.get("/getStarred.view")
async def get_starred(f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    found = await _starred(db, await _scope(db, user), await subsonic_store.stars(db, user["id"]))
    return SubsonicResponse.create({"starred": found}, format=f)

@router.get("/getStarred2.view")
async def get_starred2(f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    found = await _starred(db, await _scope(db, user), await subsonic_store.stars(db, user["id"]))
    return SubsonicResponse.create({"starred2": found}, format=f)


async def _set_stars(db: aiosqlite.Connection, user: Any, ids: List[str], on: bool, f: str) -> Response:
    """Older clients send albums and artists in id as well, so the prefix decides."""
    scope = await _scope(db, user)
    items = []
    for one in ids:
        if one.startswith("art_"):
            name = await _resolve_artist(db, scope, one)
            item = ("artist", name) if name else None
        elif one.startswith("alb_"):
            pair = await _resolve_album(db, scope, one)
            item = ("album", subsonic_store.ALBUM_SEP.join(pair)) if pair else None
        else:
            item = ("song", str(int(one))) if await _track_row(db, scope, one) else None
        if item is None:
            return SubsonicResponse.error(70, "Not found", format=f)
        items.append(item)
    if not items:
        return SubsonicResponse.error(10, "Required parameter is missing: id, albumId or artistId", format=f)
    await subsonic_store.set_stars(db, user["id"], items, on)
    return SubsonicResponse.create({}, format=f)

@router.get("/star.view")
async def star(id: List[str] = Query([]), albumId: List[str] = Query([]), artistId: List[str] = Query([]), f: str = "xml",
               user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    return await _set_stars(db, user, id + albumId + artistId, True, f)

@router.get("/unstar.view")
async def unstar(id: List[str] = Query([]), albumId: List[str] = Query([]), artistId: List[str] = Query([]), f: str = "xml",
                 user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    return await _set_stars(db, user, id + albumId + artistId, False, f)


# ---------- Playlists ----------

async def _playlist_songs(db: aiosqlite.Connection, scope: str, playlist_id: int):
    return await (await db.execute(
        f"SELECT {_SONG_COLS} FROM downloads JOIN track_labels tl ON tl.download_id = downloads.id "
        "WHERE tl.label_id = ?" + scope + " ORDER BY tl.position IS NULL, tl.position, tl.assigned_at, downloads.id",
        (playlist_id,)
    )).fetchall()


def _playlist_entry(p: Any, rows: Any, user: Any) -> Dict[str, Any]:
    entry = {
        "@id": str(p["id"]),
        "@name": p["name"],
        "@owner": user["login"],
        "@public": False,
        "@songCount": len(rows),
        "@duration": sum(t["duration"] or 0 for t in rows),
        "@created": _iso(p["created_at"]),
        "@changed": _iso(p["created_at"]),
    }
    if rows:
        entry["@coverArt"] = str(rows[0]["id"])
    return entry


async def _playlist_response(db: aiosqlite.Connection, user: Any, playlist_id: Any, f: str) -> Response:
    p = await subsonic_store.playlist(db, user["id"], playlist_id)
    if not p:
        return SubsonicResponse.error(70, "Playlist not found", format=f)
    rows = await _playlist_songs(db, await _scope(db, user), p["id"])
    stars = await subsonic_store.stars(db, user["id"])
    entry = {**_playlist_entry(p, rows, user), "entry": [_song_entry(t, stars) for t in rows]}
    return SubsonicResponse.create({"playlist": entry}, format=f)


async def _visible_tracks(db: aiosqlite.Connection, scope: str, ids: List[str]) -> List[int]:
    return [row["id"] for one in dict.fromkeys(ids) if (row := await _track_row(db, scope, one))]


@router.get("/getPlaylists.view")
async def get_playlists(f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    scope = await _scope(db, user)
    found = [_playlist_entry(p, await _playlist_songs(db, scope, p["id"]), user)
             for p in await subsonic_store.playlists(db, user["id"])]
    return SubsonicResponse.create({"playlists": {"playlist": found}}, format=f)

@router.get("/getPlaylist.view")
async def get_playlist(id: str, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    return await _playlist_response(db, user, id, f)

@router.get("/createPlaylist.view")
async def create_playlist(name: str = "", playlistId: str = "", songId: List[str] = Query([]), f: str = "xml",
                          user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    """With playlistId: the list becomes exactly these songs."""
    tracks = await _visible_tracks(db, await _scope(db, user), songId)
    name = name.strip()
    if playlistId:
        p = await subsonic_store.playlist(db, user["id"], playlistId)
        if not p:
            return SubsonicResponse.error(70, "Playlist not found", format=f)
        if name:
            await subsonic_store.rename(db, user["id"], p["id"], name)
        await subsonic_store.replace(db, p["id"], tracks)
        return await _playlist_response(db, user, p["id"], f)
    if not name:
        return SubsonicResponse.error(10, "Required parameter is missing: name", format=f)
    return await _playlist_response(db, user, await subsonic_store.create(db, user["id"], name, tracks), f)

@router.get("/updatePlaylist.view")
async def update_playlist(playlistId: str, name: str = "", songIdToAdd: List[str] = Query([]),
                          songIndexToRemove: List[int] = Query([]), f: str = "xml",
                          user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    p = await subsonic_store.playlist(db, user["id"], playlistId)
    if not p:
        return SubsonicResponse.error(70, "Playlist not found", format=f)
    scope = await _scope(db, user)
    if name.strip():
        await subsonic_store.rename(db, user["id"], p["id"], name.strip())
    remove = []
    if songIndexToRemove:
        shown = await _playlist_songs(db, scope, p["id"])
        remove = [shown[i]["id"] for i in songIndexToRemove if 0 <= i < len(shown)]
    await subsonic_store.change(db, p["id"], await _visible_tracks(db, scope, songIdToAdd), remove)
    return SubsonicResponse.create({}, format=f)

@router.get("/deletePlaylist.view")
async def delete_playlist(id: str, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    p = await subsonic_store.playlist(db, user["id"], id)
    if not p:
        return SubsonicResponse.error(70, "Playlist not found", format=f)
    await subsonic_store.delete(db, p["id"])
    return SubsonicResponse.create({}, format=f)


# ---------- Genres ----------

@router.get("/getGenres.view")
async def get_genres(f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    rows = await (await db.execute(
        "SELECT g.genre, COUNT(*) AS songs, COUNT(DISTINCT COALESCE(artist, '') || char(31) || COALESCE(album, '')) AS albums "
        "FROM downloads JOIN track_tags g ON g.path = downloads.file_path "
        "WHERE title IS NOT NULL AND g.genre IS NOT NULL" + await _scope(db, user) +
        " GROUP BY g.genre COLLATE NOCASE ORDER BY g.genre COLLATE NOCASE"
    )).fetchall()
    return SubsonicResponse.create({"genres": {"genre": [
        {"@songCount": r["songs"], "@albumCount": r["albums"], "#text": r["genre"]} for r in rows
    ]}}, format=f)

@router.get("/getSongsByGenre.view")
async def get_songs_by_genre(genre: str, count: int = 10, offset: int = 0, f: str = "xml",
                             user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    rows = await (await db.execute(
        f"SELECT {_SONG_COLS} FROM downloads WHERE title IS NOT NULL" + await _scope(db, user) + _GENRE_MATCH +
        " ORDER BY id LIMIT ? OFFSET ?",
        (genre, min(max(count, 1), 500), max(offset, 0))
    )).fetchall()
    stars = await subsonic_store.stars(db, user["id"])
    return SubsonicResponse.create({"songsByGenre": {"song": [_song_entry(t, stars) for t in rows]}}, format=f)


def _user_entry(row: Any) -> Dict[str, Any]:
    return {
        "@username": row["login"],
        "@scrobblingEnabled": False,
        "@adminRole": bool(row["is_admin"]),
        "@settingsRole": False,
        "@downloadRole": True,
        "@uploadRole": False,
        "@playlistRole": True,
        "@coverArtRole": False,
        "@commentRole": False,
        "@podcastRole": False,
        "@streamRole": True,
        "@jukeboxRole": False,
        "@shareRole": False,
        "@videoConversionRole": False,
        "folder": [1],
    }


@router.get("/getUser.view")
async def get_user(username: Optional[str] = None, f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    row = user
    if username and username != user["login"]:
        if not user["is_admin"]:
            return SubsonicResponse.error(50, "User is not authorized for the given operation", format=f)
        row = await (await db.execute(f"SELECT {_USER_COLS} FROM users WHERE login = ?", (username,))).fetchone()
        if not row:
            return SubsonicResponse.error(70, "User not found", format=f)
    return SubsonicResponse.create({"user": _user_entry(row)}, format=f)

@router.get("/getUsers.view")
async def get_users(f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    if not user["is_admin"]:
        return SubsonicResponse.error(50, "User is not authorized for the given operation", format=f)
    rows = await (await db.execute(f"SELECT {_USER_COLS} FROM users ORDER BY login")).fetchall()
    return SubsonicResponse.create({"users": {"user": [_user_entry(r) for r in rows]}}, format=f)

@router.get("/getScanStatus.view")
@router.get("/startScan.view")
async def get_scan_status(f: str = "xml", user: Any = Depends(get_subsonic_user), db: aiosqlite.Connection = Depends(get_db)):
    # Scanning belongs to the web UI; report the library size so clients stop polling
    n = await (await db.execute(
        "SELECT COUNT(*) FROM downloads WHERE title IS NOT NULL" + await _scope(db, user)
    )).fetchone()
    return SubsonicResponse.create({"scanStatus": {"@scanning": False, "@count": n[0]}}, format=f)


@router.get("/getOpenSubsonicExtensions.view")
async def get_open_subsonic_extensions(f: str = "xml"):
    # Public per OpenSubsonic spec: clients probe it before authenticating
    return SubsonicResponse.create({"openSubsonicExtensions": [
        {"@name": "apiKeyAuthentication", "versions": [1]},
        {"@name": "formPost", "versions": [1]},
    ]}, format=f)


# Read-only methods with nothing behind them yet: an empty, well-formed element
_EMPTY_STUBS = {
    "getArtistInfo": "artistInfo", "getArtistInfo2": "artistInfo2",
    "getAlbumInfo": "albumInfo", "getAlbumInfo2": "albumInfo",
    "getTopSongs": "topSongs", "getSimilarSongs": "similarSongs", "getSimilarSongs2": "similarSongs2",
    "getNowPlaying": "nowPlaying", "getBookmarks": "bookmarks",
    "getInternetRadioStations": "internetRadioStations",
    "getPodcasts": "podcasts", "getNewestPodcasts": "newestPodcasts",
    "getLyrics": "lyrics",
    "getShares": "shares", "getVideos": "videos", "getChatMessages": "chatMessages",
}
# Accepted and ignored: nothing to persist them into
_OK_STUBS = {"scrobble", "savePlayQueue", "getPlayQueue"}


async def unknown_method(method: str, f: str = "xml", user: Any = Depends(get_subsonic_user)):
    name = method.removesuffix(".view")
    if name in _EMPTY_STUBS:
        return SubsonicResponse.create({_EMPTY_STUBS[name]: {}}, format=f)
    if name in _OK_STUBS:
        return SubsonicResponse.create({}, format=f)
    return SubsonicResponse.error(0, f"Method not implemented: {name}", format=f)


class SubsonicFormPostMiddleware:
    """Rewrite POST form bodies on /rest/* into GET query params (formPost extension).
    Clients like Symfonium send credentials via POST to keep them out of URLs/logs."""
    # Credentials plus a few query params: anything bigger is not a form post.
    MAX_BODY_BYTES = 1024 * 1024

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["method"] == "POST" and scope["path"].startswith("/rest/"):
            body = b""
            while True:
                msg = await receive()
                body += msg.get("body", b"")
                if len(body) > self.MAX_BODY_BYTES:
                    await send({"type": "http.response.start", "status": 413,
                                "headers": [(b"content-type", b"text/plain")]})
                    await send({"type": "http.response.body", "body": b"form body too large"})
                    return
                if not msg.get("more_body"):
                    break
            qs = scope["query_string"]
            if body:
                qs = qs + b"&" + body if qs else body
            scope = dict(scope, method="GET", query_string=qs)

            async def _receive():
                return {"type": "http.request", "body": b"", "more_body": False}
            return await self.app(scope, _receive, send)
        return await self.app(scope, receive, send)


# Most clients omit the ".view" suffix — register suffix-less aliases
for _r in list(router.routes):
    if _r.path.endswith(".view"):
        router.add_api_route(_r.path.removeprefix("/rest").removesuffix(".view"),
                             _r.endpoint, methods=list(_r.methods))

# Anything else under /rest/ answers in Subsonic form, never with a framework 404.
# Registered last: Starlette matches routes in order.
router.add_api_route("/{method}", unknown_method, methods=["GET"])

# Some clients probe media URLs with HEAD before streaming
for _r in router.routes:
    _r.methods.add("HEAD")
