"""
Shared image decoding, quality validation, and anti-spoofing/liveness utilities
for ZeroKey Layer 5 BiometricService.

All algorithms operate purely on NumPy/SciPy/Pillow arrays — no invented
brightness-only descriptors and no silent fallback to legacy weak vectors.
"""

from __future__ import annotations

import base64
import hashlib
import io
from dataclasses import dataclass
from typing import Sequence

import numpy as np
from PIL import Image
from scipy import ndimage

MAX_IMAGE_BYTES = 2 * 1024 * 1024  # 2 MiB per frame


@dataclass(frozen=True)
class QualityMetrics:
    width: int
    height: int
    mean_luma: float
    std_luma: float
    sharpness_laplacian: float
    saturated_ratio: float
    dark_ratio: float
    high_freq_energy: float
    quality_score: float


def decode_image_b64(data_url_or_b64: str) -> tuple[np.ndarray, bytes]:
    """Decode base64 / data-URL image to RGB uint8 ndarray (H, W, 3) and raw bytes."""
    if not isinstance(data_url_or_b64, str) or not data_url_or_b64.strip():
        raise ValueError("Empty image payload.")
    raw_str = data_url_or_b64.strip()
    if "," in raw_str and raw_str.startswith("data:image/"):
        raw_str = raw_str.split(",", 1)[1]
    try:
        raw_bytes = base64.b64decode(raw_str, validate=True)
    except Exception as exc:
        raise ValueError("Invalid base64 image encoding.") from exc
    if len(raw_bytes) == 0 or len(raw_bytes) > MAX_IMAGE_BYTES:
        raise ValueError("Image size out of allowed bounds (max 2 MiB).")
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            if img.format not in ("JPEG", "PNG", "WEBP"):
                raise ValueError(f"Unsupported image format: {img.format}")
            rgb = img.convert("RGB")
            arr = np.asarray(rgb, dtype=np.uint8)
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError("Corrupted or unreadable image data.") from exc
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError("Image must be RGB.")
    return arr, raw_bytes


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def to_gray_float(rgb: np.ndarray) -> np.ndarray:
    """Convert RGB uint8 (H,W,3) to float32 luminance in [0, 1]."""
    return (
        0.299 * rgb[:, :, 0].astype(np.float32)
        + 0.587 * rgb[:, :, 1].astype(np.float32)
        + 0.114 * rgb[:, :, 2].astype(np.float32)
    ) / 255.0


def local_contrast_normalize(gray: np.ndarray, sigma: float = 8.0) -> np.ndarray:
    """
    Zero-mean, unit-variance local illumination normalization.
    Removes global lighting intensity and skin-tone DC bias so downstream
    phase/orientation encoders capture true ridges, wrinkles, and ocular texture.
    """
    g = gray.astype(np.float32)
    local_mean = ndimage.gaussian_filter(g, sigma=sigma)
    centered = g - local_mean
    local_var = ndimage.gaussian_filter(centered * centered, sigma=sigma)
    local_std = np.sqrt(np.maximum(local_var, 1e-4))
    normed = centered / local_std
    return np.clip(normed, -3.5, 3.5).astype(np.float32)


def compute_quality_metrics(
    rgb: np.ndarray,
    *,
    min_width: int,
    min_height: int,
    min_sharpness: float,
    min_contrast: float,
) -> QualityMetrics:
    h, w, _ = rgb.shape
    if w < min_width or h < min_height:
        raise ValueError(
            f"Image resolution too low ({w}x{h}); minimum required is {min_width}x{min_height}."
        )
    gray = to_gray_float(rgb)
    mean_luma = float(np.mean(gray))
    std_luma = float(np.std(gray))
    if mean_luma < 0.08:
        raise ValueError("Image is too dark. Improve lighting.")
    if mean_luma > 0.94:
        raise ValueError("Image is overexposed. Reduce glare.")
    if std_luma < min_contrast:
        raise ValueError("Image lacks sufficient contrast/texture.")

    lap = ndimage.laplace(gray * 255.0)
    sharpness = float(np.var(lap))
    if sharpness < min_sharpness:
        raise ValueError(
            f"Image is too blurry (sharpness {sharpness:.1f} < {min_sharpness:.1f}). Hold steady."
        )

    saturated_ratio = float(np.mean(gray > 0.96))
    dark_ratio = float(np.mean(gray < 0.04))
    if saturated_ratio > 0.35:
        raise ValueError("Excessive specular glare detected.")
    if dark_ratio > 0.45:
        raise ValueError("Too much dark occlusion in capture region.")

    # High-frequency energy ratio via 2D FFT (used for screen-moire/blur sanity checks)
    f = np.abs(np.fft.fftshift(np.fft.fft2(gray - mean_luma)))
    cy, cx = h // 2, w // 2
    yy, xx = np.ogrid[:h, :w]
    rr = np.sqrt(((yy - cy) / max(1.0, cy)) ** 2 + ((xx - cx) / max(1.0, cx)) ** 2)
    total_energy = float(np.sum(f) + 1e-8)
    hf_energy = float(np.sum(f[rr > 0.45]) / total_energy)

    # Normalized composite quality score in [0, 1]
    sharp_norm = min(1.0, sharpness / (min_sharpness * 5.0))
    contrast_norm = min(1.0, std_luma / max(min_contrast * 3.0, 0.18))
    glare_pen = max(0.0, 1.0 - saturated_ratio * 2.0)
    q = float(0.45 * sharp_norm + 0.35 * contrast_norm + 0.20 * glare_pen)

    return QualityMetrics(
        width=w,
        height=h,
        mean_luma=round(mean_luma, 4),
        std_luma=round(std_luma, 4),
        sharpness_laplacian=round(sharpness, 2),
        saturated_ratio=round(saturated_ratio, 4),
        dark_ratio=round(dark_ratio, 4),
        high_freq_energy=round(hf_energy, 4),
        quality_score=round(q, 4),
    )


