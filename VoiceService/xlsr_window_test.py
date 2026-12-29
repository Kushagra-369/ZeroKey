import numpy as np
import soundfile as sf
import onnxruntime as ort

MODEL = "VoiceService/models/xlsr_sls/xlsr-sls.onnx"
LENGTH = 64600
SR = 16000

session = ort.InferenceSession(
    MODEL,
    providers=["CPUExecutionProvider"]
)

files = [
    "/tmp/zerokey-voice-clean.wav",
    "/tmp/zerokey-voice-clean-2.wav",
    "/tmp/zerokey-genuine-fresh.wav",
]

for path in files:
    audio, sr = sf.read(path, dtype="float32", always_2d=True)
    audio = audio.mean(axis=1)

    if sr != SR:
        raise ValueError(f"Wrong sample rate: {sr}")

    print(f"\n{path}")

    starts = [
        0,
        max(0, (len(audio) - LENGTH) // 2),
        max(0, len(audio) - LENGTH),
    ]

    for name, start in zip(["FIRST", "MIDDLE", "LAST"], starts):
        window = audio[start:start + LENGTH]

        if len(window) < LENGTH:
            window = np.tile(window, LENGTH // len(window) + 1)[:LENGTH]

        logits = session.run(
            ["logits"],
            {"wav": window.reshape(1, LENGTH).astype(np.float32)}
        )[0][0]

        print(
            f"{name:7} | Bona fide: {logits[1]:.6f}"
            f" | Spoof: {logits[0]:.6f}"
        )

del session
