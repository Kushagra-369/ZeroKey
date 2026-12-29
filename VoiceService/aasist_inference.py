from pathlib import Path
import sys

import numpy as np
import soundfile as sf
import torch

MODEL_DIR = Path(__file__).parent / "models" / "aasist"
sys.path.insert(0, str(MODEL_DIR))

from _net import Model

CONFIG = {
    "architecture": "AASIST",
    "nb_samp": 64600,
    "first_conv": 128,
    "filts": [70, [1, 32], [32, 32], [32, 64], [64, 64]],
    "gat_dims": [64, 32],
    "pool_ratios": [0.5, 0.7, 0.5, 0.5],
    "temperatures": [2.0, 2.0, 100.0, 100.0],
}

SAMPLE_RATE = 16000
TARGET_LENGTH = 64600

device = "cuda" if torch.cuda.is_available() else "cpu"

print(f"[AASIST] Device: {device}")

model = Model(CONFIG)

checkpoint = torch.load(
    MODEL_DIR / "AASIST.pth",
    map_location="cpu",
    weights_only=True
)

model.load_state_dict(checkpoint, strict=True)
model.eval().to(device)

print("[AASIST] Checkpoint loaded successfully!")


def prepare_audio(path):
    audio, sr = sf.read(path, dtype="float32", always_2d=True)

    # Convert stereo to mono
    audio = audio.mean(axis=1)

    if sr != SAMPLE_RATE:
        raise ValueError(
            f"Expected {SAMPLE_RATE} Hz audio, received {sr} Hz."
        )

    if len(audio) < 16000:
        raise ValueError("Audio must contain at least 1 second.")

    if not np.isfinite(audio).all():
        raise ValueError("Audio contains invalid values.")

    # Match official deterministic evaluation padding
    if len(audio) >= TARGET_LENGTH:
        audio = audio[:TARGET_LENGTH]
    else:
        audio = np.tile(
            audio,
            TARGET_LENGTH // len(audio) + 1
        )[:TARGET_LENGTH]

    return audio.astype(np.float32)


@torch.inference_mode()
def predict(path):
    audio = prepare_audio(path)

    waveform = torch.from_numpy(audio).unsqueeze(0).to(device)

    hidden, logits = model(waveform)

    probabilities = torch.softmax(logits, dim=1)[0]

    spoof_probability = probabilities[0].item()
    genuine_probability = probabilities[1].item()

    print("\n========== AASIST RESULT ==========")
    print(f"Audio: {path}")
    print(f"Duration: {len(audio) / SAMPLE_RATE:.2f}s (model window)")
    print(f"Genuine score: {genuine_probability:.6f}")
    print(f"Spoof score:   {spoof_probability:.6f}")
    print(f"Raw logits:    {logits[0].tolist()}")
    print("===================================\n")

    print("NOTE: Scores are model outputs, NOT calibrated")
    print("authentication probabilities or a production decision.")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("Usage: python VoiceService/aasist_inference.py <audio.wav>")
        sys.exit(1)

    predict(sys.argv[1])
