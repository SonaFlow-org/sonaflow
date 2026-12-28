"""Scalar fields.

Everything here returns a float32 array in [0, 1] shaped (size, size). These are
the expensive part of a cover, so they run at a reduced resolution and get
upscaled — a warped-noise field carries no detail worth computing at 1024, and
reaction-diffusion at full size would cost twenty seconds instead of two.
"""
import numpy as np
from PIL import Image

from . import dbg


def _resize(field: np.ndarray, size: int) -> np.ndarray:
    if field.shape[0] == size:
        return field
    img = Image.fromarray(field.astype(np.float32), mode="F")
    return np.asarray(img.resize((size, size), Image.BICUBIC), dtype=np.float32)


def _normalize(field: np.ndarray) -> np.ndarray:
    lo, hi = float(field.min()), float(field.max())
    if hi - lo < 1e-6:
        return np.zeros_like(field, dtype=np.float32)
    return ((field - lo) / (hi - lo)).astype(np.float32)


def box_blur(field: np.ndarray, radius: int) -> np.ndarray:
    """Separable running-sum blur. Two passes approximate a gaussian closely
    enough for artwork and cost a fraction of a real convolution."""
    if radius < 1:
        return field
    out = field.astype(np.float32)
    for _ in range(2):
        padded = np.pad(out, ((radius, radius), (0, 0)), mode="wrap")
        cumulative = np.cumsum(padded, axis=0, dtype=np.float32)
        out = (cumulative[2 * radius:] - cumulative[:-2 * radius]) / (2 * radius)
        out = out.T
        padded = np.pad(out, ((radius, radius), (0, 0)), mode="wrap")
        cumulative = np.cumsum(padded, axis=0, dtype=np.float32)
        out = ((cumulative[2 * radius:] - cumulative[:-2 * radius]) / (2 * radius)).T
    return out


def value_noise(size: int, cells: int, rng: np.random.Generator) -> np.ndarray:
    """Smooth noise from an interpolated random lattice. Tiles seamlessly, which
    keeps the edges of a square cover from looking cut off."""
    cells = max(2, int(cells))
    lattice = rng.random((cells + 1, cells + 1)).astype(np.float32)
    lattice[-1, :] = lattice[0, :]
    lattice[:, -1] = lattice[:, 0]
    return _resize(lattice, size)


def fbm(size: int, rng: np.random.Generator, octaves: int = 4,
        base_cells: int = 4, gain: float = 0.5) -> np.ndarray:
    total = np.zeros((size, size), dtype=np.float32)
    amplitude, cells, weight = 1.0, base_cells, 0.0
    for _ in range(max(1, octaves)):
        total += value_noise(size, cells, rng) * amplitude
        weight += amplitude
        amplitude *= gain
        cells *= 2
    return (total / max(weight, 1e-6)).astype(np.float32)


