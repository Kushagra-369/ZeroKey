import hmac
import io
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from speechbrain.inference.speaker import SpeakerRecognition

BASE_DIR = Path(__file__).parent
load_dotenv(BASE_DIR / ".env")

MODEL_DIR = BASE_DIR / "models" / "ecapa"
SAMPLE_RATE = 16000
MIN_DURATION = 3
MAX_DURATION = 15
MAX_UPLOAD_BYTES = 5 * 1024 * 1024

SERVICE_KEY = os.getenv("VOICE_SERVICE_KEY", "")
ALLOWED_MIME = ("audio/wav", "audio/x-wav", "audio/wave")

model = None
whisper_model = None
aasist_model = None
device = "cuda" if torch.cuda.is_available() else "cpu"

# Optional ASR detection (never silently installs or modifies existing CUDA/PyTorch env)
try:
    from faster_whisper import WhisperModel  # type: ignore

    HAS_FASTER_WHISPER = True
except Exception:
    WhisperModel = None
    HAS_FASTER_WHISPER = False


def verify_service_key(provided: str | None) -> None:
    if not SERVICE_KEY or not provided or not hmac.compare_digest(provided, SERVICE_KEY):
        raise HTTPException(status_code=401, detail="Unauthorized")


@asynccontextmanager
async def lifespan(app: FastAPI):
    global model

    if not SERVICE_KEY:
        raise RuntimeError("VOICE_SERVICE_KEY is not configured.")

    print(f"[VOICE] Loading ECAPA-TDNN on {device}...")
    model = SpeakerRecognition.from_hparams(
        source="speechbrain/spkrec-ecapa-voxceleb",
        savedir=str(MODEL_DIR),
        run_opts={"device": device},
    )
    print(f"[VOICE] ECAPA loaded. faster_whisper available={HAS_FASTER_WHISPER}")
    yield
    model = None


app = FastAPI(
    title="ZeroKey Voice Service",
    version="1.1.0",
    lifespan=lifespan,
)


@app.get("/health")
def health():
    return {
        "service": "ZeroKey Voice Service",
        "status": "running",
        "model": "ECAPA-TDNN",
        "device": device,
        "asr_available": HAS_FASTER_WHISPER,
        "antispoof_enabled": os.getenv("ENABLE_AASIST", "false").lower() == "true",
    }


async def read_wav(file: UploadFile) -> tuple[np.ndarray, float]:
    if file.content_type not in ALLOWED_MIME:
        raise HTTPException(status_code=415, detail="WAV audio required")

    raw = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Audio file too large")

    try:
        audio, sr = sf.read(io.BytesIO(raw), dtype="float32", always_2d=True)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid WAV audio")

    if sr != SAMPLE_RATE:
        raise HTTPException(status_code=400, detail="Audio must be 16 kHz")
    if audio.shape[1] > 2:
        raise HTTPException(status_code=400, detail="Unsupported audio channels")

    audio = audio.mean(axis=1)
    duration = len(audio) / sr
    if duration < MIN_DURATION or duration > MAX_DURATION:
        raise HTTPException(
            status_code=400,
            detail=f"Audio duration must be {MIN_DURATION}-{MAX_DURATION} seconds",
        )
    if not np.isfinite(audio).all():
        raise HTTPException(status_code=400, detail="Invalid audio values")
    if np.max(np.abs(audio)) < 0.005:
        raise HTTPException(status_code=400, detail="Audio is too quiet")

    return audio, duration


@app.post("/v1/embedding")
async def create_embedding(
    file: UploadFile = File(...),
    x_voice_service_key: str | None = Header(default=None),
):
    verify_service_key(x_voice_service_key)
    audio, duration = await read_wav(file)

    waveform = torch.from_numpy(audio).unsqueeze(0).to(device)
    with torch.inference_mode():
        embedding = model.encode_batch(waveform)

    embedding = embedding.squeeze().detach().cpu().numpy()
    if embedding.shape != (192,) or not np.isfinite(embedding).all():
        raise HTTPException(status_code=500, detail="Embedding extraction failed")

    return {
        "embedding": embedding.tolist(),
        "dimensions": len(embedding),
        "duration_seconds": round(duration, 2),
        "model": "ECAPA-TDNN",
    }


