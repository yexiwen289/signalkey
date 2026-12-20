"""Audio -> peaks[] pipeline using the DDC onset model.

Only outputs onset-level facts. Note typing is decided in the client.
"""
from __future__ import annotations

import math
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
import torch

from ddc_onset import (
    Difficulty,
    PlacementCNN,
    SpectrogramExtractor,
    SpectrogramNormalizer,
    SAMPLE_RATE,
    FRAME_RATE,
)
from ddc_onset.constants import DIFFICULTY_TO_THRESHOLD
from ddc_onset.util import find_peaks, threshold_peaks

_MODELS: tuple | None = None
torch.set_num_threads(max(1, min(8, __import__("os").cpu_count() or 1)))


def decode_audio(path: str | Path, target_sr: int = SAMPLE_RATE) -> np.ndarray:
    """Decode any ffmpeg-readable audio to mono float32 at target_sr."""
    cmd = [
        "ffmpeg", "-v", "error", "-i", str(path),
        "-vn", "-ac", "1", "-ar", str(target_sr),
        "-f", "f32le", "-acodec", "pcm_f32le", "pipe:1",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.decode("utf-8", "replace").strip()[:400])
    audio = np.frombuffer(proc.stdout, dtype="<f4").copy()
    if audio.size == 0:
        raise RuntimeError("Audio decoded to 0 samples")
    return audio


def _models() -> tuple:
    global _MODELS
    if _MODELS is None:
        extract = SpectrogramExtractor().eval()
        normalize = SpectrogramNormalizer().eval()
        place = PlacementCNN().eval()
        _MODELS = (extract, normalize, place)
    return _MODELS


def onset_salience(audio: np.ndarray, frame_chunk_size: int = 4096) -> np.ndarray:
    """Chunked DDC inference. Returns 100Hz salience, len ~= duration*100."""
    extract, normalize, place = _models()
    with torch.no_grad():
        wave = torch.from_numpy(audio.astype(np.float32)).view(1, -1)
        difficulty = torch.tensor([Difficulty.CHALLENGE.value], dtype=torch.int64)
        spec = extract(wave, frame_chunk_size=frame_chunk_size)
        out = place(normalize(spec[0]), difficulty)[0]
        return out.cpu().numpy().astype(np.float32)


def _band(audio: np.ndarray, frame: int, sr: int = SAMPLE_RATE) -> str:
    """Spectral centroid -> low/high/mixed band label."""
    center = int(frame / FRAME_RATE * sr)
    half = 1024
    lo = max(0, center - half)
    hi = min(audio.size, center + half)
    seg = audio[lo:hi]
    if seg.size < 64:
        return "mixed"
    window = np.hanning(seg.size)
    spectrum = np.abs(np.fft.rfft(seg * window)) ** 2
    freqs = np.fft.rfftfreq(seg.size, 1.0 / sr)
    total = float(spectrum.sum()) + 1e-12

    def energy(a: float, b: float) -> float:
        return float(spectrum[(freqs >= a) & (freqs < b)].sum()) / total

    low = energy(0, 250)
    mid = energy(250, 2000)
    high = energy(2000, min(16000, sr / 2))
    if low > 0.30 and high > 0.22:
        return "mixed"
    if mid > 0.62 and low > 0.22 and high > 0.22:
        return "mixed"
    return "low" if low >= high else "high"


