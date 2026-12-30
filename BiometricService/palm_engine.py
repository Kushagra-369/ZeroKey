"""
ZeroKey Layer 5 — Palmprint Recognition Engine (Left & Right Palm).

Algorithms:
  1. Competitive Code (CompCode, Kong & Zhang 2004) — gold-standard palmprint
     line-orientation descriptor:
     - Zero-mean local contrast normalization (removes lighting & skin-tone bias!)
     - 6-orientation real-part 2D Gabor filter bank at θ ∈ {0, π/6, ..., 5π/6}
     - Winning orientation index encoded as 3-bit code per ROI cell
     - Shift-tolerant circular angular Hamming distance (±MAX_SHIFT cells)
  2. Multi-orientation Gabor Phase Binary Code (Ordinal Code complement) —
     captures fine palm wrinkle polarity invariant to illumination level.
  3. Handedness / chirality enforcement from MediaPipe HandLandmarker metadata
     so left and right palms cannot be swapped or substituted.

SCIENTIFIC HONESTY NOTE:
  Standard RGB webcams lack NIR palm-vein illumination and fixed contact
  scanners. Thresholds below are uncalibrated baseline engineering thresholds
  and MUST be validated on real multi-subject palmprint datasets before claiming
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

PALM_ROI_SIZE = (128, 128)
GRID_DOWNSAMPLE = 4  # -> (32, 32) competitive code grid
NUM_ORIENTATIONS = 6
MAX_SHIFT = 2  # ±2 grid cells translational tolerance

# Baseline (uncalibrated) thresholds — random/impostor CompCode distance ≈ 0.50;
# ordinal phase Hamming distance ≈ 0.50.
COMPCODE_DIST_THRESHOLD = 0.31
ORDINAL_HD_THRESHOLD = 0.36
MIN_LINE_ENERGY = 0.08
ENROLL_CONSISTENCY_MAX_DIST = 0.38

ALGORITHM_VERSION = "compcode-ordinal-gabor-v1"


def _build_gabor_bank() -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Build 6 zero-mean oriented Gabor kernels (even/real and odd/imag)."""
    ksize = 21
    half = ksize // 2
    yy, xx = np.mgrid[-half : half + 1, -half : half + 1].astype(np.float32)
    sigma = 4.2
    wavelength = 10.5
    gamma = 0.65
    env_templates = []
    even_kernels = []
    odd_kernels = []
    for k in range(NUM_ORIENTATIONS):
        theta = k * (np.pi / NUM_ORIENTATIONS)
        xp = xx * np.cos(theta) + yy * np.sin(theta)
        yp = -xx * np.sin(theta) + yy * np.cos(theta)
        env = np.exp(-(xp * xp + (gamma * yp) ** 2) / (2.0 * sigma * sigma))
        even = env * np.cos(2.0 * np.pi * xp / wavelength)
        even -= float(np.mean(even))
        odd = env * np.sin(2.0 * np.pi * xp / wavelength)
        odd -= float(np.mean(odd))
        even_kernels.append(even.astype(np.float32))
        odd_kernels.append(odd.astype(np.float32))
        env_templates.append(env)
    return even_kernels, odd_kernels


_EVEN_KERNELS, _ODD_KERNELS = _build_gabor_bank()


@dataclass(frozen=True)
class PalmFeatures:
    compcode_b64: str
    compcode_mask_b64: str
    ordinal_b64: str
    ordinal_mask_b64: str
    line_energy: float
    handedness: str


def _pack_u8(arr: np.ndarray) -> str:
    return base64.b64encode(arr.astype(np.uint8).ravel().tobytes()).decode("ascii")


def _unpack_u8(encoded: str, expected_len: int) -> np.ndarray:
    raw = np.frombuffer(base64.b64decode(encoded), dtype=np.uint8)
    if raw.size != expected_len:
        raise ValueError("Corrupted palm CompCode template length.")
    return raw


def _pack_bits(bits: np.ndarray) -> str:
    return base64.b64encode(np.packbits(bits.astype(np.uint8).ravel())).decode("ascii")


def _unpack_bits(encoded: str, total_bits: int) -> np.ndarray:
    raw = np.frombuffer(base64.b64decode(encoded), dtype=np.uint8)
    bits = np.unpackbits(raw)[:total_bits]
    if bits.size != total_bits:
        raise ValueError("Corrupted palm ordinal code length.")
    return bits