def check_moire_screen_artifact(gray: np.ndarray) -> tuple[bool, float]:
    """
    Heuristic FFT spectral peak detector for periodic RGB subpixel / LCD screen
    moire patterns typical of screen-replay attacks.

    NOTE: This is a software heuristic on RGB frames, NOT a hardware PAD guarantee.
    """
    h, w = gray.shape
    g = gray - float(np.mean(gray))
    # Hanning window suppresses border leakage
    win = np.outer(np.hanning(h), np.hanning(w)).astype(np.float32)
    spec = np.abs(np.fft.fftshift(np.fft.fft2(g * win)))
    cy, cx = h // 2, w // 2
    yy, xx = np.ogrid[:h, :w]
    rr = np.sqrt(((yy - cy) / max(1.0, cy)) ** 2 + ((xx - cx) / max(1.0, cx)) ** 2)
    outer = spec[(rr > 0.35) & (rr < 0.92)]
    if outer.size < 16:
        return True, 0.0
    med = float(np.median(outer)) + 1e-6
    # Measure extreme sharp narrowband periodic spikes
    peak_ratio = float(np.percentile(outer, 99.9) / med)
    # Periodic pixel grid replays produce sharply elevated isolated peaks
    is_live = peak_ratio < 18.0
    return is_live, round(peak_ratio, 2)


def check_multiframe_liveness(
    frames_rgb: Sequence[np.ndarray],
    raw_hashes: Sequence[str],
    *,
    min_mean_diff: float = 0.006,
    max_mean_diff: float = 0.30,
) -> tuple[bool, str, float]:
    """
    Multi-frame dynamic motion liveness gate.
    Rejects:
      - Single-frame submissions
      - Exact duplicate/replayed frames (identical SHA-256)
      - Frozen/static photographs held completely motionless
      - Sudden frame-cut / video-swap jumps across frames
    """
    if len(frames_rgb) < 2:
        return False, "At least 2 sequential frames are required for liveness.", 0.0

    if len(set(raw_hashes)) < len(raw_hashes):
        return False, "Duplicate identical frames detected (static replay rejected).", 0.0

    # Resize all frames to common canonical grid for inter-frame motion measurement
    resized = []
    for rgb in frames_rgb:
        pil = Image.fromarray(rgb).resize((64, 64), Image.Resampling.BILINEAR)
        resized.append(to_gray_float(np.asarray(pil, dtype=np.uint8)))

    diffs = []
    for i in range(1, len(resized)):
        diffs.append(float(np.mean(np.abs(resized[i] - resized[i - 1]))))
    mean_diff = float(np.mean(diffs))

    if mean_diff < min_mean_diff:
        return (
            False,
            f"Insufficient live motion between frames ({mean_diff:.4f} < {min_mean_diff:.4f}). Static photo rejected.",
            round(mean_diff, 5),
        )
    if mean_diff > max_mean_diff:
        return (
            False,
            f"Abrupt scene change between frames ({mean_diff:.4f} > {max_mean_diff:.4f}). Hold steady.",
            round(mean_diff, 5),
        )

    # Reject periodic screen moire on middle frame
    mid_gray = to_gray_float(frames_rgb[len(frames_rgb) // 2])
    moire_ok, peak_ratio = check_moire_screen_artifact(mid_gray)
    if not moire_ok:
        return (
            False,
            f"Screen moire / replay artifact detected (peak ratio {peak_ratio}).",
            round(mean_diff, 5),
        )

    return True, "ok", round(mean_diff, 5)
