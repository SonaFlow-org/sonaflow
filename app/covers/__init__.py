"""Procedural cover art for tracks that have no artwork.

Public entry point: `render_cover(meta, size, style, traits) -> bytes` (WebP).
See COVERS.md for the module map and the layer order.
"""
import logging
import os

log = logging.getLogger("covers")

# Debug logging for the whole package is off unless COVERS_DEBUG is set, so the
# per-cover trace can be switched on without touching code.
DEBUG = os.environ.get("COVERS_DEBUG", "").lower() in ("1", "true", "yes", "on")


def dbg(msg: str, *args) -> None:
    if DEBUG:
        log.info(msg, *args)


# Nothing heavy is imported here on purpose: `covers_store` and the library
# listing only need `covers.seed`, and pulling in the renderer (numpy, Pillow,
# every archetype) through the package __init__ would tax every request path
# that merely resolves an album key.
__all__ = ["dbg", "log", "DEBUG"]
