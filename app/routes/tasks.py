from __future__ import annotations
from fastapi import APIRouter, Depends, HTTPException
from auth import require_user
from ingest import manager as download_manager
from models import AuthUser, DownloadTask

router = APIRouter(prefix="/api", tags=["tasks"])


@router.get("/download-format")
async def get_download_format() -> dict:
    import cache as _cache
    fmt = await _cache.get_setting("default_download_format", "mp3")
    return {"format": fmt}


@router.get("/tasks", response_model=list[DownloadTask])
async def list_tasks(user: AuthUser = Depends(require_user)) -> list[DownloadTask]:
    return sorted(download_manager.tasks_of(user.id), key=lambda t: t.created_at, reverse=True)

@router.get("/tasks/{task_id}", response_model=DownloadTask)
async def get_task(task_id: str, user: AuthUser = Depends(require_user)) -> DownloadTask:
    t = download_manager.get(task_id)
    if not t or t.user_id != user.id:
        raise HTTPException(404, "Task not found")
    return t.for_client()
