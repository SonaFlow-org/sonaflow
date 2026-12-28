"""Identity and randomness.

An album is the unit of art: every track of the same album resolves to the same
`album_key`, so they share one cover. The key feeds a 64-bit hash which seeds a
numpy Generator — same album, same picture, forever, on any machine.

`Traits` carries what the CLAP embedding says about the sound. Without an
embedding the traits are derived from the hash instead, so generation never
depends on the model being installed.
"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from typing import TYPE_CHECKING

# numpy is render-only; covers_store and the library listing import this
# module for album_key alone, so the heavy import must stay lazy.
if TYPE_CHECKING:
    import numpy as np

_FNV64_OFFSET = 0xCBF29CE484222325
_FNV64_PRIME = 0x100000001B3
_MASK64 = 0xFFFFFFFFFFFFFFFF

_WS = re.compile(r"\s+")
_TRIM = re.compile(r"^[\s\-_.,;:!\[\](){}#*/\\|]+|[\s\-_.,;:!\[\](){}#*/\\|]+$")


def _norm(text: str | None) -> str:
    if not text:
        return ""
    s = unicodedata.normalize("NFKC", str(text)).casefold()
    s = _WS.sub(" ", s).strip()
    return _TRIM.sub("", s)


from text_utils import split_filename  # noqa: F401  (re-exported for covers.meta)


def album_key(artist: str | None, album: str | None, folder_path: str | None,
              rel_path: str | None, filename: str | None = None) -> str:
    """Group tracks that should share one cover.

    artist+album when tagged; the containing folder otherwise, because an album
    without album tags is still one release. The artist is part of the folder
    key, so a folder of unrelated singles does not collapse into a single
    picture — and when the tag is empty we take the artist off the file name for
    exactly that reason. Only a track with no artist anywhere falls through to
    the folder, which is the "01.mp3, 02.mp3" album case.
    """
    a, al = _norm(artist), _norm(album)
    if not a:
        a = _norm(split_filename(filename)[0])
    if al:
        return f"a:{a}\x1f{al}"
    folder = _norm(folder_path)
    if folder and a:
        return f"f:{a}\x1f{folder}"
    # No artist and no album: a folder full of singles, not a release.
    # Grouping those by folder gave one picture to fifty unrelated tracks.
    return f"t:{_norm(rel_path)}"


def fnv1a64(text: str) -> int:
    h = _FNV64_OFFSET
    for byte in text.encode("utf-8", "replace"):
        h = ((h ^ byte) * _FNV64_PRIME) & _MASK64
    return h


def seed_of(key: str, salt: str = "") -> int:
    return fnv1a64(f"{key}\x1e{salt}") if salt else fnv1a64(key)


def rng_for(seed: int) -> np.random.Generator:
    import numpy as np
    return np.random.default_rng(seed & _MASK64)


@dataclass(frozen=True)
class Traits:
    """Sound described in four numbers, each in [0, 1].

    mood       0 dark / 1 bright
    energy     0 calm / 1 driving
    density    0 sparse / 1 busy
    warmth     0 cold / 1 warm
    source     where the numbers came from: "clap" | "hash"
    """
    mood: float = 0.5
    energy: float = 0.5
    density: float = 0.5
    warmth: float = 0.5
    source: str = "hash"

    @property
    def from_audio(self) -> bool:
        return self.source == "clap"


def _unit(value: float, lo: float, hi: float) -> float:
    if hi <= lo:
        return 0.5
    return float(min(1.0, max(0.0, (value - lo) / (hi - lo))))


def traits_from_hash(seed: int) -> Traits:
    r = rng_for(seed ^ 0x9E3779B97F4A7C15)
    return Traits(
        mood=float(r.random()), energy=float(r.random()),
        density=float(r.random()), warmth=float(r.random()),
        source="hash",
    )


def traits_from_vectors(vectors: list[np.ndarray], seed: int,
                        xy: tuple[float, float] | None = None,
                        xy_bounds: tuple[float, float, float, float] | None = None) -> Traits:
    """Album traits from the CLAP data of its tracks.

    Only mood and energy come from the audio, via the Galaxy projection already
    stored per track. Warmth and density come from the hash on purpose: a
    projection of a normalised 512-d vector onto an arbitrary axis barely moves
    off 0.5, so deriving them "from the sound" produced a constant — and a
    constant warmth meant every warm palette in the set was unreachable.
    """
    import numpy as np
    vecs = [v for v in vectors if v is not None and v.size]
    if not vecs or xy is None or xy_bounds is None:
        return traits_from_hash(seed)

    centroid = np.mean(np.stack(vecs).astype(np.float32), axis=0)
    if float(np.linalg.norm(centroid)) <= 0:
        return traits_from_hash(seed)

    x0, x1, y0, y1 = xy_bounds
    r = rng_for(seed ^ 0x9E3779B97F4A7C15)
    return Traits(
        mood=_unit(xy[0], x0, x1),
        energy=_unit(xy[1], y0, y1),
        density=float(r.random()),
        warmth=float(r.random()),
        source="clap",
    )
