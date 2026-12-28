from abc import ABC, abstractmethod
from typing import Optional

from models import Track


class BaseProvider(ABC):
    """
    Contract for all providers.

    To add a new source, create a providers/<name>.py file with a class
    inheriting from BaseProvider and implement all abstract methods.
    The registry will pick it up automatically at startup.
    """

    # Internal name (snake_case, must match the filename)
    name: str = ""

    # Display name for the UI
    display_name: str = ""

    # Whether a token/authorization is required
    requires_auth: bool = False

    # Can download on its own (True), or metadata/preview only (False)
    can_download: bool = True

    # Default order in the UI (the user can rearrange it later)
    default_order: int = 100

    # Enabled by default on first registration
    default_enabled: bool = True

    # FastAPI routers the provider brings along; the app includes each once.
    routers: list = []

    # File name of a client module the provider brings (init(api) runs in the page).
    client_script: str = ""

    # Hidden from the provider list in the UI (internal use only)
    hidden: bool = False

    # Keeps copies of downloaded tracks (see storage.py for the methods it adds).
    is_storage: bool = False

    # URL prefixes of media this provider serves itself (kept out of GZip).
    stream_prefixes: list = []

    # Not a music source at all but an engine behind a core feature: it answers
    # registry.get(name) so streaming can reach it, and stays out of the provider
    # lists, counts and health cards that describe where music comes from.
    is_engine: bool = False

    # Contributes a "search" capability (a real text-search source). Drives
    # whether the Search tab and search-related menu items exist at all.
    provides_search: bool = True

    # SVG icon for the UI
    icon: str = ""

    # URL routing: domains this provider handles when a URL is pasted into search
    url_domains: list[str] = []

    # Query parameters that identify an item in such a URL; the others are dropped
    url_id_params: list[str] = []

    # Streaming: direct-URL domains that must be proxied through the server (CORS)
    cors_proxy_domains: list[str] = []

    # Streaming: recognizable direct-CDN URL markers (already playable, skip re-extraction)
    direct_url_domains: list[str] = []

    # Streaming: source domains where HLS output is acceptable for the ffmpeg proxy
    hls_ok_domains: list[str] = []

    # Streaming: resolve_stream_url() result is final (no extraction step)
    direct_stream: bool = False

    # Streaming: always pipe this provider's audio through the server proxy
    always_proxy_stream: bool = False

    # Generic fallback resolution for foreign/chart tracks: lower = tried earlier
    can_resolve: bool = False
    resolve_priority: int = 100

    # Web page template for "open in source" links; {id} is replaced client-side
    track_url_template: str = ""

    # Cover lookup via cover_url_candidates() is expensive (network extraction)
    cover_lookup_slow: bool = False

    # Optional hooks a provider may also define (checked via getattr, not declared here):
    #   async def download_track(track, dest, fmt, bitrate, on_progress) -> str
    #   async def enrich_track(track) -> None
    #   def rehydrate_track(source_id) -> Track | None
    #   async def cover_url_candidates(source_id) -> list[str]
    #   async def find_cover_by_metadata(artist, title) -> str | None
    #   meta_module = "meta_x"  # names the meta_* module that call goes through

    @classmethod
    def get_settings_schema(cls) -> list[dict]:
        """
        Returns the description of settings required by the provider.
        Each item: {
            "key": str,          # Key in DB/env
            "label": str,        # Label in the UI
            "group": str,        # Group in the UI
            "type": str,         # password | text | toggle
            "placeholder": str   # Hint
        }
        """
        return []

    @classmethod
    def get_required_settings(cls) -> list[str]:
        """Returns the list of setting keys (API tokens) required to work."""
        return [s["key"] for s in cls.get_settings_schema()]


    # ---------- Provider API ----------

    async def get_pref(self, key: str) -> Optional[str]:
        """
        Get a setting with priority: DB (cache) -> config (env).
        """
        from cache import get_setting
        from config import secret_from_env

        # DB first
        val = await get_setting(key)
        if val is not None:
            return val

        # Then env / .env file
        env_val = secret_from_env(key)
        return env_val if env_val else None

    @abstractmethod
    async def health(self) -> tuple[bool, Optional[str]]:
        """
        Health check. Returns (ok, error_message).
        Called at startup and from the UI button. Must not raise.
        """
        ...

    @abstractmethod
    async def search(self, query: str, limit: int = 10) -> list[Track]:
        """
        Search. Called in parallel with other providers.
        Should run quickly (timeout ~10 sec).
        """
        ...

    async def has_auth(self) -> bool:
        """Whether working credentials are currently present. Checks all schema keys by default."""
        if not self.requires_auth:
            return True
            
        required = self.get_required_settings()
        if not required:
            return True
            
        for key in required:
            val = await self.get_pref(key)
            if not val:
                return False
        return True

    async def resolve_stream_url(self, track: Track) -> Optional[str]:
        """
        Returns a direct audio stream link (mp3/flac).
        By default just returns the download_url extracted during search.
        A provider can override this method to dynamically obtain a link
        via its own API at playback/download time.
        """
        return track.extra.get("download_url")