def domain_warp(size: int, rng: np.random.Generator, strength: float = 0.35,
                octaves: int = 4) -> np.ndarray:
    """Noise displaced by noise displaced by noise. This is what produces the
    marbled, liquid look people assume came out of a neural network."""
    work = max(192, size // 3)
    base = fbm(work, rng, octaves=octaves, base_cells=3)
    q_x = fbm(work, rng, octaves=octaves, base_cells=3)
    q_y = fbm(work, rng, octaves=octaves, base_cells=3)

    grid = np.arange(work, dtype=np.float32)
    ys, xs = np.meshgrid(grid, grid, indexing="ij")
    amount = strength * work
    sample_x = np.clip(xs + (q_x - 0.5) * amount, 0, work - 1).astype(np.int32)
    sample_y = np.clip(ys + (q_y - 0.5) * amount, 0, work - 1).astype(np.int32)
    warped = base[sample_y, sample_x]

    r_x = fbm(work, rng, octaves=octaves, base_cells=5)
    r_y = fbm(work, rng, octaves=octaves, base_cells=5)
    sample_x = np.clip(xs + (r_x - 0.5) * amount * 0.6, 0, work - 1).astype(np.int32)
    sample_y = np.clip(ys + (r_y - 0.5) * amount * 0.6, 0, work - 1).astype(np.int32)
    warped = warped[sample_y, sample_x]
    return _resize(_normalize(warped), size)


# Gray-Scott parameter pairs that are known to settle into something worth
# looking at; anything outside these dies out or floods the frame.
_RD_PRESETS = (
    (0.0545, 0.062, "coral"),
    (0.0300, 0.0625, "mitosis"),
    (0.0140, 0.0470, "solitons"),
    (0.0620, 0.0609, "worms"),
    (0.0250, 0.0600, "maze"),
)


def reaction_diffusion(size: int, rng: np.random.Generator,
                       steps: int = 1600) -> np.ndarray:
    work = 224
    feed, kill, name = _RD_PRESETS[int(rng.integers(0, len(_RD_PRESETS)))]
    dbg("reaction-diffusion preset=%s steps=%d", name, steps)

    a = np.ones((work, work), dtype=np.float32)
    b = np.zeros((work, work), dtype=np.float32)
    for _ in range(int(rng.integers(3, 9))):
        cx, cy = rng.integers(8, work - 8, size=2)
        radius = int(rng.integers(4, 12))
        b[cy - radius:cy + radius, cx - radius:cx + radius] = 1.0
    b += (rng.random((work, work)).astype(np.float32) < 0.0006).astype(np.float32)

    def laplacian(field: np.ndarray) -> np.ndarray:
        return (
            np.roll(field, 1, 0) + np.roll(field, -1, 0)
            + np.roll(field, 1, 1) + np.roll(field, -1, 1)
            - 4.0 * field
        )

    da, db, dt = 1.0, 0.5, 1.0
    for _ in range(steps):
        reaction = a * b * b
        a += (da * laplacian(a) - reaction + feed * (1.0 - a)) * dt
        b += (db * laplacian(b) + reaction - (kill + feed) * b) * dt
        np.clip(a, 0.0, 1.0, out=a)
        np.clip(b, 0.0, 1.0, out=b)

    return _resize(_normalize(b), size)


def flow_field(size: int, rng: np.random.Generator, particles: int = 42000,
               steps: int = 70) -> np.ndarray:
    """Particles dragged through a noise-driven vector field. The density they
    leave behind reads as brushed silk or combed sand."""
    work = min(size, 512)
    angles = fbm(work, rng, octaves=3, base_cells=3) * np.float32(np.pi * 4.0)
    density = np.zeros(work * work, dtype=np.float32)

    px = rng.random(particles).astype(np.float32) * (work - 1)
    py = rng.random(particles).astype(np.float32) * (work - 1)
    step_len = float(rng.uniform(0.7, 1.6))

    for _ in range(steps):
        ix = np.clip(px.astype(np.int32), 0, work - 1)
        iy = np.clip(py.astype(np.int32), 0, work - 1)
        theta = angles[iy, ix]
        px = np.clip(px + np.cos(theta) * step_len, 0, work - 1)
        py = np.clip(py + np.sin(theta) * step_len, 0, work - 1)
        flat = (py.astype(np.int32) * work + px.astype(np.int32))
        density += np.bincount(flat, minlength=work * work).astype(np.float32)

    field = density.reshape(work, work)
    field = np.log1p(field * 2.0)
    return _resize(_normalize(box_blur(field, 1)), size)


def grain(size: int, rng: np.random.Generator) -> np.ndarray:
    """Film grain, mildly clumped — pure per-pixel noise looks like sensor
    noise, not like print."""
    fine = rng.random((size, size)).astype(np.float32)
    coarse = _resize(rng.random((size // 4 or 1, size // 4 or 1)).astype(np.float32), size)
    return _normalize(fine * 0.65 + coarse * 0.35)
