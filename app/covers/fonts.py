"""Font resolution.

Faces ship with the package so a cover renders identically on a dev box and in
a container — no system fonts, no downloads. All five carry Cyrillic, which
half the library needs.
"""
from functools import lru_cache
from pathlib import Path

from PIL import ImageFont

from . import dbg

FONT_DIR = Path(__file__).parent / "fonts"

ROLES = {
    "sans": "PT_Sans-Web-Regular.ttf",       # body, quiet labels
    "sans_bold": "PT_Sans-Web-Bold.ttf",     # emphasis inside a sans block
    "display": "Oswald-Bold.ttf",            # narrow, loud — Hard Bop titles
    "display_alt": "PT_Sans-Narrow-Web-Bold.ttf",  # Riso titles
    "mono": "IBMPlexMono-Regular.ttf",       # catalogue numbers, digits
}

# A face without Cyrillic silently renders half this library as empty boxes, so
# every role above must cover it. Verify with a .notdef comparison, not with a
# "did anything draw" check — tofu boxes draw just fine.

@lru_cache(maxsize=256)
def font(role: str, size: int) -> ImageFont.FreeTypeFont:
    """No system fallback on purpose: a container has no Segoe UI, and silently
    swapping the face would change every cover instead of telling us the
    package is broken."""
    size = max(6, int(size))
    path = FONT_DIR / ROLES.get(role, ROLES["sans"])
    if not path.is_file():
        raise FileNotFoundError(f"cover font missing: {path}")
    return ImageFont.truetype(str(path), size)


def available() -> bool:
    return all((FONT_DIR / name).is_file() for name in ROLES.values())
