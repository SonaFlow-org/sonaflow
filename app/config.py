import os
import subprocess
import sys
from pathlib import Path
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


# Frozen (PyInstaller): resources live next to the .exe, user data goes to
# %APPDATA%\SonaFlow so Program Files stays read-only and a reinstall can wipe
# it cleanly. Source runs keep everything under the repo's data/ dir.
if getattr(sys, "frozen", False):
    BASE_DIR = Path(sys.executable).parent
    _DATA_BASE = Path(os.environ.get("APPDATA") or Path.home()) / "SonaFlow"
else:
    BASE_DIR = Path(__file__).parent.parent
    _DATA_BASE = BASE_DIR / "data"


_STATIC_DIR = Path(__file__).parent / "static"


def _max_static_mtime() -> int:
    mtimes = []
    for p in _STATIC_DIR.rglob("*"):
        if p.is_file():
            try:
                mtimes.append(int(p.stat().st_mtime))
            except OSError:
                pass
    return max(mtimes, default=0)


def _resolve_build_id() -> str:
    # Deterministic build identity, resolved once at startup. Baked git SHA wins
    # (Docker: no git binary at runtime, so CI passes it via SONAFLOW_BUILD);
    # host dev falls back to a live git query; a dirty tree appends the static
    # mtime so uncommitted edits still bump the version; last resort is mtime.
    env = os.environ.get("SONAFLOW_BUILD")
    if env and env.strip():
        return env.strip()
    try:
        sha = subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=BASE_DIR, capture_output=True, text=True, timeout=3,
        ).stdout.strip()
        if sha:
            # Only tracked edits under the shipping app/ tree count as dirty —
            # untracked data dirs and local-only files (settings.local.json)
            # must not taint the build id, or a clean checkout dances forever.
            dirty = subprocess.run(
                ["git", "status", "--porcelain", "--untracked-files=no", "--", "app"],
                cwd=BASE_DIR, capture_output=True, text=True, timeout=3,
            ).stdout.strip()
            return f"{sha}.dirty{_max_static_mtime()}" if dirty else sha
    except Exception:
        pass
    return str(_max_static_mtime())


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_version: str = ""
    build_id: str = ""

    def __init__(self, **values):
        super().__init__(**values)
        version_file = BASE_DIR / "VERSION"
        if not version_file.exists():
            version_file = Path(__file__).parent / "VERSION"

        if version_file.exists():
            try:
                self.app_version = version_file.read_text(encoding="utf-8").strip()
            except Exception:
                self.app_version = "0.0.0"
        else:
            self.app_version = "0.0.0"

        self.build_id = _resolve_build_id()

    # General
    log_level: str = "INFO"
    ai_on_demand: bool = True

    # PaidToWallet Licenses: override what the edition build baked in (local testing against a stand).
    license_api: str = ""
    license_tenant: str = ""
    license_product: str = ""
    license_genesis: str = ""
    # Local testing of the Pro pack: another registry than the one baked into the edition
    pack_registry: str = ""

    # Download Defaults
    default_format: Literal["mp3"] = "mp3"
    default_mp3_bitrate: int = 320
    default_layout: Literal["navidrome", "flat"] = "flat"

    # Directories
    downloads_dir: Path = _DATA_BASE / "downloads"
    cache_dir: Path = _DATA_BASE / "cache"
    logs_dir: Path = _DATA_BASE / "logs"

    # Auto-imported directories (Linux/Docker)
    # Format: "/music:/data/other_music"
    music_dirs: str = ""

    # Image Cache Settings
    image_cache_ttl_days: int = 30
    image_cache_max_gb: float = 1.0
    transcoded_cache_max_gb: float = Field(default=10.0, ge=0, allow_inf_nan=False)
    image_cache_http_max_age_days: int = 30
    image_cache_max_file_mb: int = 10

    # Initial Defaults for New Users
    default_browser_track_cache: bool = True
    default_browser_cache_limit_gb: float = 1.0
    default_browser_image_cache_limit_mb: float = 250.0
    default_ps_milliseconds: bool = False
    default_visualizer_style: str = "bars96-visualizer"
    default_autoplay: bool = True
    default_bg_ambient: bool = True
    default_search_limit: int = 10
    default_transcoding: bool = True
    default_waveform: bool = True   # seek-bar waveform (burger "Track wave")

    @property
    def stream_cache_dir(self) -> Path:
        return self.cache_dir / "streams"

    @property
    def plugins_dir(self) -> Path:
        # Under the data dir (survives image upgrades); env-overridable via cache_dir base
        return self.cache_dir.parent / "plugins"

    @property
    def image_cache_dir(self) -> Path:
        return self.cache_dir / "images"

    @property
    def generated_covers_dir(self) -> Path:
        # Beside the cache, not inside it: these are rendered once and are
        # expensive to redo, so "clear server cache" must not sweep them away.
        return self.cache_dir.parent / "generated_covers"

    # Database
    database_path: Path = _DATA_BASE / "cache" / "sonaflow.db"

    # Initial Admin User
    admin_login: str = "admin"
    admin_password: str = ""

    # Security
    cookie_secure: bool = False

    @property
    def providers_config_path(self) -> Path:
        return self.cache_dir / "providers.json"

    @property
    def ffmpeg_path(self) -> str:
        for name in ("ffmpeg.exe", "ffmpeg"):
            local = BASE_DIR / name
            if local.exists():
                return str(local)
        return "ffmpeg"

    @property
    def ffprobe_path(self) -> str:
        # Same resolution as ffmpeg: next to the app first, then PATH. Callers
        # used to build this by string-replacing "ffmpeg", which broke for any
        # path where the word appears twice.
        for name in ("ffprobe.exe", "ffprobe"):
            local = BASE_DIR / name
            if local.exists():
                return str(local)
        return "ffprobe"

    @property
    def ffmpeg_location(self) -> str | None:
        for name in ("ffmpeg.exe", "ffmpeg"):
            local = BASE_DIR / name
            if local.exists():
                return str(BASE_DIR)
        return None

    @property
    def ffmpeg_threads(self) -> int:
        """Leave one core free for the rest of the app."""
        return max(1, (os.cpu_count() or 2) - 1)


