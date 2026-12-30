"""Subsonic login and playback over the real routes, a real temp DB and a real file.

Run: .venv/Scripts/python.exe -B scripts/test_subsonic.py
"""
from __future__ import annotations

import asyncio
import hashlib
from contextlib import ExitStack
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))

import aiosqlite
from fastapi import FastAPI
from fastapi.testclient import TestClient

import auth
import db as db_module
import login_guard
import track_tags
from config import settings
from routes import subsonic

MP3 = b"ID3" + bytes(range(256)) * 8


class SubsonicTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        base = Path(self.stack.enter_context(tempfile.TemporaryDirectory(ignore_cleanup_errors=True))).resolve()
        for name, value in {"database_path": base / "t.db", "downloads_dir": base / "dl",
                            "cache_dir": base / "cache", "admin_login": "", "admin_password": ""}.items():
            self.stack.enter_context(patch.object(settings, name, value))
        (base / "dl").mkdir()
        (base / "dl" / "a.mp3").write_bytes(MP3)
        asyncio.run(self.seed())
        login_guard._tries.clear()
        subsonic._VERIFIED.clear()
        app = FastAPI()
        app.add_middleware(subsonic.SubsonicFormPostMiddleware)
        app.add_exception_handler(subsonic.SubsonicAuthError, subsonic.subsonic_auth_error_handler)
        app.include_router(subsonic.router)
        self.http = self.stack.enter_context(TestClient(app))
        self.stack.callback(lambda: self.http.portal.call(db_module.close_read_db))

    async def seed(self):
        await db_module.init_db()
        async with aiosqlite.connect(str(settings.database_path)) as conn:
            await conn.execute(
                "INSERT INTO users (id, login, display_name, password_hash, is_admin, role, subsonic_token) "
                "VALUES (1, 'anna', 'Anna', ?, 1, 'admin', 'tok-anna')", (auth.hash_password("right"),))
            await conn.execute(
                "INSERT INTO downloads (id, provider, source_id, title, artist, album, format, file_path) "
                "VALUES (7, 'local', 'a', 'Song', 'Band', 'Album', 'mp3', 'a.mp3'), "
                "(8, 'local', 'b', 'Opener', 'Band', 'Album', 'mp3', 'z.mp3'), "
                "(9, 'local', 'c', 'Other', 'Trio', 'Live', 'mp3', 'c.mp3')")
            await conn.execute(
                "INSERT INTO users (id, login, display_name, password_hash, is_admin, role, subsonic_token) "
                "VALUES (2, 'ben', 'Ben', 'x', 0, 'user', 'tok-ben')")
            await track_tags.save(conn, [
                ("a.mp3", track_tags.from_row({"genre": "(17)Rock", "track": "2/9", "disc": "1"})),
                ("z.mp3", track_tags.from_row({"genre": "rock; Pop", "track": "1"})),
                ("c.mp3", track_tags.from_row({}))])
            await conn.commit()

    def call(self, method: str, **params) -> dict:
        res = self.http.get(f"/rest/{method}", params={"f": "json", **params})
        return res.json()["subsonic-response"]

    def test_every_way_to_sign_in(self):
        digest = hashlib.md5(b"tok-annasalt").hexdigest()
        for way in ({"u": "anna", "p": "right"}, {"u": "anna", "p": "enc:" + b"right".hex()},
                    {"u": "anna", "p": "tok-anna"}, {"u": "anna", "t": digest, "s": "salt"}, {"apiKey": "tok-anna"}):
            self.assertEqual(self.call("ping", **way)["status"], "ok", way)
        self.assertEqual(login_guard._tries, {})

    def test_a_password_sent_as_a_digest_is_answered_with_the_way_in(self):
        for login in ("anna", "nobody"):
            digest = hashlib.md5(b"rightsalt").hexdigest()
            error = self.call("ping", u=login, t=digest, s="salt")["error"]
            self.assertEqual(error["code"], 40)
            self.assertIn("token from your SonaFlow profile", error["message"])

    def test_cover_size_follows_the_request(self):
        sizes = {None: "source", 0: "source", 64: "thumb", 192: "thumb", 300: "medium", 640: "medium", 1000: "source"}
        self.assertEqual({s: subsonic._cover_variant(s) for s in sizes}, sizes)

    def test_browse_and_play(self):
        me = {"apiKey": "tok-anna"}
        found = self.call("search3", query="Song", **me)["searchResult3"]["song"]
        self.assertEqual([s["id"] for s in found], ["7"])
        whole = self.http.get("/rest/stream.view", params={"id": "7", **me})
        self.assertEqual(whole.content, MP3)
        part = self.http.get("/rest/stream", params={"id": "7", **me}, headers={"Range": "bytes=100-199"})
        self.assertEqual((part.status_code, part.content), (206, MP3[100:200]))

    def test_genres_and_the_order_of_an_album(self):
        me = {"apiKey": "tok-anna"}
        genre, = self.call("getGenres", **me)["genres"]["genre"]
        self.assertEqual((genre["value"].lower(), genre["songCount"], genre["albumCount"]), ("rock", 2, 1))
        self.assertIn('albumCount="1">', self.http.get("/rest/getGenres", params=me).text)
        songs = self.call("getSongsByGenre", genre="Rock", **me)["songsByGenre"]["song"]
        self.assertEqual({s["id"] for s in songs}, {"7", "8"})
        albums = self.call("getAlbumList2", type="byGenre", genre="Rock", **me)["albumList2"]["album"]
        self.assertEqual([a["name"] for a in albums], ["Album"])
        songs = self.call("getAlbum", id=albums[0]["id"], **me)["album"]["song"]
        self.assertEqual([(s["id"], s["track"]) for s in songs], [("8", 1), ("7", 2)])
        self.assertNotIn("genre", self.call("getSong", id="9", **me)["song"])

    def test_favourites_are_kept_per_user(self):
        me, ben = {"apiKey": "tok-anna"}, {"apiKey": "tok-ben"}
        song = self.call("getSong", id="7", **me)["song"]
        self.assertEqual(self.call("star", id="7", albumId=song["albumId"], artistId=song["artistId"], **me)["status"], "ok")
        got = self.call("getStarred2", **me)["starred2"]
        self.assertEqual([len(got[k]) for k in ("song", "album", "artist")], [1, 1, 1])
        self.assertTrue(got["song"][0]["starred"])
        self.assertEqual(len(self.call("getAlbumList2", type="starred", **me)["albumList2"]["album"]), 1)
        self.assertEqual(self.call("getStarred2", **ben)["starred2"], {"artist": [], "album": [], "song": []})
        self.call("unstar", id=["7", song["albumId"], song["artistId"]], **me)
        self.assertEqual(self.call("getStarred2", **me)["starred2"], {"artist": [], "album": [], "song": []})
        self.assertEqual(self.call("star", id="999", **me)["error"]["code"], 70)

    def test_playlists(self):
        me, ben = {"apiKey": "tok-anna"}, {"apiKey": "tok-ben"}

        def ids(pid):
            return [s["id"] for s in self.call("getPlaylist", id=pid, **me)["playlist"].get("entry", [])]
        made = self.call("createPlaylist", name="Mix", songId=["9", "7"], **me)["playlist"]
        self.assertEqual(ids(made["id"]), ["9", "7"])
        self.assertEqual(self.call("createPlaylist", name="Mix", **me)["playlist"]["name"], "Mix (2)")
        self.call("updatePlaylist", playlistId=made["id"], name="Trip", songIdToAdd="8", songIndexToRemove="0", **me)
        self.assertEqual(ids(made["id"]), ["7", "8"])
        self.call("createPlaylist", playlistId=made["id"], songId=["8", "7"], **me)
        self.assertEqual(ids(made["id"]), ["8", "7"])
        self.assertEqual({p["name"]: p["songCount"] for p in self.call("getPlaylists", **me)["playlists"]["playlist"]},
                         {"Trip": 2, "Mix (2)": 0})
        for method, arg in (("getPlaylist", "id"), ("updatePlaylist", "playlistId"), ("deletePlaylist", "id"),
                            ("createPlaylist", "playlistId")):
            self.assertEqual(self.call(method, **{arg: made["id"]}, **ben)["error"]["code"], 70, method)
        self.call("deletePlaylist", id=made["id"], **me)
        self.assertEqual([p["name"] for p in self.call("getPlaylists", **me)["playlists"]["playlist"]], ["Mix (2)"])

    def test_guessing_is_slowed_down_and_leaves_the_web_login_alone(self):
        got = [self.call("ping", u="anna", p=f"wrong{i}")["error"]["message"] for i in range(16)]
        self.assertEqual(got[:15], ["Wrong username or password"] * 15)
        self.assertIn("Too many attempts", got[15])
        self.assertIn("Too many", self.call("ping", apiKey="guess")["error"]["message"])
        self.assertEqual(login_guard.begin("testclient", "anna"), 0)

    def test_the_password_is_hashed_once_and_a_new_one_ends_the_old(self):
        with patch.object(subsonic, "verify_password", wraps=auth.verify_password) as check:
            for _ in range(5):
                self.assertEqual(self.call("ping", u="anna", p="right")["status"], "ok")
            self.assertEqual(check.call_count, 1)

        async def change():
            async with aiosqlite.connect(str(settings.database_path)) as conn:
                await conn.execute("UPDATE users SET password_hash = ?", (auth.hash_password("new"),))
                await conn.commit()
        asyncio.run(change())
        self.assertEqual(self.call("ping", u="anna", p="right")["status"], "failed")
        self.assertEqual(self.call("ping", u="anna", p="new")["status"], "ok")


if __name__ == "__main__":
    unittest.main(verbosity=2)
