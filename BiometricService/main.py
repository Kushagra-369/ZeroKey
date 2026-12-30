"""
ZeroKey Layer 5 Biometric Inference Service (FastAPI).

Independently enrolls and verifies 5 biometric factors:
  1. left_eye   — Daugman 1D Log-Gabor IrisCode + Periocular 2D Gabor phase
  2. right_eye  — Daugman 1D Log-Gabor IrisCode + Periocular 2D Gabor phase
  3. left_palm  — Competitive Code (6-orientation 2D Gabor) + Ordinal phase
  4. right_palm — Competitive Code (6-orientation 2D Gabor) + Ordinal phase
  5. signature  — Multivariate DTW (kinematics + conditional real pen pressure)

Security:
  - Requires shared secret header `X-Biometric-Service-Key` (hmac.compare_digest).
  - Never logs templates, images, embeddings, or signature coordinates.
  - Fails closed on poor quality, suspected spoofs, duplicates, or missing metadata.
  - Honestly reports `validation_status = "unvalidated_baseline"` until evaluated
    on real multi-subject datasets.
"""

from __future__ import annotations

import hmac
import os
from contextlib import asynccontextmanager
from typing import Any, Literal

import numpy as np
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from common import (
    check_multiframe_liveness,
    compute_quality_metrics,
    decode_image_b64,
    sha256_hex,
)
from eye_engine import (
    ALGORITHM_VERSION as EYE_ALGO_VERSION,
    ENROLL_CONSISTENCY_MAX_HD as EYE_ENROLL_MAX_HD,
    compare_eye_features,
    extract_eye_features,
    verify_eye_against_template,
)
from palm_engine import (
    ALGORITHM_VERSION as PALM_ALGO_VERSION,
    ENROLL_CONSISTENCY_MAX_DIST as PALM_ENROLL_MAX_DIST,
    compare_palm_features,
    extract_palm_features,
    validate_chirality,
    verify_palm_against_template,
)
from signature_engine import (
    ALGORITHM_VERSION as SIG_ALGO_VERSION,
    dtw_distance,
    extract_signature_features,
    verify_signature_against_template,
)

SERVICE_KEY = os.getenv("BIOMETRIC_SERVICE_KEY", "")


def verify_service_key(provided: str | None) -> None:
    expected = SERVICE_KEY or os.getenv("BIOMETRIC_SERVICE_KEY", "")
    if not expected or not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=401, detail="Unauthorized")


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not (SERVICE_KEY or os.getenv("BIOMETRIC_SERVICE_KEY", "")):
        raise RuntimeError("BIOMETRIC_SERVICE_KEY is not configured.")
    yield


app = FastAPI(
    title="ZeroKey Layer 5 Biometric Service",
    version="2.0.0",
    lifespan=lifespan,
)


class EyeEnrollRequest(BaseModel):
    side: Literal["left", "right"]
    images: list[str] = Field(..., min_length=3, max_length=6)
    iris_centers: list[list[float]] | None = None
    liveness_hint: str | None = None


class EyeVerifyRequest(BaseModel):
    side: Literal["left", "right"]
    images: list[str] = Field(..., min_length=2, max_length=6)
    iris_centers: list[list[float]] | None = None
    template: dict[str, Any]
    used_sample_hashes: list[str] = Field(default_factory=list)


class PalmEnrollRequest(BaseModel):
    side: Literal["left", "right"]
    handedness: str
    images: list[str] = Field(..., min_length=3, max_length=6)


class PalmVerifyRequest(BaseModel):
    side: Literal["left", "right"]
    handedness: str
    images: list[str] = Field(..., min_length=2, max_length=6)
    template: dict[str, Any]
    used_sample_hashes: list[str] = Field(default_factory=list)


class SignatureEnrollRequest(BaseModel):
    samples: list[list[list[dict[str, Any]]]] = Field(..., min_length=3, max_length=6)


class SignatureVerifyRequest(BaseModel):
    strokes: list[list[dict[str, Any]]]
    template: dict[str, Any]
    used_sample_hashes: list[str] = Field(default_factory=list)


@app.get("/health")
def health():
    return {
        "service": "ZeroKey Layer 5 Biometric Service",
        "status": "running",
        "validation_status": "unvalidated_baseline",
        "algorithms": {
            "left_eye": EYE_ALGO_VERSION,
            "right_eye": EYE_ALGO_VERSION,
            "left_palm": PALM_ALGO_VERSION,
            "right_palm": PALM_ALGO_VERSION,
            "signature": SIG_ALGO_VERSION,
        },
        "hardware_note": "Standard RGB webcam lacks 850nm NIR optics; software PAD is heuristic only.",
    }


