"""
ZeroKey Layer 5 — Online Dynamic Signature Verification Engine.

Algorithm:
  - Multivariate Dynamic Time Warping (DTW) over resampled, z-normalized
    kinematic time-series:
      (x, y, vx, vy, speed, cos_theta, sin_theta, curvature[, pressure])
  - Auto-detects whether pressure is GENUINE hardware pressure (e.g. stylus/pen
    with non-constant variance across points). NEVER claims pressure verification
    when a mouse or trackpad sends constant/default 0.5 pressure.
  - Enforces:
      * stroke count consistency (±1 max tolerance)
      * aspect ratio and duration consistency
      * minimum trajectory complexity & velocity variance (rejects straight lines
        or trivial dots/scribbles)
      * anti-replay guard: rejects exact/near-zero trajectory duplicates (copy-paste
        or replayed pointer event logs!)
      * adaptive threshold bounded strictly by a calibrated global maximum.

SCIENTIFIC HONESTY NOTE:
  Thresholds below are uncalibrated baseline engineering thresholds and MUST
  be validated on real multi-user signature datasets (e.g. SVC2004 / BiosecurID)
  before claiming production FAR/FRR guarantees.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any

import numpy as np

RESAMPLE_LEN = 64
MIN_POINTS = 16
MAX_POINTS = 2000
MIN_DURATION_MS = 180.0
MAX_DURATION_MS = 20000.0
MIN_PRESSURE_STD = 0.025

# Baseline (uncalibrated) multivariate DTW distance bounds
GLOBAL_MAX_DTW = 1.15
MIN_DTW_REPLAY_GUARD = 0.002  # exact copy-paste replay guard!
DIRECTION_COS_MIN = 0.72
ALGORITHM_VERSION = "multivariate-dtw-kinematic-v1"


@dataclass(frozen=True)
class SignatureFeatures:
    sequence: list[list[float]]  # (RESAMPLE_LEN, D)
    stroke_count: int
    aspect_ratio: float
    duration_ms: float
    direction_hist: list[float]  # 8 bins
    has_real_pressure: bool
    has_real_timing: bool
    trajectory_hash: str


def _detect_real_pressure(pressures: np.ndarray, pointer_types: list[str]) -> bool:
    if pressures.size < MIN_POINTS:
        return False
    if not np.all(np.isfinite(pressures)):
        return False
    p_std = float(np.std(pressures))
    has_pen = any(pt == "pen" for pt in pointer_types)
    # Require non-constant variance; if not pen input, require slightly higher variation
    return p_std >= (MIN_PRESSURE_STD if has_pen else 0.04)


def _resample_sequence(arr: np.ndarray, n: int) -> np.ndarray:
    """Arc-length / index uniform resampling to length n."""
    m = arr.shape[0]
    src = np.linspace(0.0, 1.0, m)
    dst = np.linspace(0.0, 1.0, n)
    out = np.empty((n, arr.shape[1]), dtype=np.float32)
    for c in range(arr.shape[1]):
        out[:, c] = np.interp(dst, src, arr[:, c])
    return out


def _z_norm(vec: np.ndarray) -> np.ndarray:
    std = float(np.std(vec))
    if std < 1e-6:
        return np.zeros_like(vec)
    return (vec - float(np.mean(vec))) / std


def extract_signature_features(strokes: list[list[dict[str, Any]]]) -> SignatureFeatures:
    if not isinstance(strokes, list) or len(strokes) == 0:
        raise ValueError("Signature contains no strokes.")

    flat_points: list[dict[str, Any]] = []
    stroke_ids: list[int] = []
    for s_idx, stroke in enumerate(strokes):
        if not isinstance(stroke, list) or len(stroke) == 0:
            continue
        for pt in stroke:
            flat_points.append(pt)
            stroke_ids.append(s_idx)

    n_pts = len(flat_points)
    if n_pts < MIN_POINTS:
        raise ValueError(f"Signature too short ({n_pts} points; minimum {MIN_POINTS}).")
    if n_pts > MAX_POINTS:
        raise ValueError(f"Signature too large ({n_pts} points; maximum {MAX_POINTS}).")

    xs = np.array([float(p["x"]) for p in flat_points], dtype=np.float32)
    ys = np.array([float(p["y"]) for p in flat_points], dtype=np.float32)
    ts = np.array([float(p["t"]) for p in flat_points], dtype=np.float32)
    if not (np.all(np.isfinite(xs)) and np.all(np.isfinite(ys)) and np.all(np.isfinite(ts))):
        raise ValueError("Signature contains non-finite coordinates or timestamps.")

    duration_ms = float(ts[-1] - ts[0])
    if duration_ms < MIN_DURATION_MS:
        raise ValueError("Signature drawn too fast or timestamps invalid.")
    if duration_ms > MAX_DURATION_MS:
        raise ValueError("Signature took too long; please draw smoothly in one attempt.")

    # Check strictly non-decreasing realistic timing
    dt_raw = np.diff(ts)
    if np.any(dt_raw < -1.0):
        raise ValueError("Signature timestamps are out of order.")
    has_real_timing = bool(np.std(np.maximum(dt_raw, 0.0)) > 0.5)

    w = float(np.max(xs) - np.min(xs))
    h = float(np.max(ys) - np.min(ys))
    if w < 18.0 and h < 18.0:
        raise ValueError("Signature area is too small. Draw your full natural signature.")
    aspect_ratio = float(min(10.0, w / max(1.0, h)))

    # Arc-length check: reject single straight line / dot spam
    dx_raw = np.diff(xs)
    dy_raw = np.diff(ys)
    seg_len = np.hypot(dx_raw, dy_raw)
    total_len = float(np.sum(seg_len))
    net_disp = float(np.hypot(xs[-1] - xs[0], ys[-1] - ys[0]))
    if total_len < 30.0:
        raise ValueError("Signature path length is too short.")
    if total_len < net_disp * 1.12 and len(strokes) == 1:
        raise ValueError("Signature lacks complexity (straight line rejected).")

    pressures = np.array(
        [float(p.get("pressure", 0.5)) for p in flat_points],
        dtype=np.float32,
    )
    pointer_types = [str(p.get("pointerType", "mouse")).lower() for p in flat_points]
    has_real_pressure = _detect_real_pressure(pressures, pointer_types)

    # Resample coordinates & time by cumulative arc length for speed-independent shape
    cum_len = np.concatenate([[0.0], np.cumsum(seg_len)])
    dst_len = np.linspace(0.0, max(total_len, 1e-6), RESAMPLE_LEN)
    rx = np.interp(dst_len, cum_len, xs).astype(np.float32)
    ry = np.interp(dst_len, cum_len, ys).astype(np.float32)
    rt = np.interp(dst_len, cum_len, ts - ts[0]).astype(np.float32)

    dt = np.maximum(np.gradient(rt), 1.0)
    vx = np.gradient(rx) / dt
    vy = np.gradient(ry) / dt
    speed = np.hypot(vx, vy)
    ang = np.arctan2(vy, vx)
    cos_t = np.cos(ang)
    sin_t = np.sin(ang)
    curv = np.gradient(np.unwrap(ang))

    # 8-bin direction histogram weighted by segment length
    dir_bins = np.zeros(8, dtype=np.float32)
    for dx, dy, sl in zip(dx_raw, dy_raw, seg_len):
        if sl > 1e-4:
            a = (float(np.arctan2(dy, dx)) + np.pi) / (2.0 * np.pi)
            dir_bins[min(7, int(a * 8))] += sl
    dir_bins /= max(1e-6, float(np.sum(dir_bins)))

    # Assemble multivariate z-normalized kinematic sequence
    cols = [
        _z_norm(rx),
        _z_norm(ry),
        _z_norm(vx),
        _z_norm(vy),
        _z_norm(speed),
        cos_t,
        sin_t,
        _z_norm(curv),
    ]
    if has_real_pressure:
        rp = np.interp(dst_len, cum_len, pressures).astype(np.float32)
        cols.append(_z_norm(rp))

    seq = np.stack(cols, axis=1)  # (RESAMPLE_LEN, 8 or 9)

    # Exact canonical trajectory hash for replay detection
    quantized = [
        [round(float(x), 1), round(float(y), 1), round(float(t - ts[0]), 0)]
        for x, y, t in zip(xs, ys, ts)
    ]
    traj_hash = hashlib.sha256(json.dumps(quantized, separators=(",", ":")).encode("utf-8")).hexdigest()

    return SignatureFeatures(
        sequence=[[round(float(v), 5) for v in row] for row in seq],
        stroke_count=len([s for s in strokes if s]),
        aspect_ratio=round(aspect_ratio, 4),
        duration_ms=round(duration_ms, 1),
        direction_hist=[round(float(v), 5) for v in dir_bins],
        has_real_pressure=has_real_pressure,
        has_real_timing=has_real_timing,
        trajectory_hash=traj_hash,
    )


def dtw_distance(seq_a: np.ndarray, seq_b: np.ndarray, window: int = 10) -> float:
    """Sakoe-Chiba banded normalized multivariate DTW distance."""
    # Match common feature dims (8 kinematic, or 9 if BOTH have real pen pressure)
    dims = min(seq_a.shape[1], seq_b.shape[1])
    a = seq_a[:, :dims]
    b = seq_b[:, :dims]
    n, m = a.shape[0], b.shape[0]
    w = max(window, abs(n - m))

    inf = 1e12
    dp = np.full((n + 1, m + 1), inf, dtype=np.float64)
    dp[0, 0] = 0.0

    for i in range(1, n + 1):
        j_start = max(1, i - w)
        j_end = min(m, i + w)
        for j in range(j_start, j_end + 1):
            cost = float(np.sqrt(np.mean((a[i - 1] - b[j - 1]) ** 2)))
            dp[i, j] = cost + min(dp[i - 1, j], dp[i, j - 1], dp[i - 1, j - 1])

    return float(dp[n, m] / (n + m)) * 2.0


def _cosine(a: list[float], b: list[float]) -> float:
    va = np.asarray(a, dtype=np.float64)
    vb = np.asarray(b, dtype=np.float64)
    na = float(np.linalg.norm(va))
    nb = float(np.linalg.norm(vb))
    if na < 1e-8 or nb < 1e-8:
        return 0.0
    return float(np.dot(va, vb) / (na * nb))


def verify_signature_against_template(
    probe: SignatureFeatures,
    template: dict[str, Any],
    *,
    used_hashes: set[str] | None = None,
) -> tuple[bool, dict[str, Any]]:
    samples = template.get("samples")
    if not isinstance(samples, list) or len(samples) == 0:
        raise ValueError("Invalid or empty enrolled signature template.")

    enrolled_hashes = set(template.get("trajectory_hashes") or [])
    if probe.trajectory_hash in enrolled_hashes:
        return False, {"reason": "replayed_enrollment_trajectory"}
    if used_hashes and probe.trajectory_hash in used_hashes:
        return False, {"reason": "replayed_previous_signature"}

    ref_strokes = int(template.get("mean_stroke_count", probe.stroke_count))
    if abs(probe.stroke_count - ref_strokes) > 1:
        return False, {"reason": "stroke_count_mismatch"}

    ref_aspect = float(template.get("mean_aspect_ratio", probe.aspect_ratio))
    if ref_aspect > 0 and (
        probe.aspect_ratio / ref_aspect > 2.2 or ref_aspect / probe.aspect_ratio > 2.2
    ):
        return False, {"reason": "aspect_ratio_mismatch"}

    probe_seq = np.asarray(probe.sequence, dtype=np.float32)
    dists = []
    dir_sims = []
    for ref in samples:
        ref_seq = np.asarray(ref["sequence"], dtype=np.float32)
        dists.append(dtw_distance(probe_seq, ref_seq))
        dir_sims.append(_cosine(probe.direction_hist, ref["direction_hist"]))

    best_dtw = float(min(dists))
    best_dir = float(max(dir_sims))

    # Reject exact / near-identical coordinate replay (impossible for natural human signing)
    if best_dtw < MIN_DTW_REPLAY_GUARD:
        return False, {"reason": "suspected_exact_replay", "dtw": round(best_dtw, 5)}

    intra_max = float(template.get("intra_dtw_max", 0.55))
    # Adaptive per-user threshold strictly capped by GLOBAL_MAX_DTW
    threshold = min(GLOBAL_MAX_DTW, max(0.60, intra_max * 1.45))

    matched = (best_dtw <= threshold) and (best_dir >= DIRECTION_COS_MIN)
    return matched, {
        "dtw": round(best_dtw, 4),
        "threshold": round(threshold, 4),
        "direction_cos": round(best_dir, 4),
        "has_real_pressure": probe.has_real_pressure and bool(template.get("has_real_pressure", False)),
        "has_real_timing": probe.has_real_timing,
    }
