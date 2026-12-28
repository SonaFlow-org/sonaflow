"""Colour.

Palettes are curated, not random: a hand-picked set guarantees every cover is
at least in good taste, while the traits decide which set fits the sound and
the hash picks within it. Hue drift and saturation scaling then make two albums
from the same set look related but never identical.
"""
import colorsys
from dataclasses import dataclass

import numpy as np

RGB = tuple[int, int, int]

# (hue 0-360, saturation 0-100, lightness 0-100)
HSL = tuple[float, float, float]


@dataclass(frozen=True)
class Palette:
    id: str
    ground: RGB
    tones: tuple[RGB, ...]
    dark_ground: bool

    def tone(self, index: int) -> RGB:
        return self.tones[index % len(self.tones)]

    def contrast_tones(self) -> tuple[RGB, ...]:
        """Tones ordered by how far they sit from the ground in brightness.

        Shapes drawn straight off `tones` can land a mid-tone on a mid-ground
        and disappear; drawing from this order keeps the figure readable at
        thumbnail size."""
        ground = _luma(self.ground)
        return tuple(sorted(self.tones, key=lambda c: -abs(_luma(c) - ground)))


# mood: which end of the bright/dark axis the set belongs to.
# warm: which end of the cold/warm axis.
_SETS: tuple[tuple[str, float, float, HSL, tuple[HSL, ...]], ...] = (
    ("night-drone",  0.10, 0.25, (224, 18,  9), ((214, 42, 34), (198, 54, 48), (176, 30, 62), (236, 26, 22))),
    ("iron-blue",    0.18, 0.20, (212, 14, 14), ((206, 38, 40), (194, 44, 56), (24,  52, 58), (210, 20, 26))),
    ("violet-dusk",  0.22, 0.45, (268, 24, 14), ((280, 44, 42), (318, 48, 52), (230, 46, 44), (300, 26, 72))),
    ("obsidian",     0.08, 0.50, (12,  12, 10), ((8,   44, 34), (26,  56, 46), (0,   30, 22), (18,  36, 66))),
    ("ember",        0.45, 0.90, (16,  26, 12), ((12,  72, 48), (30,  84, 56), (352, 58, 44), (38,  64, 66))),
    ("blue-note",    0.50, 0.70, (220, 30, 12), ((196, 72, 52), (38,  88, 58), (8,   68, 50), (210, 24, 80))),
    ("oxide",        0.40, 0.95, (22,  34, 26), ((16,  64, 44), (36,  70, 54), (6,   48, 36), (42,  36, 72))),
    ("moss-tape",    0.48, 0.55, (96,  16, 20), ((92,  32, 42), (72,  38, 56), (40,  44, 62), (140, 18, 74))),
    ("sea-glass",    0.72, 0.35, (186, 16, 88), ((188, 38, 52), (168, 32, 64), (204, 24, 38), (152, 26, 74))),
    ("paper-clay",   0.78, 0.80, (34,  20, 90), ((18,  42, 58), (10,  36, 44), (186, 22, 46), (32,  30, 74))),
    ("mono-flag",    0.60, 0.40, (220, 8,  16), ((220, 6,  72), (220, 5,  44), (4,   72, 50), (220, 7,  90))),
    ("acid-riso",    0.92, 0.75, (52,  90, 62), ((338, 82, 58), (196, 84, 50), (268, 58, 48), (20,  88, 60))),
    ("chlorine",     0.88, 0.30, (168, 64, 58), ((196, 72, 44), (86,  58, 56), (214, 44, 32), (46,  80, 66))),
    ("solar-print",  0.85, 0.95, (44,  84, 66), ((14,  86, 54), (348, 72, 50), (206, 60, 40), (32,  92, 72))),
    # Filling the gaps in the mood/warmth grid: without these the middle of the
    # map has nowhere to go but the same two or three sets.
    ("ultramarine",  0.30, 0.15, (228, 52, 22), ((222, 64, 46), (206, 48, 66), (16,  44, 60), (232, 30, 84))),
    ("cherry-ink",   0.28, 0.78, (344, 44, 18), ((350, 62, 42), (12,  70, 52), (322, 40, 62), (28,  40, 78))),
    ("graphite-mint",0.35, 0.35, (200, 10, 24), ((166, 40, 54), (188, 22, 70), (206, 14, 40), (150, 30, 78))),
    ("sunbaked",     0.62, 0.88, (28,  46, 40), ((22,  72, 56), (38,  78, 64), (8,   56, 44), (46,  50, 80))),
    ("cobalt-pop",   0.68, 0.62, (216, 58, 34), ((210, 74, 52), (28,  86, 58), (192, 50, 70), (240, 34, 82))),
    ("peach-dust",   0.80, 0.62, (18,  44, 82), ((10,  62, 62), (200, 34, 52), (34,  56, 70), (348, 38, 74))),
    ("tangerine",    0.95, 0.55, (26,  92, 60), ((188, 72, 46), (14,  84, 52), (44,  90, 68), (204, 40, 32))),
)


