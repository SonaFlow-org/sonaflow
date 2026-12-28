from collections import OrderedDict
from models import Track
import track_registry


class _TrackCache:
    def __init__(self, max_size: int = 2000) -> None:
        self._data: "OrderedDict[tuple[str, str], Track]" = OrderedDict()
        self._max = max_size

    def put(self, track: Track) -> None:
        key = (track.provider, track.source_id)
        self._data[key] = track
        self._data.move_to_end(key)
        while len(self._data) > self._max:
            self._data.popitem(last=False)
        track_registry.remember(track)

    def get(self, provider: str, source_id: str) -> Track | None:
        key = (provider, source_id)
        tr = self._data.get(key)
        if tr:
            self._data.move_to_end(key)
        return tr

    async def resolve(self, provider: str, source_ids: list[str]) -> Track | None:
        """RAM first, then the durable registry, which survives a restart."""
        for source_id in source_ids:
            tr = self.get(provider, source_id)
            if tr:
                return tr
        tr = await track_registry.lookup(provider, source_ids)
        if tr:
            self.put(tr)
        return tr


track_cache = _TrackCache()
