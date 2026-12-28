"""The one point where tracks that are not in the library come in.

The core only plays what a provider streams or links to itself. A plugin can bring more:
its manifest names the module in "services": {"remote_media": "<module>"}, which has
  resolve(track, provider, request, db) -> (url | None, provider name)
  prepare(track)                                  before a track is added to the library
  fetch(track, dest, fmt, bitrate, on_progress)   the file, or AcquisitionError
  chart_provider() / chart_response(track, request)
  router                                          routes of its own (optional)
"""
from __future__ import annotations

from typing import Optional

from models import Track


def service():
    import plugin_manager
    return plugin_manager.service("remote_media")


async def resolve(track: Track, provider: str, request, db) -> tuple[Optional[str], str]:
    svc = service()
    if svc:
        return await svc.resolve(track, provider, request, db)
    from providers import registry
    own = registry.get(track.provider)
    return (await own.resolve_stream_url(track) if own else None), track.provider
