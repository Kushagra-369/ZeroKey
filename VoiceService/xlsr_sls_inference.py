from pathlib import Path

import numpy as np
import soundfile as sf
import onnxruntime as ort

MODEL = "VoiceService/models/xlsr_sls/xlsr-sls.onnx"
TARGET_SR = 16000
TARGET_LENGTH = 64600

options = ort.SessionOptions()
options.intra_op_num_threads = 2
options.inter_op_num_threads = 1
options.enable_mem_pattern = False

session = ort.InferenceSession(
    MODEL,
    sess_options=options,
    providers=["CPUExecutionProvider"]
)

def prepare_audio(path):
    audio, sr = sf.read(path, dtype="float32", always_2d=True)
    audio = audio.mean(axis=1)

    if sr != TARGET_SR:
        raise ValueError(f"Expected 16000 Hz, got {sr}")

    if len(audio) < TARGET_SR:
        raise ValueError("Audio must contain at least 1 second")

    if not np.isfinite(audio).all():
        raise ValueError("Invalid audio values")

    if len(audio) >= TARGET_LENGTH:
        audio = audio[:TARGET_LENGTH]
    else:
        audio = np.tile(
            audio, TARGET_LENGTH // len(audio) + 1
        )[:TARGET_LENGTH]

    return audio.reshape(1, TARGET_LENGTH).astype(np.float32)

def predict(path):
    waveform = prepare_audio(path)

    logits = session.run(
        ["logits"],
        {"wav": waveform}
    )[0][0]

    print(f"\nFile: {path}")
    print("Raw logits:", logits.tolist())
    print(f"Bona fide score (class 1): {float(logits[1]):.6f}")
    print(f"Spoof score (class 0):     {float(logits[0]):.6f}")

if __name__ == "__main__":
    import sys

    if len(sys.argv) != 2:
        print("Usage: python VoiceService/xlsr_sls_inference.py <audio.wav>")
        raise SystemExit(1)

    predict(sys.argv[1])
