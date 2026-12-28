import re

# "03. Artist - Title.mp3" -> ("Artist", "Title")
_SEPARATORS = (" - ", " – ", " — ")
_SITE_SUFFIX = re.compile(r"[\(\[]\s*(?:www\.)?[\w-]+\.(?:fm|net|ru|com|org|me|tk)\s*[\)\]]\s*$", re.I)
_TRACK_INDEX = re.compile(r"^\d{1,3}[\s.\-_]+")


def split_filename(filename: str | None) -> tuple[str, str]:
    """Artist and title read off a file name.

    File names routinely survive the encoding damage that ruined the tags, so
    this is the fallback for anything that has to be shown to a human.
    """
    if not filename:
        return "", ""
    stem = str(filename).rsplit(".", 1)[0].replace("_", " ")
    stem = _TRACK_INDEX.sub("", _SITE_SUFFIX.sub("", stem).strip())
    for separator in _SEPARATORS:
        if separator in stem:
            left, _, right = stem.partition(separator)
            return left.strip(), right.strip()
    return "", stem


def printable_tag(text: str | None) -> bool:
    """False for tags whose encoding was destroyed on write.

    Those arrive as literal "???????" — no repair can bring them back, and
    showing them is worse than showing the file name instead.
    """
    if not text:
        return False
    text = str(text)
    if text.count("?") > len(text) * 0.3:
        return False
    alnum = sum(1 for c in text if c.isalnum())
    return alnum >= 2 and alnum >= len(text) * 0.35


def usable_tag(raw: str | None) -> str:
    """Healed tag, or an empty string when there is nothing worth showing."""
    if not raw:
        return ""
    healed = heal_text(str(raw)).strip()
    return healed if printable_tag(healed) else ""


def is_cyrillic(text: str) -> bool:
    """Checks if string contains Cyrillic characters."""
    return any('\u0400' <= c <= '\u04FF' for c in text)

# Letters CP1251 text turns into when read as Latin-1.
_HIGH = "\xa8\xaa\xaf\xb2-\xb4\xb8\xba\xbf\xc0-\xff"
_HIGH_WORD = re.compile(f"(?<![A-Za-z{_HIGH}])[{_HIGH}]{{2,}}(?![A-Za-z{_HIGH}])|[{_HIGH}]{{3}}")
_ASCII_LETTER = re.compile("[A-Za-z]")


def _looks_garbled(run: str) -> bool:
    """A broken Cyrillic word is accented letters in a row; "Beyoncé" has a few among plain ones."""
    return bool(_HIGH_WORD.search(run)) or not _ASCII_LETTER.search(run)


def _heal_run(run: str) -> str:
    """Repair a single run of latin-1-encodable chars (CP1251/UTF-8 read as Latin-1)."""
    if not run or not _looks_garbled(run):
        return run
    try:
        b = run.encode('latin-1')
    except UnicodeEncodeError:
        return run
    for enc in ('cp1251', 'utf-8'):
        try:
            healed = b.decode(enc)
        except UnicodeDecodeError:
            continue
        if is_cyrillic(healed):
            return healed
    return run


def heal_text(text: str) -> str:
    """
    Attempts to repair character encoding corruption (mojibake).
    Particularly relevant for CP1251 incorrectly read as Latin-1.

    Heals maximal runs of latin-1-encodable characters independently, so a
    genuine Unicode character in the middle (em dash, smart quotes) no longer
    aborts healing of the mojibake around it — e.g. "OnLine (ã.Õåðñîí) — …"
    now heals to "OnLine (г.Херсон) — …".
    """
    if not text or not isinstance(text, str):
        return text

    # If string already contains Cyrillic — likely valid
    if is_cyrillic(text):
        return text

    out: list[str] = []
    buf: list[str] = []
    for ch in text:
        if ord(ch) <= 0xFF:
            buf.append(ch)
        else:
            if buf:
                out.append(_heal_run("".join(buf)))
                buf = []
            out.append(ch)
    if buf:
        out.append(_heal_run("".join(buf)))
    return "".join(out)
