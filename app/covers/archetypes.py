"""The eleven ways a cover can look.

An archetype is picked by the album hash, so the choice is stable and the shelf
stays varied. Each one returns an RGBA layer to composite over the background,
except `diecut`, which is opaque because the sleeve *is* the picture.

Two families live here: geometry, drawn with PIL at 2x and downsampled for clean
edges, and fields, computed in numpy by `noise` and coloured through a palette
ramp. Geometry reads at 192px; fields carry the detail at 1024.
"""
import math
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageDraw

from . import dbg
from . import noise as nz
from .fonts import font as get_font
from .palettes import Palette
from .typography import arc_text, clean_text

SS = 2  # supersampling factor for geometry


@dataclass(frozen=True)
class DrawContext:
    artist: str = ""
    title: str = ""
    brand: str = ""


def _layer(size: int) -> Image.Image:
    return Image.new("RGBA", (size, size), (0, 0, 0, 0))


def _downsample(image: Image.Image, size: int) -> Image.Image:
    return image.resize((size, size), Image.LANCZOS) if image.width != size else image


def _rgba(color, alpha: int = 255):
    return (color[0], color[1], color[2], alpha)


def _ramp(palette: Palette, rng: np.random.Generator) -> np.ndarray:
    """256-entry lookup built from the palette, used to colour a scalar field."""
    stops = [palette.ground, *palette.tones]
    if rng.random() < 0.5:
        stops = list(reversed(stops))
    if rng.random() < 0.35:
        stops = stops[:3]
    positions = np.linspace(0.0, 255.0, len(stops))
    table = np.zeros((256, 3), dtype=np.float32)
    axis = np.arange(256, dtype=np.float32)
    for channel in range(3):
        table[:, channel] = np.interp(axis, positions, [s[channel] for s in stops])
    return table.astype(np.uint8)


def colorize(field: np.ndarray, palette: Palette, rng: np.random.Generator,
             bands: int = 0) -> Image.Image:
    values = np.clip(field, 0.0, 1.0)
    if bands > 1:
        values = np.floor(values * bands) / max(1, bands - 1)
        values = np.clip(values, 0.0, 1.0)
    index = (values * 255.0).astype(np.uint8)
    return Image.fromarray(_ramp(palette, rng)[index], mode="RGB").convert("RGBA")


# --------------------------------------------------------------------------
# geometry
# --------------------------------------------------------------------------

