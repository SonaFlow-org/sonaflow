"""Entry point executed inside a render worker process.

Kept in its own module so a worker imports the renderer and nothing else — no
config, no database layer, no FastAPI. With spawn (the default on Windows, and
what we ask for on Linux too) every worker pays that import cost at startup, so
the smaller the import graph the better.
"""
from .render import CoverMeta, cover_info, render_cover
from .seed import Traits


def render_album(item: tuple) -> tuple[str, bytes, dict]:
    """item = (key, artist, album, title, traits_tuple, style, size).

    Arguments and results stay primitive: they cross a process boundary by
    pickle, and a dataclass here would drag the whole package into the parent's
    serialisation path.
    """
    key, artist, album, title, traits_tuple, style, size = item
    traits = Traits(*traits_tuple)
    meta = CoverMeta(key=key, artist=artist, album=album, title=title)
    data = render_cover(meta, size=size, style_id=style, traits=traits)
    info = cover_info(meta, style)
    info["source"] = traits.source
    return key, data, info
