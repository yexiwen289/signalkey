"""Pure-NumPy DDC onset inference — no torch required.

Uses the .npy weights exported from the original PyTorch DDC model.
Numerically matches the torch pipeline (verified against the reference).
"""
from __future__ import annotations

import pathlib
from typing import Optional

import numpy as np

from ddc_onset.constants import SAMPLE_RATE, FRAME_RATE, Difficulty
from ddc_onset.paths import WEIGHTS_DIR

_NPY = WEIGHTS_DIR / "npy"
_HOP = SAMPLE_RATE // FRAME_RATE
_FFT_LENGTHS = [1024, 2048, 4096]
_NMEL = 80
_LOG_EPS = 1e-16
_R1 = 7  # feature context radius 1
_R2 = 3  # context radius 2

_W: dict[str, np.ndarray] = {}


def _load_weights() -> None:
    if _W:
        return
    for p in _NPY.glob("*.npy"):
        _W[p.stem] = np.load(p).astype(np.float32)


def _log_mel(audio: np.ndarray) -> np.ndarray:
    """Compute log-mel features [T, 80, 3] matching the torch extractor."""
    _load_weights()
    out = []
    T0 = None
    for nfft in _FFT_LENGTHS:
        half = nfft // 2
        # center-pad at front (torch F.pad(waveform, (0,0,half,0)) on [1, samples])
        pad = np.concatenate([np.zeros(half, dtype=np.float32), audio])
        # torch iterates s in range(0, padded_len, HOP) and zero-pads short frames.
        nframes = int(np.ceil(pad.size / _HOP))
        idx = np.arange(nframes)[:, None] * _HOP + np.arange(nfft)[None, :]
        valid = idx < pad.size
        frames = np.zeros((nframes, nfft), dtype=np.float32)
        np.copyto(frames, pad[np.minimum(idx, pad.size - 1)], where=valid)
        # apply window (weights window_{nfft})
        frames *= _W[f"spectrogram_extractor__window_{nfft}"][None, :]
        # zero-phase roll: second half first
        frames = np.concatenate([frames[:, half:], frames[:, :half]], axis=1)
        # rfft power
        spec = np.fft.rfft(frames, axis=1)
        pow_spec = spec.real ** 2 + spec.imag ** 2
        mel_w = _W[f"spectrogram_extractor__mel_{nfft}"]
        mel = pow_spec @ mel_w
        log_mel = np.log(mel + _LOG_EPS)
        out.append(log_mel)
    T = min(f.shape[0] for f in out)
    out = [f[:T] for f in out]
    return np.stack(out, axis=2)  # [T, 80, 3]


def _conv2d_valid(x: np.ndarray, w: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Conv2D on [C,H,W] input with [O,C,kh,kw] kernel, valid padding."""
    O, C, kh, kw = w.shape
    H, Wd = x.shape[1], x.shape[2]
    oh, ow = H - kh + 1, Wd - kw + 1
    # im2col windows: [C, oh, ow, kh, kw]
    cols = np.lib.stride_tricks.sliding_window_view(x, (kh, kw), axis=(1, 2))
    # cols shape [C, oh, ow, kh, kw]; contract (C,kh,kw) with weight (C,kh,kw)
    # -> [oh, ow, O], then move O to front -> [O, oh, ow]
    y = np.tensordot(cols, w, axes=([0, 3, 4], [1, 2, 3]))
    return np.transpose(y, (2, 0, 1)).astype(np.float32) + b[:, None, None]


def onset_salience(audio: np.ndarray, frame_chunk_size: int = 4096) -> np.ndarray:
    """Returns 100Hz salience array (float32) matching the torch reference."""
    _load_weights()
    feats = _log_mel(audio.astype(np.float32))  # [T, 80, 3]
    mean = _W["spectrogram_normalizer__mean"]
    std = _W["spectrogram_normalizer__std"]
    x = (feats - mean[None, :, :]) / std[None, :, :]

    T = x.shape[0]
    # pad along time (axis 0) by R1 on both sides
    xp = np.pad(x, ((_R1, _R1), (0, 0), (0, 0)), mode="constant")
    # torch permute(2,0,1) -> [3, T+2*R1, 80]; then unsqueeze batch -> conv takes [1,3,H,W]
    xp = np.transpose(xp, (2, 0, 1))  # [3, T', 80]

    conv_out = []
    for i in range(0, T, frame_chunk_size):
        chunk = xp[:, i : i + frame_chunk_size + _R1 * 2, :]
        c = chunk[None, :, :, :]  # [1,3,H,80]
        # conv0: [1,3,H,80] -> [1,10,H-6,78]
        c = np.maximum(_conv2d_valid(c[0], _W["placement_cnn_ckpt_56000__conv0.weight"],
                                     _W["placement_cnn_ckpt_56000__conv0.bias"]), 0)
        # maxpool0 (1,3) stride (1,3) on last axis (80 -> 26)
        c = c[:, :, : 78 // 3 * 3].reshape(c.shape[0], c.shape[1], -1, 3).max(axis=3)
        # conv1: [10,H,26] -> [20,H-2,24]
        c = np.maximum(_conv2d_valid(c, _W["placement_cnn_ckpt_56000__conv1.weight"],
                                     _W["placement_cnn_ckpt_56000__conv1.bias"]), 0)
        # maxpool1 (1,3) on last axis (24 -> 8)
        c = c[:, :, : 24 // 3 * 3].reshape(c.shape[0], c.shape[1], -1, 3).max(axis=3)
        conv_out.append(c[None, :, :, :])  # [1,20,H',8]
    c = np.concatenate(conv_out, axis=2)  # [1,20,T',8], T' = T + 2*R1-8
    # torch: permute(0,2,3,1) -> [1,T',8,20]; reshape(-1,160)
    c = np.transpose(c, (0, 2, 3, 1)).reshape(-1, 160)

    # dense: for each frame, gather context [-R2..R2] -> 7 frames * 160 = 1120
    # + difficulty one-hot (5 dims) = 1125
    diff = Difficulty.CHALLENGE.value
    onehot = np.zeros(5, dtype=np.float32); onehot[diff] = 1.0
    logits = np.empty(T, dtype=np.float32)
    for i in range(0, T, frame_chunk_size):
        js = range(i, min(i + frame_chunk_size, T))
        ctx = []
        for j in js:
            seg = c[j : j + 1 + _R2 * 2]  # 7 x 160
            ctx.append(np.concatenate([seg.reshape(-1), onehot]))
        xb = np.stack(ctx)  # [B, 1125]
        h = np.maximum(xb @ _W["placement_cnn_ckpt_56000__dense0.weight"].T
                       + _W["placement_cnn_ckpt_56000__dense0.bias"], 0)
        h = np.maximum(h @ _W["placement_cnn_ckpt_56000__dense1.weight"].T
                       + _W["placement_cnn_ckpt_56000__dense1.bias"], 0)
        z = h @ _W["placement_cnn_ckpt_56000__output.weight"].T \
            + _W["placement_cnn_ckpt_56000__output.bias"]
        z = z.reshape(-1)
        logits[i : i + len(ctx)] = z[: len(ctx)]

    # sigmoid
    out = 1.0 / (1.0 + np.exp(-np.clip(logits, -60, 60)))
    return out.astype(np.float32)
