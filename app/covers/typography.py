"""Type.

Real libraries are full of junk tags — pasted URLs, decorative garbage, empty
artists. Anything that would print badly is cleaned or dropped here rather than
handed to the drawing code, because a cover with a broken title looks worse
than a cover with no title at all.
"""
import math
import re
import unicodedata

from PIL import Image, ImageDraw, ImageFont

from . import dbg
from .fonts import font as get_font

_URL = re.compile(r"(https?://|www\.|\b[\w-]+\.(ru|com|net|org|tk|me|ua)\b)\S*", re.I)
_JUNK_RUN = re.compile(r"[^\w\s'&!?().,\-–—+]{2,}", re.U)
# Brackets are deliberately absent: "(dnb mix)" is part of a title, and trimming
# the closing one turns a good phrase into an apparently unclosed bracket that
# the dangling-bracket rule then eats whole.
_EDGES = re.compile(r"^[\s\-_.,;:!?#*/\\|~^`'\"]+|[\s\-_.,;:#*/\\|~^`'\"]+$")
_SPACES = re.compile(r"\s+")
_LEADING_INDEX = re.compile(r"^\d{1,3}[\s.\-_]+(?=\D)")

# Release metadata pasted into the title: "[2022, Records, ZREC 072]", "(FLAC, Web)".
# A bracket keeps its place only if it says something about the music.
_RELEASE_BRACKET = re.compile(
    r"[\[\(][^\]\)]*(?:\b(?:19|20)\d{2}\b|flac|mp3|ape|wav|web|vinyl|lossless|"
    r"kbps|bitrate|remaster|reissue|records|rec\.|label|scans|cd\d?\b|vbr|cbr)"
    r"[^\]\)]*[\]\)]?", re.I)
_DANGLING = re.compile(r"[\[\(][^\]\)]*$")


def _shorten(text: str, max_len: int) -> str:
    if len(text) <= max_len:
        return text
    cut = text[:max_len].rsplit(" ", 1)[0]
    text = cut if len(cut) > max_len * 0.6 else text[:max_len]
    return _DANGLING.sub("", text).rstrip(" ,.-([") + "…"


def clean_text(raw: str | None, max_len: int = 46) -> str:
    """Return something printable.

    Falls back to a lightly-tidied original rather than nothing: a title that
    is only a site name or only a date is still better on the sleeve than a
    blank corner.
    """
    if not raw:
        return ""
    try:
        from text_utils import heal_text
        raw = heal_text(str(raw))
    except ImportError:  # renderer used outside the app package
        pass
    plain = _SPACES.sub(" ", unicodedata.normalize("NFKC", str(raw)).replace("�", "")).strip()

    text = _URL.sub(" ", plain)
    text = _RELEASE_BRACKET.sub(" ", text)
    text = _JUNK_RUN.sub(" ", text)
    text = _LEADING_INDEX.sub("", text)
    text = _SPACES.sub(" ", text).strip()
    # Drop an unclosed bracket BEFORE trimming the edges — trimming a closing
    # ")" first would make a perfectly good "(dnb mix)" look unclosed and take
    # the whole phrase with it.
    text = _DANGLING.sub("", text)
    text = _EDGES.sub("", text).strip()

    if _printable(text):
        return _shorten(_best_fragment(text), max_len)
    # Strict cleaning killed it — try a gentler pass before giving up.
    soft = _EDGES.sub("", _SPACES.sub(" ", _JUNK_RUN.sub(" ", plain))).strip()
    if _printable(soft):
        return _shorten(soft, max_len)
    dbg("tag %r has nothing printable in it", raw)
    return ""


_FRAGMENT_SPLIT = re.compile(r"[^\w\s&'!()., \-–—+]+")


def _best_fragment(text: str) -> str:
    """Pull the name out of decorative noise: "..?ll?l?.?l. K.Melody ..?ll?" is
    a nickname wrapped in garbage, and only the middle is worth printing.

    Runs only on strings that already look damaged, so ordinary titles with a
    stray bracket or dot are never touched.
    """
    suspicious = text.count("?") >= 2 or sum(
        1 for c in text if not c.isalnum() and not c.isspace()) > len(text) * 0.35
    if not suspicious:
        return text
    parts = [p.strip(" .,-_") for p in _FRAGMENT_SPLIT.split(text)]
    best = max(parts, key=lambda p: sum(1 for c in p if c.isalpha()), default="")
    # Leftover single-letter debris from the noise, e.g. "l. K.Melody".
    trimmed = re.sub(r"^(?:\w{1,2}\.\s*)+", "", best)
    if sum(1 for c in trimmed if c.isalpha()) >= 4:
        best = trimmed
    letters = sum(1 for c in best if c.isalpha())
    return best if letters >= 3 and len(best) < len(text) * 0.85 else text


