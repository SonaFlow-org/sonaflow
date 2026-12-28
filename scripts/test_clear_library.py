"""Offline checks of "Clear Library": temp DB and temp files, no network.

Run: .venv/Scripts/python.exe -B scripts/test_clear_library.py
"""
from __future__ import annotations

from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))

import aiosqlite
from fastapi import HTTPException

from config import settings
import db as database
import local_library
from models import AuthUser
from routes import library_api
from security import Permission, has_permission


class ClearLibraryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.downloads = self.tmp / "downloads"
        for p in (
            patch.object(settings, "database_path", self.tmp / "t.db"),
            patch.object(settings, "downloads_dir", self.downloads),
            patch.object(settings, "admin_password", ""),
            patch.object(local_library, "_post_scan_jobs", AsyncMock()),
            patch.object(local_library, "_warm_covers", AsyncMock()),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.file("downloads/a.mp3")
        self.file("downloads/Artist/Album/b.mp3")
        self.file("downloads/own/c.mp3")
        self.file("music/d.mp3")
        await database.init_db()
        self.db = await aiosqlite.connect(str(settings.database_path))
        self.db.row_factory = aiosqlite.Row
        self.addAsyncCleanup(self.db.close)
        self.admin = AuthUser(1, "admin", None, "admin")
        self.root = await local_library.ensure_downloads_root(self.db)

    def file(self, rel: str) -> Path:
        path = self.tmp / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x" * 64)
        return path

    async def indexed(self) -> list[str]:
        rows = await (await self.db.execute("SELECT rel_path FROM local_library_tracks ORDER BY 1")).fetchall()
        return [r[0] for r in rows]

    async def test_clears_downloads_and_the_index_but_not_connected_folders(self):
        for path in (self.downloads / "own", self.tmp / "music"):
            await local_library.add_root(self.db, path=str(path), name=path.name, owner_id=None)
        await local_library.scan_root(self.db, self.root)
        self.assertIn("a.mp3", await self.indexed())
        res = await library_api.library_clear_all(user=self.admin, db=self.db)
        self.assertEqual(res["removed"], 2)
        self.assertEqual([p.name for p in self.downloads.iterdir()], ["own"])
        self.assertTrue((self.downloads / "own/c.mp3").exists() and (self.tmp / "music/d.mp3").exists())
        self.assertFalse({"a.mp3", "Artist/Album/b.mp3"} & set(await self.indexed()))
        self.assertIn("d.mp3", await self.indexed())

    async def test_refused_while_a_scan_runs(self):
        local_library._claim_scan(self.root)
        self.addCleanup(local_library._SCAN_CLAIMED.discard, self.root)
        with self.assertRaises(HTTPException) as e:
            await library_api.library_clear_all(user=self.admin, db=self.db)
        self.assertEqual(e.exception.status_code, 409)
        self.assertTrue((self.downloads / "a.mp3").exists())

    def test_admin_only(self):
        for role, allowed in (("admin", True), ("user", False), ("children", False)):
            self.assertEqual(has_permission(AuthUser(2, "u", None, role), Permission.CLEAR_GLOBAL_LIBRARY), allowed)


if __name__ == "__main__":
    unittest.main()
