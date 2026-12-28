"""
Post-ranking of search results.

Providers return tracks in their own default order (which can be suboptimal,
placing remixes/covers ahead of original versions). We process each track via
difflib and re-sort them.

Primary signal: similarity of "artist + title" to normalized query.
Bonuses/Penalties:
  + Exact match on artist
  + Sufficient duration (filters teasers < 30 sec)
  - Negative marker words (cover, remix, karaoke, instrumental, slowed, reverb)
    unless present in the search query itself
"""
from __future__ import annotations

import re
from difflib import SequenceMatcher

from models import Track

# Negative marker terms penalizing irrelevant track types unless present in query
_NEGATIVE_MARKERS = {
    "cover", "karaoke", "instrumental", "remix", "edit",
    "slowed", "reverb", "sped up", "nightcore", "tutorial",
    "lesson", "подкаст", "podcast", "minus", "минус",
}

# Common noise patterns in track titles removed prior to fuzzy matching
_NOISE_PATTERNS = [
    r"\b(official|music|lyric|lyrics)\s*(video|audio|clip|visualizer|mv)\b",
    r"\b(hd|hq|4k|8k|1080p|720p)\b",
    r"\b(remaster(ed)?|remastered version)\b",
    r"\bfeat\.?\s+[^)\]]+",     # Remove "feat. artist"
    r"\bft\.?\s+[^)\]]+",
    r"[\(\[\{][^)\]\}]*(official|audio|video|lyrics?|live|version)[^)\]\}]*[\)\]\}]",
    r"[\(\[\{][^)\]\}]*(prod\.?\s+by)[^)\]\}]*[\)\]\}]",
]
_NOISE_RE = [re.compile(p, re.IGNORECASE) for p in _NOISE_PATTERNS]

_MULTISPACE = re.compile(r"\s+")
_PUNCT = re.compile(r"[^\w\s\-']", re.UNICODE)


def _normalize(s: str) -> str:
    if not s:
        return ""
    s = s.lower()
    for r in _NOISE_RE:
        s = r.sub(" ", s)
    s = _PUNCT.sub(" ", s)
    s = _MULTISPACE.sub(" ", s).strip()
    return s


def score_track(query: str, track: Track) -> float:
    """
    Return relevance score in range ~[0..1.5], higher = more relevant.
    Designed for relative ranking comparison between tracks.
    """
    if not query or not track.title:
        return 0.0

    q = _normalize(query)
    t = _normalize(f"{track.artist or ''} {track.title}".strip())
    t_title = _normalize(track.title or "")
    t_artist = _normalize(track.artist or "")

    # Primary signal: fuzzy similarity artist+title
    base = SequenceMatcher(None, q, t).ratio()

    # Title match bonus
    tokens_q = set(q.split())
    tokens_tt = set(t_title.split())
    tokens_ta = set(t_artist.split())

    # Count matching query tokens present in track
    common = tokens_q & (tokens_tt | tokens_ta)
    coverage = len(common) / max(1, len(tokens_q))

    # Artist match bonus
    artist_bonus = 0.0
    if tokens_q & tokens_ta:
        artist_bonus = 0.15

    # Penalty for negative marker words not requested in query
    penalty = 0.0
    t_all = t_title + " " + t_artist
    for marker in _NEGATIVE_MARKERS:
        if marker in t_all and marker not in q:
            penalty += 0.15

    # Short track penalty (< 30s previews)
    if track.duration and track.duration < 30:
        penalty += 0.3

    # Composite score: 60% fuzzy + 40% token coverage + bonuses - penalties
    score = base * 0.6 + coverage * 0.4 + artist_bonus - penalty
    return max(0.0, score)


def rerank(query: str, tracks: list[Track]) -> list[Track]:
    """Return new list sorted by descending score."""
    if not tracks:
        return tracks
    scored = [(score_track(query, t), i, t) for i, t in enumerate(tracks)]
    # Stable sort by score desc, fallback to original index
    scored.sort(key=lambda x: (-x[0], x[1]))
    return [t for _, _, t in scored]