settings = Settings()


# Everything installed at runtime rather than baked into the image: the ML/LM
# packages (onnxruntime outside Docker, llama-cpp-python) and the pip dependencies a
# plugin declares. `pip install --target` puts them here, on the cache volume,
# so they survive container recreation — otherwise every image update silently
# removes a plugin's dependency from under it. Must be on sys.path BEFORE
# anything imports those packages (ai_core probes them at import time), and on
# PYTHONPATH so the pip subprocess and any spawned workers inherit it.
# One subdir per Python version: compiled wheels from another interpreter would
# shadow the image's own packages and crash the boot on an image update.
_RUNTIME_LIBS_ROOT = settings.cache_dir / "pylibs"
RUNTIME_LIBS_DIR = _RUNTIME_LIBS_ROOT / f"py{sys.version_info.major}{sys.version_info.minor}"
try:
    RUNTIME_LIBS_DIR.mkdir(parents=True, exist_ok=True)
except Exception:
    pass


def _drop_stale_runtime_libs() -> None:
    # Packages built for another Python (or the old flat layout) are unusable
    # here; they are reinstalled from the UI. Only pylibs is touched.
    import logging
    import shutil
    import threading
    try:
        stale = [p for p in _RUNTIME_LIBS_ROOT.iterdir() if p.name != RUNTIME_LIBS_DIR.name]
    except Exception:
        return
    if not stale:
        return
    logging.getLogger("config").warning("Removing runtime libs of another Python: %s", [p.name for p in stale])

    def _rm() -> None:
        for p in stale:
            if p.is_dir() and not p.is_symlink():
                shutil.rmtree(p, ignore_errors=True)
            else:
                try:
                    p.unlink()
                except Exception:
                    pass
    threading.Thread(target=_rm, name="pylibs-cleanup", daemon=True).start()


def _version_key(v: str):
    try:
        from packaging.version import Version
    except Exception:
        try:
            from pip._vendor.packaging.version import Version
        except Exception:
            return None
    try:
        return Version(v)
    except Exception:
        return None


def prune_shadowing_runtime_libs() -> list[str]:
    """Drop pylibs copies of packages the image already has at the same or a newer
    version: pylibs is first on sys.path, so a stale copy there would hide the
    image's patched one. A newer pylibs copy is kept (something needed it)."""
    import importlib.metadata as md
    import logging
    import re
    import site

    def norm(n: str) -> str:
        return re.sub(r"[-_.]+", "-", (n or "").lower())

    target = RUNTIME_LIBS_DIR.resolve()
    try:
        base_paths = [p for p in site.getsitepackages() if Path(p).resolve() != target]
        base = {norm(d.metadata["Name"]): d.version for d in md.distributions(path=base_paths) if d.metadata["Name"]}
        mine = list(md.distributions(path=[str(target)]))
    except Exception:
        return []
    removed: list[str] = []
    for d in mine:
        name = norm(d.metadata["Name"] or "")
        if not name or name not in base:
            continue
        version = d.version
        bv, mv = _version_key(base[name]), _version_key(version)
        if bv is None or mv is None or bv < mv:
            continue
        dirs: set[Path] = set()
        for f in d.files or []:
            p = Path(f.locate()).resolve()
            if target not in p.parents:
                continue
            try:
                p.unlink(missing_ok=True)
            except Exception:
                pass
            dirs.update(x for x in p.parents if target in x.parents)
        for x in sorted(dirs, key=lambda x: len(x.parts), reverse=True):
            try:
                x.rmdir()
            except OSError:
                pass
        removed.append(f"{name}=={version}")
    if removed:
        logging.getLogger("config").warning("Removed runtime libs shadowing the image: %s", removed)
    return removed


_drop_stale_runtime_libs()
try:
    prune_shadowing_runtime_libs()
except Exception:
    pass
_ai_libs_str = str(RUNTIME_LIBS_DIR)
if _ai_libs_str not in sys.path:
    sys.path.insert(0, _ai_libs_str)
_existing_pythonpath = os.environ.get("PYTHONPATH", "")
if _ai_libs_str not in _existing_pythonpath.split(os.pathsep):
    os.environ["PYTHONPATH"] = _ai_libs_str + (os.pathsep + _existing_pythonpath if _existing_pythonpath else "")


def secret_from_env(key: str) -> str:
    """Credential fallback for pluggable modules: model field, process env, .env file."""
    val = getattr(settings, key, None)
    if val:
        return str(val)
    val = os.getenv(key.upper()) or os.getenv(key)
    if val:
        return val
    try:
        for line in (BASE_DIR / ".env").read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line.startswith(("#", ";")) or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip().lower() == key.lower():
                return v.strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


# Ensure required directories exist at boot
for _d in (settings.downloads_dir, settings.cache_dir, settings.logs_dir, settings.stream_cache_dir, settings.image_cache_dir):
    _d.mkdir(parents=True, exist_ok=True)