def rings(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    big = size * SS
    layer = _layer(big)
    draw = ImageDraw.Draw(layer)
    tones = palette.contrast_tones()
    cx, cy = (rng.uniform(0.32, 0.68) * big for _ in range(2))
    radius = big * rng.uniform(0.6, 0.95)
    while radius > big * 0.02:
        width = big * rng.uniform(0.006, 0.036 + traits.density * 0.02)
        color = _rgba(tones[int(rng.integers(0, len(tones)))], int(rng.uniform(180, 255)))
        box = (cx - radius, cy - radius, cx + radius, cy + radius)
        if rng.random() < 0.32:
            start = rng.uniform(0, 360)
            draw.arc(box, start, start + rng.uniform(45, 310), fill=color, width=int(width))
        else:
            draw.ellipse(box, outline=color, width=max(1, int(width)))
        radius -= width + big * rng.uniform(0.004, 0.026)
    return _downsample(layer, size)


def moire(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    big = size * SS
    layer = _layer(big)
    draw = ImageDraw.Draw(layer)
    base = rng.uniform(0, math.pi)
    delta = rng.uniform(0.03, 0.09)
    # Below roughly 1.5% of the frame the interference stops reading as moiré at
    # thumbnail size and turns into noise.
    gap = big * rng.uniform(0.017, 0.032)
    width = max(1, int(gap * rng.uniform(0.32, 0.5)))
    for index, angle in enumerate((base, base + delta)):
        color = _rgba(palette.tone(index * 2), 210 if index else 245)
        sin_a, cos_a = math.sin(angle), math.cos(angle)
        offset = -big
        while offset < big * 2:
            x0 = big / 2 + (-big * 2) * cos_a - (offset - big / 2) * sin_a
            y0 = big / 2 + (-big * 2) * sin_a + (offset - big / 2) * cos_a
            x1 = big / 2 + (big * 2) * cos_a - (offset - big / 2) * sin_a
            y1 = big / 2 + (big * 2) * sin_a + (offset - big / 2) * cos_a
            draw.line((x0, y0, x1, y1), fill=color, width=width)
            offset += gap
    return _downsample(layer, size)


def rose(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    big = size * SS
    layer = _layer(big)
    draw = ImageDraw.Draw(layer)
    tones = palette.contrast_tones()
    cx, cy = big / 2, big * rng.uniform(0.44, 0.56)
    count = int(rng.integers(110, 260))
    inner = big * rng.uniform(0.08, 0.17)
    reach = big * rng.uniform(0.3, 0.44)
    harmonics = rng.uniform([1, 3, 7], [4, 9, 17])
    phases = rng.uniform(0, 6.28, 3)
    for i in range(count):
        angle = i / count * math.tau
        amp = sum(math.sin(angle * h + p) / (k + 1.4)
                  for k, (h, p) in enumerate(zip(harmonics, phases)))
        amp = max(0.05, (amp + 1.6) / 3.2)
        length = inner + amp * reach
        color = _rgba(tones[i % len(tones)], int(175 + amp * 80))
        width = max(1, int(math.tau * inner / count * rng.uniform(0.6, 1.4)))
        draw.line((cx + math.cos(angle) * inner, cy + math.sin(angle) * inner,
                   cx + math.cos(angle) * length, cy + math.sin(angle) * length),
                  fill=color, width=width)
    return _downsample(layer, size)


def bars(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    big = size * SS
    layer = _layer(big)
    draw = ImageDraw.Draw(layer)
    tones = palette.contrast_tones()
    count = int(rng.integers(14, 20 + int(traits.density * 40)))
    step = big / count
    base = big * rng.uniform(0.6, 0.8)
    h1, h2 = rng.uniform(2, 7), rng.uniform(5, 15)
    p1, p2 = rng.uniform(0, 6.28, 2)
    for i in range(count):
        t = i / count
        amp = (math.sin(t * h1 * math.pi + p1) * 0.6 + math.sin(t * h2 * math.pi + p2) * 0.4 + 1) / 2
        height = big * 0.08 + amp * big * 0.5
        color = tones[i % len(tones)]
        left = i * step + step * 0.09
        draw.rectangle((left, base - height, left + step * 0.82, base),
                       fill=_rgba(color, int(210 + amp * 45)))
        draw.rectangle((left, base, left + step * 0.82, base + height * 0.38),
                       fill=_rgba(color, 42))
    draw.line((0, base, big, base), fill=(255, 255, 255, 70), width=max(1, int(big * 0.002)))
    return _downsample(layer, size)


def sliced(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    big = size * SS
    disc = _layer(big)
    draw = ImageDraw.Draw(disc)
    cx = cy = big / 2
    radius = big * rng.uniform(0.28, 0.4)
    for i in range(int(radius), 0, -max(1, int(big * 0.004))):
        t = 1.0 - i / radius
        color = palette.tone(int(t * 3.99))
        draw.ellipse((cx - i, cy - i, cx + i, cy + i), fill=_rgba(color, 255))
    disc = _downsample(disc, size)

    out = _layer(size)
    slabs = int(rng.integers(7, 16))
    y = 0
    for _ in range(slabs):
        height = int(size / slabs * rng.uniform(0.7, 1.35))
        if y >= size:
            break
        height = min(height, size - y)
        shift = int(rng.uniform(-0.13, 0.13) * size) if rng.random() < 0.62 else 0
        out.alpha_composite(disc.crop((0, y, size, y + height)), (shift, y))
        y += height
    return out


def misregister(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    big = size * SS
    shapes = ("circle", "square", "triangle", "cross")
    kind = shapes[int(rng.integers(0, len(shapes)))]
    cx, cy = big / 2, big * rng.uniform(0.42, 0.55)
    radius = big * rng.uniform(0.23, 0.33)

    plates = []
    for index in range(3):
        plate = _layer(big)
        draw = ImageDraw.Draw(plate)
        dx = (index - 1) * big * rng.uniform(0.012, 0.032)
        dy = (index - 1) * big * rng.uniform(0.006, 0.024)
        x, y = cx + dx, cy + dy
        color = _rgba(palette.tone(index), 235)
        if kind == "circle":
            draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=color)
        elif kind == "square":
            draw.rectangle((x - radius, y - radius, x + radius, y + radius), fill=color)
        elif kind == "triangle":
            draw.polygon([(x, y - radius), (x + radius * 0.92, y + radius * 0.7),
                          (x - radius * 0.92, y + radius * 0.7)], fill=color)
        else:
            thick = radius * 0.34
            draw.rectangle((x - thick, y - radius, x + thick, y + radius), fill=color)
            draw.rectangle((x - radius, y - thick, x + radius, y + thick), fill=color)
        plates.append(_downsample(plate, size))

    out = _layer(size)
    for plate in plates:
        out = Image.alpha_composite(out, plate)

    # torn scanlines: slices of what is already drawn, shoved sideways
    snapshot = out.copy()
    for _ in range(int(rng.integers(3, 8))):
        y = int(rng.uniform(0, size * 0.92))
        height = max(2, int(size * rng.uniform(0.012, 0.055)))
        shift = int(rng.uniform(-0.09, 0.09) * size)
        strip = snapshot.crop((0, y, size, min(size, y + height)))
        out.paste(strip, (shift, y))
    return out


def diecut(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    """Sleeve with a punched hole and the record showing through. Opaque: this
    archetype replaces the background instead of sitting on it."""
    big = size * SS
    # The sleeve is card stock, not a flat fill: a soft diagonal wash keeps it
    # from looking like a coloured rectangle with a circle on top.
    sleeve_top = np.array(palette.tone(0), dtype=np.float32)
    sleeve_bottom = np.array(palette.tone(1), dtype=np.float32) * 0.72 + sleeve_top * 0.28
    ramp = np.linspace(0.0, 1.0, big, dtype=np.float32)[:, None, None]
    board = sleeve_top * (1.0 - ramp) + sleeve_bottom * ramp
    board = np.repeat(board, big, axis=1)
    sleeve = Image.fromarray(np.clip(board, 0, 255).astype(np.uint8), "RGB").convert("RGBA")
    draw = ImageDraw.Draw(sleeve)

    cx, cy = big / 2, big * rng.uniform(0.43, 0.48)
    hole = big * rng.uniform(0.33, 0.4)

    # drop shadow, then the record
    for step in range(6, 0, -1):
        spread = hole + step * big * 0.004
        draw.ellipse((cx - spread, cy - spread + big * 0.006,
                      cx + spread, cy + spread + big * 0.006),
                     fill=(0, 0, 0, 12))
    draw.ellipse((cx - hole, cy - hole, cx + hole, cy + hole), fill=(12, 12, 14, 255))

    groove_color = (255, 255, 255, 22)
    radius = hole * 0.985
    while radius > hole * 0.42:
        draw.ellipse((cx - radius, cy - radius, cx + radius, cy + radius),
                     outline=groove_color, width=max(1, int(big * 0.0015)))
        radius -= big * rng.uniform(0.005, 0.011)

    # The label is the only place text lives on this archetype, so it gets the
    # brightest tone in the set and enough room to actually read.
    label_radius = hole * 0.46
    label_color = max(palette.tones, key=lambda c: 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2])
    draw.ellipse((cx - label_radius, cy - label_radius, cx + label_radius, cy + label_radius),
                 fill=_rgba(label_color))
    draw.ellipse((cx - label_radius, cy - label_radius, cx + label_radius, cy + label_radius),
                 outline=(0, 0, 0, 40), width=max(1, int(big * 0.002)))
    draw.ellipse((cx - big * 0.011, cy - big * 0.011, cx + big * 0.011, cy + big * 0.011),
                 fill=(12, 12, 14, 255))

    sleeve = _downsample(sleeve, size)

    # sheen across the vinyl, then the label text
    gloss = _layer(size)
    gdraw = ImageDraw.Draw(gloss)
    scx, scy, shole = cx / SS, cy / SS, hole / SS
    for i in range(int(shole * 2)):
        t = i / max(1, shole * 2)
        alpha = int(26 * math.sin(t * math.pi * 2.2) ** 2)
        if alpha:
            gdraw.line((scx - shole + i, scy - shole, scx - shole + i + shole, scy + shole),
                       fill=(255, 255, 255, alpha), width=2)
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).ellipse((scx - shole, scy - shole, scx + shole, scy + shole), fill=255)
    sleeve.alpha_composite(Image.composite(gloss, _layer(size), mask))

    light_label = (0.2126 * label_color[0] + 0.7152 * label_color[1]
                   + 0.0722 * label_color[2]) > 140
    ink = (12, 12, 14, 255) if light_label else (250, 250, 252, 255)
    label_r = label_radius / SS
    top_text = clean_text(ctx.artist or ctx.title, max_len=22).upper()
    if top_text:
        arc_text(sleeve, top_text, (scx, scy), label_r * 0.73,
                 get_font("sans_bold", max(9, int(size * 0.034))), ink,
                 tracking=size * 0.0022)
    if ctx.brand:
        arc_text(sleeve, ctx.brand, (scx, scy), label_r * 0.72,
                 get_font("mono", max(9, int(size * 0.027))), (*ink[:3], 205),
                 bottom=True, tracking=size * 0.0012)
    return sleeve


# --------------------------------------------------------------------------
# fields
# --------------------------------------------------------------------------

def contour(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    field = nz.domain_warp(size, rng, strength=0.25 + traits.energy * 0.3)
    bands = int(4 + traits.density * 9)
    dbg("contour bands=%d", bands)
    return colorize(field, palette, rng, bands=bands)


def marble(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    field = nz.domain_warp(size, rng, strength=0.35 + traits.energy * 0.45, octaves=5)
    return colorize(field, palette, rng)


def culture(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    steps = int(1200 + traits.density * 1400)
    field = nz.reaction_diffusion(size, rng, steps=steps)
    return colorize(field, palette, rng, bands=0 if rng.random() < 0.6 else 5)


def silk(size: int, rng, palette: Palette, traits, ctx: DrawContext) -> Image.Image:
    field = nz.flow_field(size, rng,
                          particles=int(28000 + traits.density * 40000),
                          steps=int(50 + traits.energy * 60))
    return colorize(field, palette, rng)


ARCHETYPES = {
    "rings": rings,
    "moire": moire,
    "rose": rose,
    "bars": bars,
    "sliced": sliced,
    "misregister": misregister,
    "diecut": diecut,
    "contour": contour,
    "marble": marble,
    "culture": culture,
    "silk": silk,
}

# Archetypes that paint the whole frame themselves.
OPAQUE = {"diecut", "contour", "marble", "culture", "silk"}

ARCHETYPE_IDS = tuple(ARCHETYPES.keys())