def _parse_center(centers: list[list[float]] | None, idx: int) -> tuple[float, float] | None:
    if not centers or idx >= len(centers):
        return None
    pair = centers[idx]
    if not isinstance(pair, list) or len(pair) != 2:
        return None
    x, y = float(pair[0]), float(pair[1])
    if not (np.isfinite(x) and np.isfinite(y)):
        return None
    return (x, y)


@app.post("/v1/eye/enroll")
def enroll_eye(
    req: EyeEnrollRequest,
    x_biometric_service_key: str | None = Header(default=None),
):
    verify_service_key(x_biometric_service_key)
    try:
        features = []
        qualities = []
        hashes = []
        for idx, b64 in enumerate(req.images):
            rgb, raw = decode_image_b64(b64)
            h = sha256_hex(raw)
            if h in hashes:
                raise ValueError("Duplicate identical frame submitted during enrollment. Capture separate live frames.")
            q = compute_quality_metrics(
                rgb,
                min_width=96,
                min_height=48,
                min_sharpness=25.0,
                min_contrast=0.055,
            )
            feat = extract_eye_features(rgb, _parse_center(req.iris_centers, idx))
            features.append(feat)
            qualities.append(q.quality_score)
            hashes.append(h)

        sample_dicts = [
            {
                "iris_code_b64": f.iris_code_b64,
                "iris_mask_b64": f.iris_mask_b64,
                "periocular_code_b64": f.periocular_code_b64,
                "periocular_mask_b64": f.periocular_mask_b64,
            }
            for f in features
        ]

        # Enforce intra-user consistency across enrollment captures (prevents mixing two people/eyes)
        for i in range(len(sample_dicts)):
            for j in range(i + 1, len(sample_dicts)):
                ihd, phd = compare_eye_features(sample_dicts[i], sample_dicts[j])
                if ihd > EYE_ENROLL_MAX_HD and phd > EYE_ENROLL_MAX_HD:
                    raise ValueError(
                        "Enrollment eye samples are inconsistent. Ensure all samples capture the same open eye clearly."
                    )

        template = {
            "modality": f"{req.side}_eye",
            "side": req.side,
            "algorithm_version": EYE_ALGO_VERSION,
            "validation_status": "unvalidated_rgb_webcam",
            "samples": sample_dicts,
            "sample_hashes": hashes,
        }
        return {
            "success": True,
            "algorithm_version": EYE_ALGO_VERSION,
            "validation_status": "unvalidated_rgb_webcam",
            "sample_count": len(sample_dicts),
            "quality_score": round(float(np.mean(qualities)), 4),
            "sample_hashes": hashes,
            "template": template,
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/v1/eye/verify")
def verify_eye(
    req: EyeVerifyRequest,
    x_biometric_service_key: str | None = Header(default=None),
):
    verify_service_key(x_biometric_service_key)
    try:
        if req.template.get("side") != req.side:
            raise ValueError("Template side mismatch (left/right eye substitution blocked).")
        if req.template.get("algorithm_version") != EYE_ALGO_VERSION:
            raise ValueError("Incompatible eye template algorithm version. Re-enrollment required.")

        frames_rgb = []
        raw_hashes = []
        used = set(req.used_sample_hashes or []) | set(req.template.get("sample_hashes") or [])
        for b64 in req.images:
            rgb, raw = decode_image_b64(b64)
            h = sha256_hex(raw)
            if h in used:
                return {
                    "matched": False,
                    "quality_ok": True,
                    "liveness_ok": False,
                    "liveness_status": "replayed_frame",
                    "algorithm_version": EYE_ALGO_VERSION,
                    "failure_reason": "Replayed image frame detected.",
                }
            frames_rgb.append(rgb)
            raw_hashes.append(h)

        live_ok, live_msg, _ = check_multiframe_liveness(
            frames_rgb,
            raw_hashes,
            min_mean_diff=0.004,
            max_mean_diff=0.28,
        )
        if not live_ok:
            return {
                "matched": False,
                "quality_ok": True,
                "liveness_ok": False,
                "liveness_status": "failed_liveness",
                "algorithm_version": EYE_ALGO_VERSION,
                "failure_reason": live_msg,
            }

        mid_idx = len(frames_rgb) // 2
        q = compute_quality_metrics(
            frames_rgb[mid_idx],
            min_width=96,
            min_height=48,
            min_sharpness=25.0,
            min_contrast=0.055,
        )
        probe = extract_eye_features(frames_rgb[mid_idx], _parse_center(req.iris_centers, mid_idx))
        matched, metrics = verify_eye_against_template(probe, req.template)
        return {
            "matched": bool(matched),
            "quality_ok": True,
            "quality_score": q.quality_score,
            "liveness_ok": True,
            "liveness_status": "passed_heuristic_multiframe",
            "algorithm_version": EYE_ALGO_VERSION,
            "sample_hashes": raw_hashes,
            "diagnostics": metrics,  # backend logs internally only; never returned to frontend
            "failure_reason": None if matched else "identity_mismatch",
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/v1/palm/enroll")
def enroll_palm(
    req: PalmEnrollRequest,
    x_biometric_service_key: str | None = Header(default=None),
):
    verify_service_key(x_biometric_service_key)
    try:
        handedness = validate_chirality(req.side, req.handedness)
        features = []
        qualities = []
        hashes = []
        for b64 in req.images:
            rgb, raw = decode_image_b64(b64)
            h = sha256_hex(raw)
            if h in hashes:
                raise ValueError("Duplicate identical palm image submitted during enrollment.")
            q = compute_quality_metrics(
                rgb,
                min_width=128,
                min_height=128,
                min_sharpness=20.0,
                min_contrast=0.05,
            )
            feat = extract_palm_features(rgb, handedness)
            features.append(feat)
            qualities.append(q.quality_score)
            hashes.append(h)

        sample_dicts = [
            {
                "compcode_b64": f.compcode_b64,
                "compcode_mask_b64": f.compcode_mask_b64,
                "ordinal_b64": f.ordinal_b64,
                "ordinal_mask_b64": f.ordinal_mask_b64,
            }
            for f in features
        ]

        for i in range(len(sample_dicts)):
            for j in range(i + 1, len(sample_dicts)):
                cc, _ = compare_palm_features(sample_dicts[i], sample_dicts[j])
                if cc > PALM_ENROLL_MAX_DIST:
                    raise ValueError(
                        "Enrollment palm samples are inconsistent. Hold the same open palm centered inside the guide."
                    )

        template = {
            "modality": f"{req.side}_palm",
            "side": req.side,
            "handedness": handedness,
            "algorithm_version": PALM_ALGO_VERSION,
            "validation_status": "unvalidated_rgb_webcam",
            "samples": sample_dicts,
            "sample_hashes": hashes,
        }
        return {
            "success": True,
            "algorithm_version": PALM_ALGO_VERSION,
            "validation_status": "unvalidated_rgb_webcam",
            "sample_count": len(sample_dicts),
            "quality_score": round(float(np.mean(qualities)), 4),
            "sample_hashes": hashes,
            "template": template,
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/v1/palm/verify")
def verify_palm(
    req: PalmVerifyRequest,
    x_biometric_service_key: str | None = Header(default=None),
):
    verify_service_key(x_biometric_service_key)
    try:
        handedness = validate_chirality(req.side, req.handedness)
        if req.template.get("side") != req.side or req.template.get("handedness") != handedness:
            raise ValueError("Template side/handedness mismatch (left/right palm substitution blocked).")
        if req.template.get("algorithm_version") != PALM_ALGO_VERSION:
            raise ValueError("Incompatible palm template algorithm version. Re-enrollment required.")

        frames_rgb = []
        raw_hashes = []
        used = set(req.used_sample_hashes or []) | set(req.template.get("sample_hashes") or [])
        for b64 in req.images:
            rgb, raw = decode_image_b64(b64)
            h = sha256_hex(raw)
            if h in used:
                return {
                    "matched": False,
                    "quality_ok": True,
                    "liveness_ok": False,
                    "liveness_status": "replayed_frame",
                    "algorithm_version": PALM_ALGO_VERSION,
                    "failure_reason": "Replayed palm image frame detected.",
                }
            frames_rgb.append(rgb)
            raw_hashes.append(h)

        live_ok, live_msg, _ = check_multiframe_liveness(
            frames_rgb,
            raw_hashes,
            min_mean_diff=0.005,
            max_mean_diff=0.30,
        )
        if not live_ok:
            return {
                "matched": False,
                "quality_ok": True,
                "liveness_ok": False,
                "liveness_status": "failed_liveness",
                "algorithm_version": PALM_ALGO_VERSION,
                "failure_reason": live_msg,
            }

        mid_idx = len(frames_rgb) // 2
        q = compute_quality_metrics(
            frames_rgb[mid_idx],
            min_width=128,
            min_height=128,
            min_sharpness=20.0,
            min_contrast=0.05,
        )
        probe = extract_palm_features(frames_rgb[mid_idx], handedness)
        matched, metrics = verify_palm_against_template(probe, req.template)
        return {
            "matched": bool(matched),
            "quality_ok": True,
            "quality_score": q.quality_score,
            "liveness_ok": True,
            "liveness_status": "passed_heuristic_multiframe",
            "algorithm_version": PALM_ALGO_VERSION,
            "sample_hashes": raw_hashes,
            "diagnostics": metrics,  # backend logs internally only; never returned to frontend
            "failure_reason": None if matched else "identity_mismatch",
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/v1/signature/enroll")
def enroll_signature(
    req: SignatureEnrollRequest,
    x_biometric_service_key: str | None = Header(default=None),
):
    verify_service_key(x_biometric_service_key)
    try:
        feats = [extract_signature_features(s) for s in req.samples]
        hashes = [f.trajectory_hash for f in feats]
        if len(set(hashes)) < len(hashes):
            raise ValueError("Duplicate identical signature trajectory submitted.")

        seqs = [np.asarray(f.sequence, dtype=np.float32) for f in feats]
        pair_dtws = []
        for i in range(len(seqs)):
            for j in range(i + 1, len(seqs)):
                pair_dtws.append(dtw_distance(seqs[i], seqs[j]))
        intra_max = float(max(pair_dtws)) if pair_dtws else 0.55
        if intra_max > 1.35:
            raise ValueError(
                "Enrollment signatures vary too widely. Draw your natural signature consistently 3 times."
            )

        mean_strokes = round(float(np.mean([f.stroke_count for f in feats])))
        mean_aspect = float(np.mean([f.aspect_ratio for f in feats]))
        has_real_pressure = all(f.has_real_pressure for f in feats)

        template = {
            "modality": "signature",
            "algorithm_version": SIG_ALGO_VERSION,
            "validation_status": "unvalidated_behavioral",
            "mean_stroke_count": int(max(1, mean_strokes)),
            "mean_aspect_ratio": round(mean_aspect, 4),
            "intra_dtw_max": round(intra_max, 4),
            "has_real_pressure": has_real_pressure,
            "has_real_timing": all(f.has_real_timing for f in feats),
            "trajectory_hashes": hashes,
            "samples": [
                {
                    "sequence": f.sequence,
                    "direction_hist": f.direction_hist,
                    "stroke_count": f.stroke_count,
                }
                for f in feats
            ],
        }
        return {
            "success": True,
            "algorithm_version": SIG_ALGO_VERSION,
            "validation_status": "unvalidated_behavioral",
            "sample_count": len(feats),
            "quality_score": round(max(0.2, min(1.0, 1.0 - intra_max * 0.45)), 4),
            "has_real_pressure": has_real_pressure,
            "has_real_timing": all(f.has_real_timing for f in feats),
            "sample_hashes": hashes,
            "template": template,
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/v1/signature/verify")
def verify_signature(
    req: SignatureVerifyRequest,
    x_biometric_service_key: str | None = Header(default=None),
):
    verify_service_key(x_biometric_service_key)
    try:
        if req.template.get("algorithm_version") != SIG_ALGO_VERSION:
            raise ValueError("Incompatible signature template algorithm version. Re-enrollment required.")

        probe = extract_signature_features(req.strokes)
        used = set(req.used_sample_hashes or [])
        matched, metrics = verify_signature_against_template(
            probe,
            req.template,
            used_hashes=used,
        )
        return {
            "matched": bool(matched),
            "quality_ok": True,
            "liveness_ok": metrics.get("reason") not in (
                "replayed_enrollment_trajectory",
                "replayed_previous_signature",
                "suspected_exact_replay",
            ),
            "liveness_status": (
                "replayed_trajectory"
                if metrics.get("reason") in (
                    "replayed_enrollment_trajectory",
                    "replayed_previous_signature",
                    "suspected_exact_replay",
                )
                else "passed_dynamic_trajectory"
            ),
            "has_real_pressure": probe.has_real_pressure,
            "has_real_timing": probe.has_real_timing,
            "algorithm_version": SIG_ALGO_VERSION,
            "sample_hashes": [probe.trajectory_hash],
            "diagnostics": metrics,  # backend logs internally only; never returned to frontend
            "failure_reason": None if matched else (metrics.get("reason") or "identity_mismatch"),
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