def hsl_to_rgb(h: float, s: float, lightness: float) -> RGB:
    r, g, b = colorsys.hls_to_rgb((h % 360.0) / 360.0,
                                  min(1.0, max(0.0, lightness / 100.0)),
                                  min(1.0, max(0.0, s / 100.0)))
    return int(r * 255 + 0.5), int(g * 255 + 0.5), int(b * 255 + 0.5)


def _luma(rgb: RGB) -> float:
    r, g, b = (c / 255.0 for c in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def palette_for(traits, rng: np.random.Generator) -> Palette:
    """Pick the set whose mood/warmth sits closest to the sound, then drift it."""
    scores = [
        (abs(mood - traits.mood) * 1.6 + abs(warm - traits.warmth) * 0.9, i)
        for i, (_, mood, warm, _, _) in enumerate(_SETS)
    ]
    scores.sort()
    # Weighted pick among the five nearest sets. Taking only the closest one
    # made a quarter of the library land on the same green: embeddings cluster
    # hard in the middle of the map, so proximity alone is not enough variety.
    candidates = scores[:5]
    weights = np.array([0.32, 0.24, 0.19, 0.14, 0.11][:len(candidates)])
    pick = candidates[int(rng.choice(len(candidates), p=weights / weights.sum()))][1]
    name, _, _, ground, tones = _SETS[pick]

    hue_drift = float(rng.uniform(-26, 26))
    sat_scale = 0.86 + traits.energy * 0.42
    light_shift = (traits.mood - 0.5) * 8.0

    def conv(c: HSL) -> RGB:
        h, s, lightness = c
        return hsl_to_rgb(h + hue_drift, min(96.0, s * sat_scale), lightness + light_shift)

    ground_rgb = conv(ground)
    return Palette(
        id=name,
        ground=ground_rgb,
        tones=tuple(conv(t) for t in tones),
        dark_ground=_luma(ground_rgb) < 0.45,
    )


def palette_from_colors(colors: list[RGB], name: str = "inherit") -> Palette:
    """Build a palette out of an existing cover's dominant colours, so an album
    without art still belongs to the artist's shelf."""
    if not colors:
        raise ValueError("no colors")
    ordered = sorted(colors, key=_luma)
    ground = ordered[0]
    tones = ordered[1:5] or [ordered[0]]
    while len(tones) < 4:
        tones.append(tones[len(tones) % len(tones)])
    return Palette(id=name, ground=ground, tones=tuple(tones[:4]),
                   dark_ground=_luma(ground) < 0.45)


def dominant_colors(image, count: int = 5) -> list[RGB]:
    """Median-cut quantisation — cheap, and good enough to read a cover's mood."""
    small = image.convert("RGB").resize((96, 96))
    quant = small.quantize(colors=count, method=2)
    palette = quant.getpalette() or []
    counts = sorted(quant.getcolors() or [], reverse=True)
    out: list[RGB] = []
    for _, idx in counts[:count]:
        base = idx * 3
        if base + 2 < len(palette):
            out.append((palette[base], palette[base + 1], palette[base + 2]))
    return out
