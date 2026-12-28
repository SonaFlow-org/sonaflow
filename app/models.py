from pathlib import Path
from typing import Literal, Optional
from pydantic import BaseModel, Field
from dataclasses import dataclass, field

from config import settings


@dataclass
class AuthUser:
    id: int
    login: str
    display_name: Optional[str]
    role: str = "user"  # 'admin' | 'user' | 'children'
    rights: dict[str, bool] = field(default_factory=dict)  # per-user overrides of the role

    @property
    def is_admin(self) -> bool:
        """For backwards compatibility."""
        return self.role == "admin"


# --- Providers ---

class ProviderStatus(BaseModel):
    """Provider state for UI."""
    name: str                      # module name, e.g. "local"
    display_name: str              # shown in the UI
    enabled: bool                  # enabled in settings
    healthy: bool                  # passed last health check
    requires_auth: bool            # requires token/credentials
    has_auth: bool                 # credentials provided
    can_download: bool             # supports downloading or metadata-only
    order: int                     # display order
    icon: str = ""                 # SVG icon string
    error: Optional[str] = None    # last health check error message
    track_url_template: str = ""   # "open in source" web link, {id} placeholder
    provides_search: bool = True    # contributes the search capability
    plugin_id: str = ""             # owning extension id (empty = core)
    has_deps: bool = False          # the owning extension declares pip deps
    deps_ready: bool = True         # those deps are importable
    client_entry: str = ""          # client module URL the provider brings


# --- Tracks ---

class Track(BaseModel):
    """Universal track model from any provider."""
    provider: str                                  # provider name
    source_id: str                                 # internal provider id
    title: str
    artist: str
    album: Optional[str] = None
    duration: Optional[int] = None                 # seconds
    cover_url: Optional[str] = None
    year: Optional[int] = None
    upload_date: Optional[str] = None              # "2024-03-15" (upload/release date)
    quality: Optional[str] = None                  # "128k mp3", "FLAC", "m3u8", etc.
    url: Optional[str] = None                      # track webpage link (for UI)
    is_18plus: bool = False                        # Explicit flag
    extra: dict = Field(default_factory=dict)      # extra data of the provider


# --- Search ---

class SearchRequest(BaseModel):
    query: str
    providers: Optional[list[str]] = None          # None = all enabled
    limit_per_provider: int = 10


class ProviderSearchResult(BaseModel):
    provider: str
    ok: bool
    tracks: list[Track] = Field(default_factory=list)
    error: Optional[str] = None
    elapsed_ms: int = 0


class SearchResponse(BaseModel):
    query: str
    results: list[ProviderSearchResult]


# --- Download ---

class DownloadRequest(BaseModel):
    track: Track
    format: str = "mp3"
    mp3_bitrate: int = 320
    layout: Literal["navidrome", "flat"] = "navidrome"
    source_file: Optional[str] = None        # temp path for local uploads
    store_to: list[str] = []                  # storage providers to keep a copy in
    save_to_disk: bool = True                 # False = storage only, temp file removed
    label_id: Optional[int] = None           # auto-assign after upload


class DownloadTask(BaseModel):
    task_id: str
    track: Track
    format: str
    user_id: Optional[int] = None                  # initiating user id
    status: Literal["queued", "downloading", "tagging", "uploading", "done", "failed"] = "queued"
    progress: float = 0.0                          # 0..1
    file_path: Optional[str] = None
    error: Optional[str] = None
    created_at: float                              # unix ts
    finished_at: Optional[float] = None
    storage_refs: dict[str, str] = {}

    def for_client(self) -> "DownloadTask":
        """The copy that leaves the server: the file path without the server's folders."""
        if not self.file_path:
            return self
        path = Path(self.file_path)
        try:
            shown = path.relative_to(settings.downloads_dir)
        except ValueError:
            shown = Path(*path.parts[1:][-3:])
        return self.model_copy(update={"file_path": shown.as_posix()})

