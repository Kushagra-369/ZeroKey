"""
ZeroKey Layer 5 — Iris / Ocular Recognition Engine (Left & Right Eye).

Algorithms:
  1. Daugman-style Polar Rubber-Sheet Normalization around the eye/iris ROI
     (aligned with pupil/iris center metadata when available, otherwise dark-pupil
     centroid refinement inside the eye crop).
  2. Multi-scale 1D Log-Gabor Phase Quantization (IrisCode, 2-bit complex phase:
     real >= 0, imag >= 0) with specular-reflection & eyelid occlusion masking.
  3. Masked Fractional Hamming Distance (HD) with circular angular shift
     compensation (±max_shift columns) to handle small head roll.
  4. Secondary Periocular Oriented Gabor Phase Descriptor (zero-mean locally
     normalized, capturing sclera/eyelid/canthus fine texture asymmetry — NOT
     raw brightness or RGB color histograms).

SCIENTIFIC HONESTY NOTE:
  Standard consumer RGB webcams lack 850nm NIR illumination and high-resolution
  iris optics. Dark irides lose fine crypt detail in visible light. Therefore,
  thresholds below are uncalibrated baseline engineering thresholds and
  MUST be validated on real multi-subject RGB/NIR iris datasets before claiming
  production biometric FAR/FRR guarantees.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
from typing import Any

import numpy as np
from PIL import Image
from scipy import ndimage

from common import local_contrast_normalize, to_gray_float

IRIS_RADIAL_RES = 32
IRIS_ANGULAR_RES = 128
EYE_PERIOCULAR_SIZE = (96, 48)  # (width, height)
MAX_ANGULAR_SHIFT = 4  # ±4 columns (~±11 deg head roll compensation)

# Baseline (uncalibrated) thresholds — strict against shifted-minimum accidental alignment.
IRIS_HD_THRESHOLD = 0.28
PERIOCULAR_HD_THRESHOLD = 0.26
MAX_MASKED_RATIO = 0.45
ENROLL_CONSISTENCY_MAX_HD = 0.36

ALGORITHM_VERSION = "daugman-loggabor-periocular-v2"


@dataclass(frozen=True)
class EyeFeatures:
    iris_code_b64: str
    iris_mask_b64: str
    periocular_code_b64: str
    periocular_mask_b64: str
    masked_ratio: float
    iris_center_rel: tuple[float, float]


def _pack_bits(bits: np.ndarray) -> str:
    flat = bits.astype(np.uint8).ravel()
    return base64.b64encode(np.packbits(flat)).decode("ascii")


def _unpack_bits(encoded: str, total_bits: int) -> np.ndarray:
    raw = np.frombuffer(base64.b64decode(encoded), dtype=np.uint8)
    bits = np.unpackbits(raw)[:total_bits]
    if bits.size != total_bits:
        raise ValueError("Corrupted biometric bitcode length.")
    return bits


def _estimate_iris_circle(
    gray: np.ndarray,
    center_hint: tuple[float, float] | None = None,
) -> tuple[float, float, float, float]:
    """
    Estimate (cx, cy, r_pupil, r_iris) inside an aligned eye crop.
    Uses dark-region centroid refinement near center_hint (from FaceLandmarker
    iris landmarks when available) or the central 50% of the eye crop.
    """
    h, w = gray.shape
    if center_hint is not None:
        hx = float(np.clip(center_hint[0], 0.15, 0.85)) * w
        hy = float(np.clip(center_hint[1], 0.2, 0.8)) * h
    else:
        hx, hy = w * 0.5, h * 0.5

    # Local dark pupil refinement within small window around hint
    smooth = ndimage.gaussian_filter(gray, sigma=1.5)
    win_x = max(4, int(w * 0.14))
    win_y = max(4, int(h * 0.20))
    x0, x1 = max(0, int(hx - win_x)), min(w, int(hx + win_x))
    y0, y1 = max(0, int(hy - win_y)), min(h, int(hy + win_y))
    patch = smooth[y0:y1, x0:x1]
    if patch.size > 0:
        min_idx = np.unravel_index(int(np.argmin(patch)), patch.shape)
        cx = x0 + float(min_idx[1])
        cy = y0 + float(min_idx[0])
    else:
        cx, cy = hx, hy

    r_iris = float(min(w * 0.24, h * 0.42))
    r_pupil = float(max(2.0, r_iris * 0.34))
    return cx, cy, r_pupil, r_iris


def _rubber_sheet_unwrap(
    gray: np.ndarray,
    cx: float,
    cy: float,
    r_pupil: float,
    r_iris: float,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Daugman polar rubber-sheet normalization: maps annulus [r_pupil, r_iris]
    x [0, 2*pi) onto a fixed (IRIS_RADIAL_RES, IRIS_ANGULAR_RES) strip.
    Returns (normalized_strip, validity_mask).
    """
    h, w = gray.shape
    theta = np.linspace(0.0, 2.0 * np.pi, IRIS_ANGULAR_RES, endpoint=False, dtype=np.float32)
    radii = np.linspace(r_pupil, r_iris, IRIS_RADIAL_RES, dtype=np.float32)

    rr = radii[:, None]
    tt = theta[None, :]
    xs = cx + rr * np.cos(tt)
    ys = cy + rr * np.sin(tt)

    in_bounds = (xs >= 0) & (xs <= w - 1) & (ys >= 0) & (ys <= h - 1)
    strip = ndimage.map_coordinates(gray, [ys, xs], order=1, mode="nearest").astype(np.float32)

    # Mask specular glare, saturated pixels, and dark eyelash/eyelid occlusion
    valid = in_bounds & (strip > 0.05) & (strip < 0.94)
    # Also softly exclude top/bottom extreme eyelid arcs (centered around pi/2 and 3*pi/2)
    # while keeping left/right iris wedges (where crypt texture is most visible).
    sin_abs = np.abs(np.sin(theta))[None, :]
    eyelid_arc = (sin_abs > 0.88) & (rr > (r_pupil + 0.68 * (r_iris - r_pupil)))
    valid = valid & (~eyelid_arc)

    return strip, valid


