"""Example plugin, server side: one read-only route over the library index."""
import aiosqlite
from fastapi import APIRouter, Depends

from auth import AuthUser, require_admin
from db import get_db

router = APIRouter(prefix="/api/library-stats", tags=["library-stats"])


@router.get("")
async def stats(
    user: AuthUser = Depends(require_admin),
    db: aiosqlite.Connection = Depends(get_db),
) -> dict:
    cursor = await db.execute(
        "SELECT ext, COUNT(*) AS tracks, SUM(size) AS bytes, SUM(COALESCE(duration, 0)) AS seconds"
        " FROM local_library_tracks WHERE is_deleted = 0 GROUP BY ext ORDER BY tracks DESC"
    )
    return {"formats": [dict(row) for row in await cursor.fetchall()]}
