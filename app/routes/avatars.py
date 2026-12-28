"""Account pictures: everybody manages their own, an admin manages all."""
from __future__ import annotations

import aiosqlite
import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel

import avatars
from auth import require_user
from db import get_db
from models import AuthUser

router = APIRouter(prefix="/api/admin/users", tags=["avatars"])


class LookupReq(BaseModel):
    email: str


async def _target(
    user_id: int,
    user: AuthUser = Depends(require_user),
    db: aiosqlite.Connection = Depends(get_db),
) -> int:
    if not user.is_admin and user_id != user.id:
        raise HTTPException(403, "Forbidden")
    if not await (await db.execute("SELECT 1 FROM users WHERE id = ?", (user_id,))).fetchone():
        raise HTTPException(404, "User not found")
    return user_id


async def _save(user_id: int, data: bytes) -> dict:
    try:
        return {"avatar": await avatars.save(user_id, data)}
    except avatars.BadImage as e:
        raise HTTPException(415, str(e))


@router.get("/{user_id}/avatar")
async def get_avatar(user_id: int = Depends(_target)):
    path = avatars.path_for(user_id)
    if not path.is_file():
        raise HTTPException(404, "No picture")
    return FileResponse(path, media_type="image/webp", headers={"Cache-Control": "private, max-age=31536000, immutable"})


@router.put("/{user_id}/avatar")
async def put_avatar(request: Request, user_id: int = Depends(_target)):
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > avatars.MAX_BYTES:
            raise HTTPException(413, "Image is too large")
    return await _save(user_id, bytes(data))


@router.delete("/{user_id}/avatar")
async def delete_avatar(user_id: int = Depends(_target)):
    if not avatars.remove(user_id):
        raise HTTPException(500, "The picture could not be removed")
    return {"avatar": 0}


@router.post("/{user_id}/avatar/lookup")
async def lookup_avatar(req: LookupReq, user_id: int = Depends(_target)):
    if "@" not in req.email:
        raise HTTPException(400, "Enter an email address")
    try:
        data = await avatars.lookup(req.email)
    except httpx.HTTPError:
        raise HTTPException(502, "Avatar service is unreachable")
    if data is None:
        raise HTTPException(404, "No picture for this address")
    return await _save(user_id, data)