def validate_chirality(requested_side: str, handedness_hint: str | None) -> str:
    """
    Ensure requested palm side ('left' or 'right') strictly matches hand chirality.
    Fails closed when handedness is missing or mismatched.
    """
    if requested_side not in ("left", "right"):
        raise ValueError("Invalid palm side; expected 'left' or 'right'.")
    if not handedness_hint:
        raise ValueError(
            "Hand chirality metadata is required to prevent left/right palm substitution."
        )
    normalized = handedness_hint.strip().lower()
    if normalized not in ("left", "right"):
        raise ValueError(f"Invalid handedness label: {handedness_hint}")
    if normalized != requested_side:
        raise ValueError(
            f"Left/right mismatch: expected {requested_side.upper()} palm, detected {normalized.upper()} hand."
        )
    return normalized


def extract_palm_features(rgb: np.ndarray, handedness: str) -> PalmFeatures:
    pil = Image.fromarray(rgb).resize(PALM_ROI_SIZE, Image.Resampling.BICUBIC)
    gray = to_gray_float(np.asarray(pil, dtype=np.uint8))

    # Zero-mean local normalization removes skin color & global luminance entirely
    normed = local_contrast_normalize(gray, sigma=7.0)

    # Evaluate 6 oriented Gabor filters
    responses_even = np.stack(
        [ndimage.convolve(normed, k, mode="reflect") for k in _EVEN_KERNELS],
        axis=0,
    )  # (6, H, W)
    responses_odd = np.stack(
        [ndimage.convolve(normed, k, mode="reflect") for k in _ODD_KERNELS],
        axis=0,
    )

    # CompCode: palm lines appear as negative valleys in zero-mean Gabor response
    # Downsample responses by block averaging before argmin to improve stability
    gh = PALM_ROI_SIZE[1] // GRID_DOWNSAMPLE
    gw = PALM_ROI_SIZE[0] // GRID_DOWNSAMPLE
    even_ds = responses_even.reshape(NUM_ORIENTATIONS, gh, GRID_DOWNSAMPLE, gw, GRID_DOWNSAMPLE).mean(axis=(2, 4))
    odd_ds = responses_odd.reshape(NUM_ORIENTATIONS, gh, GRID_DOWNSAMPLE, gw, GRID_DOWNSAMPLE).mean(axis=(2, 4))

    # Dominant line orientation index (0..5)
    compcode = np.argmin(even_ds, axis=0).astype(np.uint8)  # (32, 32)
    strength = np.max(np.abs(even_ds), axis=0)
    line_energy = float(np.mean(strength))
    if line_energy < MIN_LINE_ENERGY:
        raise ValueError(
            "Insufficient palm line/crease texture detected. Show the center of your open palm clearly."
        )

    # Mask flat featureless cells (background/low-response areas)
    mask_thresh = float(np.percentile(strength, 20))
    comp_mask = (strength > mask_thresh).astype(np.uint8)

    # Ordinal phase bits: sign of odd & orthogonal even Gabor responses (3 pairs)
    ord_bits = []
    ord_masks = []
    for k in (0, 2, 4):
        mag = np.hypot(even_ds[k], odd_ds[k])
        valid = (mag > float(np.percentile(mag, 15))).astype(np.uint8)
        ord_bits.extend([(even_ds[k] >= 0.0).astype(np.uint8), (odd_ds[k] >= 0.0).astype(np.uint8)])
        ord_masks.extend([valid, valid])

    # Pairwise orthogonal even-filter comparisons (true ordinal code)
    for k1, k2 in ((0, 3), (1, 4), (2, 5)):
        diff = even_ds[k1] - even_ds[k2]
        valid = (np.abs(diff) > float(np.percentile(np.abs(diff), 15))).astype(np.uint8)
        ord_bits.append((diff >= 0.0).astype(np.uint8))
        ord_masks.append(valid)

    return PalmFeatures(
        compcode_b64=_pack_u8(compcode),
        compcode_mask_b64=_pack_bits(comp_mask),
        ordinal_b64=_pack_bits(np.stack(ord_bits, axis=0)),
        ordinal_mask_b64=_pack_bits(np.stack(ord_masks, axis=0)),
        line_energy=round(line_energy, 4),
        handedness=handedness,
    )


