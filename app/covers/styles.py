"""Label styles.

Three imaginary record labels. The archetype and palette change per album, but
the label decides the typography, the print treatment and how loud the whole
thing is — which is what makes a shelf of generated covers read as a series
instead of a pile of unrelated pictures.
"""
from dataclasses import dataclass


@dataclass(frozen=True)
class Style:
    id: str
    name: str
    title_role: str        # font role for the album title
    label_role: str        # font role for the small artist line
    title_scale: float     # share of the cover width
    caps: bool
    grain: float           # 0..1 opacity of the film grain layer
    vignette: float
    inner_border: bool
    misregister: float     # channel offset in pixels at 1024, 0 = off
    scrim: float           # darkening under the type block


STYLES: dict[str, Style] = {
    "modern": Style(
        id="modern", name="Modernist",
        title_role="sans", label_role="sans_bold",
        title_scale=0.052, caps=False,
        grain=0.05, vignette=0.26, inner_border=True, misregister=0.0, scrim=0.5,
    ),
    "jazz": Style(
        id="jazz", name="Hard Bop",
        title_role="display", label_role="sans_bold",
        title_scale=0.098, caps=True,
        grain=0.075, vignette=0.3, inner_border=False, misregister=0.0, scrim=0.82,
    ),
    "riso": Style(
        id="riso", name="Riso",
        title_role="display_alt", label_role="sans_bold",
        title_scale=0.082, caps=True,
        grain=0.16, vignette=0.2, inner_border=False, misregister=3.5, scrim=0.0,
    ),
}

STYLE_IDS = tuple(STYLES.keys())


def resolve(style: str | None, rng=None) -> Style:
    """`random` picks per album, which is what auto-generation uses so a mixed
    library does not end up looking like one long series."""
    if style in STYLES:
        return STYLES[style]
    if style in (None, "", "random") and rng is not None:
        return STYLES[STYLE_IDS[int(rng.integers(0, len(STYLE_IDS)))]]
    return STYLES["modern"]