def _log_gabor_1d_encode(strip: np.ndarray, valid: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """
    Apply multi-scale 1D Log-Gabor filters along the angular axis (Daugman/Masek style)
    and quantize complex filter response into 2 phase bits per sample per scale.
    """
    rows, cols = strip.shape
    norm_strip = local_contrast_normalize(strip, sigma=2.2)
    # Remove concentric radial mean so shared circular pupil/iris boundaries do not inflate correlation
    norm_strip = norm_strip - np.mean(norm_strip, axis=1, keepdims=True)

    # Frequency axis for 1D FFT
    freqs = np.fft.fftfreq(cols).astype(np.float32)
    freqs_pos = np.abs(freqs)
    freqs_pos[0] = 1.0  # avoid log(0)

    wavelengths = (6.0, 10.0, 16.0)  # three fine-to-medium spatial scales
    sigma_on_f = 0.55

    code_planes = []
    mask_planes = []
    fft_rows = np.fft.fft(norm_strip, axis=1)

    for wl in wavelengths:
        f0 = 1.0 / wl
        log_gabor = np.exp(-((np.log(freqs_pos / f0)) ** 2) / (2.0 * (np.log(sigma_on_f) ** 2)))
        log_gabor[0] = 0.0
        # Zero negative frequencies for analytic quadrature filter (real + imag phase)
        log_gabor[freqs < 0] = 0.0
        resp = np.fft.ifft(fft_rows * log_gabor[None, :], axis=1)

        re_bit = (resp.real >= 0.0).astype(np.uint8)
        im_bit = (resp.imag >= 0.0).astype(np.uint8)
        mag = np.abs(resp)
        # Mask low-amplitude noisy phase regions (fragile bits)
        mag_thresh = float(np.percentile(mag, 22))
        bit_valid = (valid & (mag > mag_thresh)).astype(np.uint8)

        code_planes.extend([re_bit, im_bit])
        mask_planes.extend([bit_valid, bit_valid])

    code = np.stack(code_planes, axis=0)  # (4, R, C)
    mask = np.stack(mask_planes, axis=0)  # (4, R, C)
    return code, mask


def _periocular_gabor_encode(gray: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """
    Zero-mean locally normalized multi-orientation 2D Gabor phase encoding of the
    periocular crop (coarse-to-medium texture capturing eyelid/canthus/iris asymmetry).
    Downsampled to a compact binary phase template.
    """
    pil = Image.fromarray(np.clip(gray * 255.0, 0, 255).astype(np.uint8)).resize(
        EYE_PERIOCULAR_SIZE, Image.Resampling.BICUBIC
    )
    g = np.asarray(pil, dtype=np.float32) / 255.0
    normed = local_contrast_normalize(g, sigma=5.0)

    # 4 orientations × quadrature (even/odd) kernels
    ksize = 15
    half = ksize // 2
    yy, xx = np.mgrid[-half : half + 1, -half : half + 1].astype(np.float32)
    sigma = 3.2
    wavelength = 7.5
    env = np.exp(-(xx * xx + yy * yy) / (2.0 * sigma * sigma))

    code_planes = []
    mask_planes = []
    for theta in (0.0, np.pi / 4, np.pi / 2, 3 * np.pi / 4):
        xp = xx * np.cos(theta) + yy * np.sin(theta)
        even = env * np.cos(2.0 * np.pi * xp / wavelength)
        even -= float(np.mean(even))
        odd = env * np.sin(2.0 * np.pi * xp / wavelength)
        odd -= float(np.mean(odd))

        r_even = ndimage.convolve(normed, even, mode="reflect")
        r_odd = ndimage.convolve(normed, odd, mode="reflect")

        # Subsample 4x vertically and 4x horizontally -> (12, 24) per plane
        re_s = r_even[::4, ::4]
        im_s = r_odd[::4, ::4]
        mag = np.hypot(re_s, im_s)
        thresh = float(np.percentile(mag, 15))
        valid = (mag > thresh).astype(np.uint8)

        code_planes.extend([(re_s >= 0.0).astype(np.uint8), (im_s >= 0.0).astype(np.uint8)])
        mask_planes.extend([valid, valid])

    return np.stack(code_planes, axis=0), np.stack(mask_planes, axis=0)


def extract_eye_features(
    rgb: np.ndarray,
    iris_center_hint: tuple[float, float] | None = None,
) -> EyeFeatures:
    gray = to_gray_float(rgb)
    cx, cy, r_pupil, r_iris = _estimate_iris_circle(gray, iris_center_hint)
    strip, valid = _rubber_sheet_unwrap(gray, cx, cy, r_pupil, r_iris)
    iris_code, iris_mask = _log_gabor_1d_encode(strip, valid)
    masked_ratio = float(1.0 - np.mean(iris_mask))
    if masked_ratio > MAX_MASKED_RATIO:
        raise ValueError(
            f"Too much eye occlusion/glare ({masked_ratio:.0%} masked). Open eye wide and reduce glare."
        )

    peri_code, peri_mask = _periocular_gabor_encode(gray)
    h, w = gray.shape
    return EyeFeatures(
        iris_code_b64=_pack_bits(iris_code),
        iris_mask_b64=_pack_bits(iris_mask),
        periocular_code_b64=_pack_bits(peri_code),
        periocular_mask_b64=_pack_bits(peri_mask),
        masked_ratio=round(masked_ratio, 4),
        iris_center_rel=(round(cx / max(1.0, w), 4), round(cy / max(1.0, h), 4)),
    )


def _masked_hd_shifted(
    code_a: np.ndarray,
    mask_a: np.ndarray,
    code_b: np.ndarray,
    mask_b: np.ndarray,
    max_shift: int,
) -> float:
    best_hd = 1.0
    for shift in range(-max_shift, max_shift + 1):
        cb = np.roll(code_b, shift, axis=2)
        mb = np.roll(mask_b, shift, axis=2)
        joint_mask = (mask_a & mb).astype(bool)
        denom = int(np.sum(joint_mask))
        if denom < 256:
            continue
        xor = np.bitwise_xor(code_a, cb)
        hd = float(np.sum(xor[joint_mask])) / float(denom)
        if hd < best_hd:
            best_hd = hd
    return best_hd


def _masked_hd_unshifted(
    code_a: np.ndarray,
    mask_a: np.ndarray,
    code_b: np.ndarray,
    mask_b: np.ndarray,
) -> float:
    joint_mask = (mask_a & mask_b).astype(bool)
    denom = int(np.sum(joint_mask))
    if denom < 128:
        return 1.0
    return float(np.sum(np.bitwise_xor(code_a, code_b)[joint_mask])) / float(denom)


def compare_eye_features(a: dict[str, Any], b: dict[str, Any]) -> tuple[float, float]:
    """Return (iris_hd, periocular_hd) in [0, 1] (lower = more similar; ~0.50 = random/different)."""
    iris_shape = (6, IRIS_RADIAL_RES, IRIS_ANGULAR_RES)
    peri_shape = (8, EYE_PERIOCULAR_SIZE[1] // 4, EYE_PERIOCULAR_SIZE[0] // 4)
    iris_bits = int(np.prod(iris_shape))
    peri_bits = int(np.prod(peri_shape))

    ca = _unpack_bits(a["iris_code_b64"], iris_bits).reshape(iris_shape)
    ma = _unpack_bits(a["iris_mask_b64"], iris_bits).reshape(iris_shape)
    cb = _unpack_bits(b["iris_code_b64"], iris_bits).reshape(iris_shape)
    mb = _unpack_bits(b["iris_mask_b64"], iris_bits).reshape(iris_shape)

    pa = _unpack_bits(a["periocular_code_b64"], peri_bits).reshape(peri_shape)
    pma = _unpack_bits(a["periocular_mask_b64"], peri_bits).reshape(peri_shape)
    pb = _unpack_bits(b["periocular_code_b64"], peri_bits).reshape(peri_shape)
    pmb = _unpack_bits(b["periocular_mask_b64"], peri_bits).reshape(peri_shape)

    iris_hd = _masked_hd_shifted(ca, ma, cb, mb, MAX_ANGULAR_SHIFT)
    peri_hd = _masked_hd_unshifted(pa, pma, pb, pmb)
    return iris_hd, peri_hd


def verify_eye_against_template(
    probe: EyeFeatures,
    template: dict[str, Any],
) -> tuple[bool, dict[str, float]]:
    """
    Compare probe eye against enrolled multi-sample template.
    Requires BOTH IrisCode Hamming distance AND periocular Gabor HD below threshold.
    """
    probe_dict = {
        "iris_code_b64": probe.iris_code_b64,
        "iris_mask_b64": probe.iris_mask_b64,
        "periocular_code_b64": probe.periocular_code_b64,
        "periocular_mask_b64": probe.periocular_mask_b64,
    }
    samples = template.get("samples")
    if not isinstance(samples, list) or len(samples) == 0:
        raise ValueError("Invalid or empty enrolled eye template.")

    iris_hds = []
    peri_hds = []
    for ref in samples:
        ihd, phd = compare_eye_features(probe_dict, ref)
        iris_hds.append(ihd)
        peri_hds.append(phd)

    best_iris = float(min(iris_hds))
    best_peri = float(min(peri_hds))
    matched = (best_iris <= IRIS_HD_THRESHOLD) and (best_peri <= PERIOCULAR_HD_THRESHOLD)
    return matched, {
        "iris_hd": round(best_iris, 4),
        "periocular_hd": round(best_peri, 4),
        "iris_threshold": IRIS_HD_THRESHOLD,
        "periocular_threshold": PERIOCULAR_HD_THRESHOLD,
    }
