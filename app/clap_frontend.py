"""Numpy front end for the CLAP audio ONNX models.

Mirrors transformers' ClapFeatureExtractor ("repeatpad" padding; "fusion" for
fused checkpoints, otherwise "rand_trunc"), with one deliberate change: crops
are taken at fixed positions instead of at random, so a track always gets the
same vector.
"""
from __future__ import annotations

import numpy as np

SAMPLE_RATE = 48000
HOP = 480
N_FFT = 1024
MAX_SAMPLES = 480000  # 10 s
CHUNK_FRAMES = MAX_SAMPLES // HOP + 1  # 1001
N_MELS = 64


def log_mel(waveform: np.ndarray, window: np.ndarray, mel_filters: np.ndarray) -> np.ndarray:
    """[frames, 64] power dB mel spectrogram (center=True, reflect pad, Hann)."""
    x = np.asarray(waveform, dtype=np.float64)
    pad = N_FFT // 2
    x = np.pad(x, (pad, pad), mode="reflect")
    n_frames = 1 + (x.shape[0] - N_FFT) // HOP
    idx = np.arange(N_FFT)[None, :] + HOP * np.arange(n_frames)[:, None]
    frames = x[idx] * window[None, :]
    power = np.abs(np.fft.rfft(frames, n=N_FFT, axis=1)) ** 2
    mel = np.maximum(1e-10, power.astype(np.float32) @ mel_filters.astype(np.float32))
    return (10.0 * np.log10(mel)).astype(np.float32)


def _shrink(mel: np.ndarray, rows: int) -> np.ndarray:
    """torch.nn.functional.interpolate(bilinear, align_corners=False) along time only."""
    src_rows = mel.shape[0]
    scale = src_rows / rows
    pos = (np.arange(rows, dtype=np.float64) + 0.5) * scale - 0.5
    pos = np.maximum(pos, 0.0)
    i0 = np.floor(pos).astype(np.int64)
    i0 = np.minimum(i0, src_rows - 1)
    i1 = np.minimum(i0 + 1, src_rows - 1)
    w = (pos - i0).astype(np.float32)[:, None]
    return ((1.0 - w) * mel[i0] + w * mel[i1]).astype(np.float32)


def _fusion(mel: np.ndarray) -> np.ndarray:
    total = mel.shape[0]
    ranges = np.array_split(np.arange(0, total - CHUNK_FRAMES + 1), 3)
    starts = [int(r[len(r) // 2]) if len(r) else 0 for r in ranges]
    crops = [mel[s:s + CHUNK_FRAMES] for s in starts]
    return np.stack([_shrink(mel, CHUNK_FRAMES), *crops], axis=0)


def _repeatpad(w: np.ndarray) -> np.ndarray:
    if w.shape[0] >= MAX_SAMPLES:
        return w
    w = np.tile(w, int(MAX_SAMPLES / max(1, w.shape[0])))
    return np.pad(w, (0, MAX_SAMPLES - w.shape[0]))


def input_features(waveform: np.ndarray, window: np.ndarray, mel_filters: np.ndarray, fusion: bool = True) -> np.ndarray:
    """Model input for one mono 48 kHz window: [4, 1001, 64] fused, else [1, 1001, 64]."""
    w = np.asarray(waveform, dtype=np.float32)
    if not fusion:
        if w.shape[0] > MAX_SAMPLES:
            start = (w.shape[0] - MAX_SAMPLES) // 2
            w = w[start:start + MAX_SAMPLES]
        return log_mel(_repeatpad(w), window, mel_filters)[None]
    if w.shape[0] > MAX_SAMPLES:
        mel = log_mel(w, window, mel_filters)
        if mel.shape[0] != CHUNK_FRAMES:
            return _fusion(mel)
        return np.stack([mel] * 4, axis=0)
    mel = log_mel(_repeatpad(w), window, mel_filters)
    return np.stack([mel] * 4, axis=0)
