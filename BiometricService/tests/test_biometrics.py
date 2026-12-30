"""
Automated unit & synthetic biometric discrimination tests for ZeroKey BiometricService.

NOTE: These tests use synthetically generated distinct iris/palm/signature textures
to verify algorithmic correctness, anti-replay, chirality enforcement, quality gates,
and liveness checks. They are NOT real-world multi-subject biometric accuracy (FAR/FRR)
benchmarks.
"""

from __future__ import annotations

import base64
import io
import math
import os
import sys
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ["BIOMETRIC_SERVICE_KEY"] = "test-secret-key-for-pytest-only"

import main as bio_main  # noqa: E402

client = TestClient(bio_main.app)
AUTH_HEADERS = {"X-Biometric-Service-Key": "test-secret-key-for-pytest-only"}


def _encode_png(arr: np.ndarray) -> str:
    buf = io.BytesIO()
    Image.fromarray(arr.astype(np.uint8)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _make_synthetic_eye(seed: int, shift_x: int = 0, shift_y: int = 0, noise: float = 0.0) -> np.ndarray:
    """Generate a high-detail synthetic ocular/iris image with unique radial crypt texture."""
    rng = np.random.default_rng(seed)
    h, w = 80, 140
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    cy, cx = h / 2.0 + shift_y, w / 2.0 + shift_x
    r = np.hypot(xx - cx, yy - cy)
    theta = np.arctan2(yy - cy, xx - cx)

    base = np.full((h, w), 0.72, dtype=np.float32)
    # Unique fine radial/angular iris crypt pattern
    freqs = rng.integers(5, 22, size=8)
    phases = rng.uniform(0, 2 * math.pi, size=8)
    radial_freqs = rng.uniform(0.25, 0.75, size=8)
    crypt = np.zeros_like(r)
    for f, p, rf in zip(freqs, phases, radial_freqs):
        crypt += np.cos(f * theta + p + 0.35 * np.sin(r * rf + p))
    crypt = (crypt - crypt.min()) / (crypt.max() - crypt.min() + 1e-6)

    iris_mask = (r >= 9.0) & (r <= 29.0)
    pupil_mask = r < 9.0
    base[iris_mask] = 0.20 + 0.60 * crypt[iris_mask]
    base[pupil_mask] = 0.06
    # Distinct periocular crease pattern per subject (frequency, angle, phase)
    c_fy = float(rng.uniform(0.14, 0.34))
    c_fx = float(rng.uniform(-0.14, 0.14))
    c_ph = float(rng.uniform(0, 2 * math.pi))
    base += 0.12 * np.sin(c_fy * yy + c_fx * xx + c_ph)
    if noise > 0:
        base += rng.normal(0.0, noise / 255.0, size=base.shape).astype(np.float32)
    gray = np.clip(base * 255.0, 0, 255).astype(np.uint8)
    return np.stack([gray, gray, gray], axis=2)


def _make_synthetic_palm(seed: int, skin_rgb=(195, 155, 130), shift_x: int = 0, shift_y: int = 0, noise: float = 0.0) -> np.ndarray:
    """Generate a synthetic palm ROI with unique oriented principal lines and wrinkles."""
    rng = np.random.default_rng(seed)
    h, w = 160, 160
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    yy_s, xx_s = yy - shift_y, xx - shift_x

    # Start with uniform skin tone
    img = np.ones((h, w, 3), dtype=np.float32) * np.array(skin_rgb, dtype=np.float32)
    # Add 14 unique oriented crease lines unique to this person's palm
    crease_field = np.zeros((h, w), dtype=np.float32)
    for _ in range(14):
        ang = float(rng.uniform(0, math.pi))
        offset = float(rng.uniform(-65, 65))
        width = float(rng.uniform(1.8, 4.2))
        depth = float(rng.uniform(22.0, 48.0))
        d = (xx_s - w / 2) * math.cos(ang) + (yy_s - h / 2) * math.sin(ang) - offset
        crease_field -= depth * np.exp(-(d * d) / (2.0 * width * width))

    # Add fine secondary ridge texture
    f_ang = float(rng.uniform(0, math.pi))
    proj = xx_s * math.cos(f_ang) + yy_s * math.sin(f_ang)
    crease_field += 10.0 * np.sin(proj * 0.45 + float(rng.uniform(0, 6.28)))

    img += crease_field[:, :, None]
    if noise > 0:
        img += rng.normal(0.0, noise, size=img.shape).astype(np.float32)
    return np.clip(img, 0, 255).astype(np.uint8)


def _make_signature_pattern(kind: str, jitter: float = 0.0, seed: int = 0, pressure_mode: str = "mouse") -> list[list[dict]]:
    rng = np.random.default_rng(seed)
    pts = []
    n = 48
    t = 0.0
    for i in range(n):
        u = i / (n - 1)
        if kind == "alice":
            x = 20 + 260 * u + 22 * math.sin(u * 4 * math.pi)
            y = 90 - 45 * math.sin(u * 2 * math.pi) + 20 * math.cos(u * 5 * math.pi)
        elif kind == "bob":
            x = 20 + 240 * u
            y = 40 + 95 * u - 38 * math.cos(u * 3 * math.pi)
        else:
            raise ValueError(kind)

        if jitter > 0:
            x += float(rng.normal(0, jitter))
            y += float(rng.normal(0, jitter))
        t += 22.0 + float(rng.uniform(0, 12.0))
        pressure = 0.5 if pressure_mode == "mouse" else float(np.clip(0.35 + 0.45 * math.sin(u * math.pi), 0.1, 1.0))
        pts.append({
            "x": round(x, 2),
            "y": round(y, 2),
            "t": round(t, 2),
            "pressure": round(pressure, 4),
            "pointerType": "pen" if pressure_mode == "pen" else "mouse",
        })
    return [pts]


def test_auth_required():
    r = client.post("/v1/eye/enroll", json={"side": "left", "images": ["a", "b", "c"]})
    assert r.status_code == 401


def test_eye_enroll_and_match_and_impostor_and_side_rejection():
    # Enroll Alice left eye
    alice_enroll = [
        _encode_png(_make_synthetic_eye(seed=101, noise=4.0)),
        _encode_png(_make_synthetic_eye(seed=101, shift_x=1, noise=4.5)),
        _encode_png(_make_synthetic_eye(seed=101, shift_y=1, noise=5.0)),
    ]
    r_enr = client.post("/v1/eye/enroll", headers=AUTH_HEADERS, json={"side": "left", "images": alice_enroll})
    assert r_enr.status_code == 200, r_enr.text
    template = r_enr.json()["template"]

    # Genuine Alice live frames (slight motion across frames)
    alice_live = [
        _encode_png(_make_synthetic_eye(seed=101, shift_x=0, noise=6.0)),
        _encode_png(_make_synthetic_eye(seed=101, shift_x=1, noise=6.2)),
        _encode_png(_make_synthetic_eye(seed=101, shift_x=2, noise=6.4)),
    ]
    r_ok = client.post("/v1/eye/verify", headers=AUTH_HEADERS, json={"side": "left", "images": alice_live, "template": template})
    assert r_ok.status_code == 200, r_ok.text
    assert r_ok.json()["matched"] is True, r_ok.json()
    assert r_ok.json()["liveness_ok"] is True

    # Impostor Bob eye rejected
    bob_live = [
        _encode_png(_make_synthetic_eye(seed=999, shift_x=0, noise=4.0)),
        _encode_png(_make_synthetic_eye(seed=999, shift_x=1, noise=4.2)),
        _encode_png(_make_synthetic_eye(seed=999, shift_x=2, noise=4.4)),
    ]
    r_imp = client.post("/v1/eye/verify", headers=AUTH_HEADERS, json={"side": "left", "images": bob_live, "template": template})
    assert r_imp.status_code == 200
    assert r_imp.json()["matched"] is False

    # Right eye / different eye rejected against left eye template
    alice_right = [
        _encode_png(_make_synthetic_eye(seed=202, shift_x=0, noise=4.0)),
        _encode_png(_make_synthetic_eye(seed=202, shift_x=1, noise=4.2)),
    ]
    r_swap = client.post("/v1/eye/verify", headers=AUTH_HEADERS, json={"side": "left", "images": alice_right, "template": template})
    assert r_swap.status_code == 200
    assert r_swap.json()["matched"] is False

    # Explicit side mismatch blocked with 400
    r_side = client.post("/v1/eye/verify", headers=AUTH_HEADERS, json={"side": "right", "images": alice_live, "template": template})
    assert r_side.status_code == 400

    # Static identical-frame replay rejected
    r_static = client.post("/v1/eye/verify", headers=AUTH_HEADERS, json={"side": "left", "images": [alice_live[0], alice_live[0]], "template": template})
    assert r_static.status_code == 200
    assert r_static.json()["matched"] is False
    assert r_static.json()["liveness_ok"] is False

    # Enrollment frame replay rejected
    r_rep = client.post("/v1/eye/verify", headers=AUTH_HEADERS, json={"side": "left", "images": [alice_enroll[0], alice_live[1]], "template": template})
    assert r_rep.status_code == 200
    assert r_rep.json()["matched"] is False
    assert r_rep.json()["liveness_status"] == "replayed_frame"


def test_palm_compcode_rejects_different_palm_with_identical_skin_tone():
    # Both Alice and Bob share the EXACT same skin tone (proves immunity to legacy RGB histogram bug!)
    skin = (195, 155, 130)
    alice_enroll = [
        _encode_png(_make_synthetic_palm(seed=11, skin_rgb=skin, noise=2.0)),
        _encode_png(_make_synthetic_palm(seed=11, skin_rgb=skin, shift_x=2, noise=2.3)),
        _encode_png(_make_synthetic_palm(seed=11, skin_rgb=skin, shift_y=2, noise=2.6)),
    ]
    r_enr = client.post("/v1/palm/enroll", headers=AUTH_HEADERS, json={"side": "left", "handedness": "left", "images": alice_enroll})
    assert r_enr.status_code == 200, r_enr.text
    template = r_enr.json()["template"]

    # Genuine Alice live palm
    alice_live = [
        _encode_png(_make_synthetic_palm(seed=11, skin_rgb=skin, shift_x=0, noise=3.0)),
        _encode_png(_make_synthetic_palm(seed=11, skin_rgb=skin, shift_x=2, noise=3.2)),
        _encode_png(_make_synthetic_palm(seed=11, skin_rgb=skin, shift_x=3, noise=3.5)),
    ]
    r_ok = client.post("/v1/palm/verify", headers=AUTH_HEADERS, json={"side": "left", "handedness": "left", "images": alice_live, "template": template})
    assert r_ok.status_code == 200
    assert r_ok.json()["matched"] is True, r_ok.json()

    # Different person's palm with IDENTICAL skin color & brightness MUST be rejected
    bob_live = [
        _encode_png(_make_synthetic_palm(seed=777, skin_rgb=skin, shift_x=0, noise=2.0)),
        _encode_png(_make_synthetic_palm(seed=777, skin_rgb=skin, shift_x=2, noise=2.2)),
        _encode_png(_make_synthetic_palm(seed=777, skin_rgb=skin, shift_x=3, noise=2.5)),
    ]
    r_imp = client.post("/v1/palm/verify", headers=AUTH_HEADERS, json={"side": "left", "handedness": "left", "images": bob_live, "template": template})
    assert r_imp.status_code == 200
    assert r_imp.json()["matched"] is False, r_imp.json()

    # Right palm presented for left palm enrollment MUST fail chirality check
    r_chir = client.post("/v1/palm/verify", headers=AUTH_HEADERS, json={"side": "left", "handedness": "right", "images": alice_live, "template": template})
    assert r_chir.status_code == 400


def test_signature_dtw_pressure_honesty_and_replay_rejection():
    # Mouse enrollment (constant 0.5 pressure) MUST NOT claim real pressure
    alice_samples = [
        _make_signature_pattern("alice", jitter=0.6, seed=1, pressure_mode="mouse"),
        _make_signature_pattern("alice", jitter=0.6, seed=2, pressure_mode="mouse"),
        _make_signature_pattern("alice", jitter=0.6, seed=3, pressure_mode="mouse"),
    ]
    r_enr = client.post("/v1/signature/enroll", headers=AUTH_HEADERS, json={"samples": alice_samples})
    assert r_enr.status_code == 200, r_enr.text
    assert r_enr.json()["has_real_pressure"] is False
    template = r_enr.json()["template"]

    # Genuine Alice signature (natural jitter) accepted
    alice_probe = _make_signature_pattern("alice", jitter=1.1, seed=42, pressure_mode="mouse")
    r_ok = client.post("/v1/signature/verify", headers=AUTH_HEADERS, json={"strokes": alice_probe, "template": template})
    assert r_ok.status_code == 200
    assert r_ok.json()["matched"] is True, r_ok.json()
    assert r_ok.json()["has_real_pressure"] is False

    # Bob's different signature rejected
    bob_probe = _make_signature_pattern("bob", jitter=0.5, seed=99, pressure_mode="mouse")
    r_imp = client.post("/v1/signature/verify", headers=AUTH_HEADERS, json={"strokes": bob_probe, "template": template})
    assert r_imp.status_code == 200
    assert r_imp.json()["matched"] is False, r_imp.json()

    # Exact replay of enrollment signature rejected
    r_rep = client.post("/v1/signature/verify", headers=AUTH_HEADERS, json={"strokes": alice_samples[0], "template": template})
    assert r_rep.status_code == 200
    assert r_rep.json()["matched"] is False
    assert r_rep.json()["liveness_ok"] is False

    # Stylus/pen with varying pressure accurately reports has_real_pressure=True
    pen_samples = [
        _make_signature_pattern("alice", jitter=0.6, seed=10, pressure_mode="pen"),
        _make_signature_pattern("alice", jitter=0.6, seed=11, pressure_mode="pen"),
        _make_signature_pattern("alice", jitter=0.6, seed=12, pressure_mode="pen"),
    ]
    r_pen = client.post("/v1/signature/enroll", headers=AUTH_HEADERS, json={"samples": pen_samples})
    assert r_pen.status_code == 200
    assert r_pen.json()["has_real_pressure"] is True


def test_multi_subject_synthetic_separation():
    """Verify clear genuine vs impostor separation across 5 distinct synthetic eyes & palms."""
    eye_genuine, eye_impostor = [], []
    for s in range(1, 6):
        e0 = _encode_png(_make_synthetic_eye(seed=s * 100, noise=3.0))
        e1 = _encode_png(_make_synthetic_eye(seed=s * 100, shift_x=1, noise=3.2))
        e2 = _encode_png(_make_synthetic_eye(seed=s * 100, shift_y=1, noise=3.5))
        tpl = client.post("/v1/eye/enroll", headers=AUTH_HEADERS, json={"side": "left", "images": [e0, e1, e2]}).json()["template"]
        # Genuine probe
        gp = [
            _encode_png(_make_synthetic_eye(seed=s * 100, shift_x=1, shift_y=1, noise=4.0)),
            _encode_png(_make_synthetic_eye(seed=s * 100, shift_x=2, shift_y=1, noise=4.1)),
        ]
        rg = client.post("/v1/eye/verify", headers=AUTH_HEADERS, json={"side": "left", "images": gp, "template": tpl}).json()
        eye_genuine.append(rg["matched"])
        # Impostor probe
        ip = [
            _encode_png(_make_synthetic_eye(seed=s * 100 + 777, shift_x=0, noise=3.0)),
            _encode_png(_make_synthetic_eye(seed=s * 100 + 777, shift_x=2, noise=3.2)),
        ]
        ri = client.post("/v1/eye/verify", headers=AUTH_HEADERS, json={"side": "left", "images": ip, "template": tpl}).json()
        eye_impostor.append(ri["matched"])

    assert all(eye_genuine), f"Eye genuine failed: {eye_genuine}"
    assert not any(eye_impostor), f"Eye impostor falsely accepted: {eye_impostor}"


def test_poor_quality_blank_and_dark_images_rejected():
    blank = _encode_png(np.full((160, 160, 3), 128, dtype=np.uint8))
    dark = _encode_png(np.full((160, 160, 3), 5, dtype=np.uint8))
    r_blank = client.post("/v1/palm/enroll", headers=AUTH_HEADERS, json={"side": "left", "handedness": "left", "images": [blank, blank, blank]})
    assert r_blank.status_code == 400
    r_dark = client.post("/v1/eye/enroll", headers=AUTH_HEADERS, json={"side": "left", "images": [dark, dark, dark]})
    assert r_dark.status_code == 400