def _compcode_circular_distance(
    ca: np.ndarray,
    ma: np.ndarray,
    cb: np.ndarray,
    mb: np.ndarray,
) -> float:
    """
    Shift-tolerant normalized circular orientation distance in [0, 1].
    Orientation indices lie in Z_6; max circular angular diff is 3.
    Uniform random orientations give expected distance = (0+1+2+3+2+1)/6 / 3 = 0.50.
    """
    h, w = ca.shape
    best = 1.0
    for dy in range(-MAX_SHIFT, MAX_SHIFT + 1):
        for dx in range(-MAX_SHIFT, MAX_SHIFT + 1):
            y0a, y1a = max(0, dy), min(h, h + dy)
            x0a, x1a = max(0, dx), min(w, w + dx)
            y0b, y1b = max(0, -dy), min(h, h - dy)
            x0b, x1b = max(0, -dx), min(w, w - dx)

            jm = (ma[y0a:y1a, x0a:x1a] & mb[y0b:y1b, x0b:x1b]).astype(bool)
            denom = int(np.sum(jm))
            if denom < 200:
                continue
            d = np.abs(ca[y0a:y1a, x0a:x1a].astype(np.int16) - cb[y0b:y1b, x0b:x1b].astype(np.int16))
            circ = np.minimum(d, NUM_ORIENTATIONS - d)
            dist = float(np.sum(circ[jm])) / float(denom * (NUM_ORIENTATIONS / 2.0))
            if dist < best:
                best = dist
    return best


def _ordinal_hd_shifted(
    oa: np.ndarray,
    oma: np.ndarray,
    ob: np.ndarray,
    omb: np.ndarray,
) -> float:
    _, h, w = oa.shape
    best = 1.0
    for dy in range(-MAX_SHIFT, MAX_SHIFT + 1):
        for dx in range(-MAX_SHIFT, MAX_SHIFT + 1):
            y0a, y1a = max(0, dy), min(h, h + dy)
            x0a, x1a = max(0, dx), min(w, w + dx)
            y0b, y1b = max(0, -dy), min(h, h - dy)
            x0b, x1b = max(0, -dx), min(w, w - dx)

            jm = (oma[:, y0a:y1a, x0a:x1a] & omb[:, y0b:y1b, x0b:x1b]).astype(bool)
            denom = int(np.sum(jm))
            if denom < 512:
                continue
            hd = float(np.sum(np.bitwise_xor(oa[:, y0a:y1a, x0a:x1a], ob[:, y0b:y1b, x0b:x1b])[jm])) / float(denom)
            if hd < best:
                best = hd
    return best


def compare_palm_features(a: dict[str, Any], b: dict[str, Any]) -> tuple[float, float]:
    gh = PALM_ROI_SIZE[1] // GRID_DOWNSAMPLE
    gw = PALM_ROI_SIZE[0] // GRID_DOWNSAMPLE
    cells = gh * gw
    ord_shape = (9, gh, gw)
    ord_bits = int(np.prod(ord_shape))

    ca = _unpack_u8(a["compcode_b64"], cells).reshape((gh, gw))
    ma = _unpack_bits(a["compcode_mask_b64"], cells).reshape((gh, gw))
    cb = _unpack_u8(b["compcode_b64"], cells).reshape((gh, gw))
    mb = _unpack_bits(b["compcode_mask_b64"], cells).reshape((gh, gw))

    oa = _unpack_bits(a["ordinal_b64"], ord_bits).reshape(ord_shape)
    oma = _unpack_bits(a["ordinal_mask_b64"], ord_bits).reshape(ord_shape)
    ob = _unpack_bits(b["ordinal_b64"], ord_bits).reshape(ord_shape)
    omb = _unpack_bits(b["ordinal_mask_b64"], ord_bits).reshape(ord_shape)

    cc_dist = _compcode_circular_distance(ca, ma, cb, mb)
    ord_hd = _ordinal_hd_shifted(oa, oma, ob, omb)
    return cc_dist, ord_hd


def verify_palm_against_template(
    probe: PalmFeatures,
    template: dict[str, Any],
) -> tuple[bool, dict[str, float]]:
    if template.get("handedness") and template["handedness"] != probe.handedness:
        return False, {"handedness_mismatch": 1.0}

    probe_dict = {
        "compcode_b64": probe.compcode_b64,
        "compcode_mask_b64": probe.compcode_mask_b64,
        "ordinal_b64": probe.ordinal_b64,
        "ordinal_mask_b64": probe.ordinal_mask_b64,
    }
    samples = template.get("samples")
    if not isinstance(samples, list) or len(samples) == 0:
        raise ValueError("Invalid or empty enrolled palm template.")

    cc_dists = []
    ord_hds = []
    for ref in samples:
        cc, ohd = compare_palm_features(probe_dict, ref)
        cc_dists.append(cc)
        ord_hds.append(ohd)

    best_cc = float(min(cc_dists))
    best_ord = float(min(ord_hds))
    matched = (best_cc <= COMPCODE_DIST_THRESHOLD) and (best_ord <= ORDINAL_HD_THRESHOLD)
    return matched, {
        "compcode_dist": round(best_cc, 4),
        "ordinal_hd": round(best_ord, 4),
        "compcode_threshold": COMPCODE_DIST_THRESHOLD,
        "ordinal_threshold": ORDINAL_HD_THRESHOLD,
    }