def _normalize_words(text: str) -> list[str]:
    return re.findall(r"[a-z]+", text.lower())


@app.post("/v1/verify-phrase")
async def verify_phrase(
    file: UploadFile = File(...),
    expected_phrase: str = Form(...),
    x_voice_service_key: str | None = Header(default=None),
):
    global whisper_model
    verify_service_key(x_voice_service_key)
    audio, _ = await read_wav(file)

    if not HAS_FASTER_WHISPER:
        return {
            "asr_available": False,
            "matched": None,
            "transcript": None,
            "note": "faster-whisper is not installed in VoiceService/.venv. Phrase verification was not performed.",
        }

    if whisper_model is None:
        model_name = os.getenv("WHISPER_MODEL", "base.en")
        whisper_model = WhisperModel(model_name, device="cpu", compute_type="int8")

    segments, _ = whisper_model.transcribe(audio, language="en")
    transcript = " ".join(seg.text.strip() for seg in segments).strip()

    expected_words = _normalize_words(expected_phrase)
    spoken_words = _normalize_words(transcript)
    matches = sum(1 for w in expected_words if w in spoken_words)
    ratio = matches / max(1, len(expected_words))

    return {
        "asr_available": True,
        "matched": ratio >= 0.8 and len(expected_words) >= 3,
        "match_ratio": round(ratio, 3),
        "transcript": transcript,
    }


@app.post("/v1/antispoof")
async def check_antispoof(
    file: UploadFile = File(...),
    x_voice_service_key: str | None = Header(default=None),
):
    global aasist_model
    verify_service_key(x_voice_service_key)
    audio, _ = await read_wav(file)

    if os.getenv("ENABLE_AASIST", "false").lower() != "true":
        return {
            "antispoof_available": False,
            "passed": None,
            "genuine_score": None,
            "note": "ENABLE_AASIST is not enabled; voice liveness/anti-spoofing was not performed.",
        }

    import sys

    aasist_dir = BASE_DIR / "models" / "aasist"
    if str(aasist_dir) not in sys.path:
        sys.path.insert(0, str(aasist_dir))

    if aasist_model is None:
        from _net import Model  # type: ignore

        config = {
            "architecture": "AASIST",
            "nb_samp": 64600,
            "first_conv": 128,
            "filts": [70, [1, 32], [32, 32], [32, 64], [64, 64]],
            "gat_dims": [64, 32],
            "pool_ratios": [0.5, 0.7, 0.5, 0.5],
            "temperatures": [2.0, 2.0, 100.0, 100.0],
        }
        m = Model(config)
        ckpt = torch.load(aasist_dir / "AASIST.pth", map_location="cpu", weights_only=True)
        m.load_state_dict(ckpt, strict=True)
        m.eval().to(device)
        aasist_model = m

    target_len = 64600
    if len(audio) >= target_len:
        window = audio[:target_len]
    else:
        window = np.tile(audio, target_len // len(audio) + 1)[:target_len]

    waveform = torch.from_numpy(window.astype(np.float32)).unsqueeze(0).to(device)
    with torch.inference_mode():
        _, logits = aasist_model(waveform)
        probs = torch.softmax(logits, dim=1)[0]
        genuine_prob = float(probs[1].item())

    threshold = float(os.getenv("AASIST_THRESHOLD", "0.5"))
    return {
        "antispoof_available": True,
        "passed": genuine_prob >= threshold,
        "genuine_score": round(genuine_prob, 6),
        "threshold": threshold,
        "note": "Experimental AASIST score; not a calibrated production guarantee.",
    }