def rms_envelope(audio: np.ndarray, hop: int = SAMPLE_RATE // FRAME_RATE, win: int = 2048) -> np.ndarray:
    """100Hz RMS energy envelope aligned with DDC salience frames."""
    n = int(np.ceil(audio.size / hop))
    a = np.concatenate([audio, np.zeros(win, dtype=np.float32)])
    sq = a.astype(np.float64) ** 2
    cum = np.concatenate([[0.0], np.cumsum(sq)])
    starts = np.arange(n) * hop
    ends = starts + win
    ends = np.minimum(ends, cum.size - 1)
    energy = (cum[ends] - cum[starts]) / np.maximum(1, ends - starts)
    return np.sqrt(np.maximum(energy, 0.0))


def note_durations(audio: np.ndarray, peaks: list[int]) -> dict[int, float]:
    """Infer real sustained-note length from energy decay after each onset."""
    env = rms_envelope(audio)
    result: dict[int, float] = {}
    for idx, p in enumerate(peaks):
        pre = float(env[max(0, p - 8):p].mean()) if p > 6 else float(env[p]) * 0.5
        pk = float(env[p:p + 4].max())
        # Onset with no energy bump is percussive/short.
        if pk < pre * 1.12:
            result[p] = 0.25
            continue
        decay_to = pre + 0.35 * (pk - pre)
        q = p + 2
        # Stop at next onset: dense hits are never one long note.
        next_p = peaks[idx + 1] if idx + 1 < len(peaks) else env.size
        limit = min(env.size, next_p - 2, p + 400)  # cap at 4s
        while q < limit and env[q] > decay_to:
            q += 1
        result[p] = float(np.clip((q - p) / FRAME_RATE, 0.25, 4.0))
    return result


def analyze_file(path: str | Path, threshold: float | None = None) -> dict[str, Any]:
    """Analyze one audio file. Returns duration, threshold and peaks[].

    peaks[] item: seconds, strength, confidence, band, duration
    - strength: inferred from DDC salience magnitude (normalized 0..1)
    - confidence: peak prominence relative to local context (0..1)
    - band: spectral character of the onset
    - duration: inferred decay tail in seconds (0.5..1.5)
    """
    audio = decode_audio(path)
    salience = onset_salience(audio)
    thr = float(threshold if threshold is not None else DIFFICULTY_TO_THRESHOLD[Difficulty.CHALLENGE])

    raw_peaks = find_peaks(salience)
    raw_peaks = threshold_peaks(salience, raw_peaks, thr)
    # Remove duplicates closer than 80ms (DDC can fire twice on one transient).
    peaks = [int(p) for p in raw_peaks if 2 <= p < salience.size - 2]
    filtered: list[int] = []
    for p in peaks:
        if filtered and (p - filtered[-1]) < 8:
            if salience[p] > salience[filtered[-1]]:
                filtered[-1] = p
            continue
        filtered.append(p)

    durations = note_durations(audio, filtered)
    p99 = float(np.percentile(salience, 99)) + 1e-6
    values = np.array([float(salience[p]) for p in filtered], dtype=np.float32)
    # Percentile rank keeps visual dynamics even on uniformly loud tracks.
    ranks = np.argsort(np.argsort(values)) / max(1, len(values) - 1)

    out: list[dict[str, Any]] = []
    for i, p in enumerate(filtered):
        value = float(values[i])
        absolute = float(np.clip(value / p99, 0.0, 1.0))
        strength = float(np.clip(0.55 * absolute + 0.45 * float(ranks[i]), 0.0, 1.0))
        local = salience[max(0, p - 10): min(salience.size, p + 11)]
        denom = max(value, 1e-6)
        prominence = float(np.clip((value - float(local.min())) / denom, 0.0, 1.0))
        margin = float(np.clip((value - thr) / max(1e-6, 1.0 - thr), 0.0, 1.0))
        confidence = float(np.clip(0.5 * prominence + 0.5 * margin, 0.0, 1.0))

        duration = durations[p]

        out.append({
            "seconds": round(p / FRAME_RATE, 3),
            "strength": round(strength, 3),
            "confidence": round(confidence, 3),
            "band": _band(audio, p),
            "duration": round(duration, 2),
            "sustained": duration >= 0.45,
        })

    return {
        "duration": round(audio.size / SAMPLE_RATE, 3),
        "frameRate": FRAME_RATE,
        "threshold": round(thr, 5),
        "peakCount": len(out),
        "peaks": out,
    }