def _printable(text: str) -> bool:
    """Is there enough real content to put on a sleeve?

    Tags whose encoding was destroyed on write arrive as literal "???????" —
    no repair can bring those back, and printing them is worse than printing
    nothing, so the caller is expected to fall back to the file name.
    """
    if not text:
        return False
    if text.count("?") > len(text) * 0.3:
        return False
    alnum = sum(1 for c in text if c.isalnum())
    return alnum >= 3 and alnum >= len(text) * 0.35


def fit_font(text: str, role: str, max_width: float, start: int,
             minimum: int, tracking: float = 0.0) -> ImageFont.FreeTypeFont:
    size = int(start)
    while size > minimum:
        font = get_font(role, size)
        if text_width(text, font, tracking * size) <= max_width:
            return font
        size = int(size * 0.94) - 1
    return get_font(role, max(minimum, 8))


def text_width(text: str, font: ImageFont.FreeTypeFont, tracking: float = 0.0) -> float:
    if not text:
        return 0.0
    return font.getlength(text) + tracking * max(0, len(text) - 1)


def tracked_text(draw: ImageDraw.ImageDraw, xy: tuple[float, float], text: str,
                 font: ImageFont.FreeTypeFont, fill, tracking: float = 0.0,
                 anchor: str = "ls") -> None:
    """PIL has no letter-spacing, so wide-tracked labels are drawn glyph by
    glyph. Anchor is applied to the tracked width, not the raw one."""
    if not text:
        return
    if tracking <= 0.01:
        draw.text(xy, text, font=font, fill=fill, anchor=anchor)
        return
    total = text_width(text, font, tracking)
    x, y = xy
    if anchor[0] == "m":
        x -= total / 2
    elif anchor[0] == "r":
        x -= total
    vertical = anchor[1] if len(anchor) > 1 else "s"
    for char in text:
        draw.text((x, y), char, font=font, fill=fill, anchor="l" + vertical)
        x += font.getlength(char) + tracking


def arc_text(image: Image.Image, text: str, center: tuple[float, float],
             radius: float, font: ImageFont.FreeTypeFont, fill,
             bottom: bool = False, tracking: float = 0.0) -> None:
    """Text bent around a circle, spaced by real glyph widths.

    A fixed angular step is what makes hand-rolled arc text look broken — narrow
    letters drift apart and wide ones collide.
    """
    if not text or radius <= 1:
        return
    widths = [font.getlength(c) + tracking for c in text]
    span = sum(widths) / radius
    if span > math.pi * 1.7:
        dbg("arc text too long for radius: %r", text)
        return

    # 0 rad points up; positive goes clockwise along the top, counter-clockwise
    # along the bottom so the baseline always faces the rim.
    direction = -1.0 if bottom else 1.0
    angle = (math.pi if bottom else 0.0) - direction * span / 2.0
    cx, cy = center

    for char, width in zip(text, widths):
        step = width / radius
        mid = angle + direction * step / 2.0
        px = cx + math.sin(mid) * radius
        py = cy - math.cos(mid) * radius

        box = int(max(font.size * 2.2, width * 2.4))
        glyph = Image.new("RGBA", (box, box), (0, 0, 0, 0))
        ImageDraw.Draw(glyph).text((box / 2, box / 2), char, font=font,
                                   fill=fill, anchor="mm")
        rotated = glyph.rotate(-math.degrees(mid) + (180 if bottom else 0),
                               resample=Image.BICUBIC)
        image.alpha_composite(rotated, (int(px - box / 2), int(py - box / 2)))
        angle += direction * step


def region_luma(image: Image.Image, box: tuple[int, int, int, int]) -> float:
    """Average brightness of an area, used to decide ink colour."""
    left, top, right, bottom = (int(v) for v in box)
    left, top = max(0, left), max(0, top)
    right, bottom = min(image.width, right), min(image.height, bottom)
    if right <= left or bottom <= top:
        return 0.5
    patch = image.convert("RGB").crop((left, top, right, bottom)).resize((16, 16))
    pixels = list(patch.getdata())
    total = sum(0.2126 * r + 0.7152 * g + 0.0722 * b for r, g, b in pixels)
    return total / (len(pixels) * 255.0)


def wrap_to_lines(text: str, role: str, size: int, max_width: float,
                  max_lines: int = 2, tracking: float = 0.0) -> list[str]:
    font = get_font(role, size)
    if text_width(text, font, tracking) <= max_width or max_lines <= 1:
        return [text]
    words, lines, current = text.split(" "), [], ""
    for word in words:
        candidate = f"{current} {word}".strip()
        if text_width(candidate, font, tracking) <= max_width or not current:
            current = candidate
        else:
            lines.append(current)
            current = word
            if len(lines) == max_lines - 1:
                break
    tail = " ".join(words[sum(len(l.split(" ")) for l in lines):]).strip()
    lines.append(tail or current)
    return lines[:max_lines]
