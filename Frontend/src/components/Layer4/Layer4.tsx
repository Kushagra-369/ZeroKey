import { useEffect, useRef, useState } from "react";
import { apiRequest } from "../../utils/api";
import { startWavRecording, type ActiveRecorder } from "../../utils/wavRecorder";

type Layer4Props = {
  mode: "signup" | "login";
  flowToken: string | null;
  approvalId: string | null;
  onComplete: () => void;
};

type SampleSlot = {
  blob: Blob;
  durationSeconds: number;
};

const cardStyle: React.CSSProperties = {
  maxWidth: "740px",
  margin: "48px auto 0",
  padding: "28px",
  borderRadius: "18px",
  border: "1px solid #20372B",
  background: "linear-gradient(145deg, #101A15, #0B120E)",
};

const btnPrimary: React.CSSProperties = {
  padding: "12px 20px",
  borderRadius: "10px",
  border: "none",
  background: "#00E59B",
  color: "#07110C",
  fontWeight: 800,
  cursor: "pointer",
};

const btnSecondary: React.CSSProperties = {
  padding: "10px 16px",
  borderRadius: "10px",
  border: "1px solid #28513E",
  background: "#101A15",
  color: "#00E59B",
  fontWeight: 700,
  cursor: "pointer",
};

export default function Layer4({
  mode,
  flowToken,
  approvalId,
  onComplete,
}: Layer4Props) {
  const recorderRef = useRef<ActiveRecorder | null>(null);
  const timerRef = useRef<number | null>(null);

  const [recordingSlot, setRecordingSlot] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [samples, setSamples] = useState<(SampleSlot | null)[]>([null, null, null]);
  const [loginSample, setLoginSample] = useState<SampleSlot | null>(null);

  const [challengePhrase, setChallengePhrase] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      recorderRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    if (mode !== "login" || !approvalId || !flowToken) return;
    let cancelled = false;

    async function fetchChallenge() {
      setBusy(true);
      setError("");
      setStatus("Requesting spoken voice challenge...");
      try {
        const res = await apiRequest<{
          already_verified?: boolean;
          challenge?: string | null;
          note?: string;
        }>(`/auth/voice/login/challenge/${approvalId}`, {
          flowToken: flowToken ?? undefined,
          body: {},
        });
        if (cancelled) return;
        if (res.already_verified) {
          onComplete();
          return;
        }
        setChallengePhrase(res.challenge ?? null);
        setStatus(res.note || "Speak the displayed phrase clearly (3–15 seconds).");
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load voice challenge.");
        }
      } finally {
        if (!cancelled) setBusy(false);
      }
    }

    fetchChallenge();
    return () => {
      cancelled = true;
    };
  }, [mode, approvalId, flowToken, onComplete]);

  async function refreshChallenge() {
    if (!approvalId || !flowToken) return;
    setBusy(true);
    setError("");
    setLoginSample(null);
    try {
      const res = await apiRequest<{
        already_verified?: boolean;
        challenge?: string | null;
      }>(`/auth/voice/login/challenge/${approvalId}`, {
        flowToken,
        body: {},
      });
      if (res.already_verified) {
        onComplete();
        return;
      }
      setChallengePhrase(res.challenge ?? null);
      setStatus("New challenge issued. Record your voice reading the phrase.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh challenge.");
    } finally {
      setBusy(false);
    }
  }

  async function startRecording(slotIndex: number) {
    if (recordingSlot !== null || busy) return;
    setError("");
    try {
      const rec = await startWavRecording();
      recorderRef.current = rec;
      setRecordingSlot(slotIndex);
      setElapsedSec(0);
      const startedAt = Date.now();
      timerRef.current = window.setInterval(() => {
        const sec = (Date.now() - startedAt) / 1000;
        setElapsedSec(sec);
        if (sec >= 14.5) {
          stopRecording(slotIndex);
        }
      }, 150);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Microphone access failed.");
    }
  }

  async function stopRecording(slotIndex: number) {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    const rec = recorderRef.current;
    recorderRef.current = null;
    setRecordingSlot(null);
    if (!rec) return;

    try {
      const result = await rec.stop();
      if (result.durationSeconds < 3) {
        setError(
          `Recording was ${result.durationSeconds.toFixed(1)}s. Speak for at least 3 seconds.`
        );
        return;
      }
      if (mode === "signup") {
        setSamples((prev) => {
          const next = [...prev];
          next[slotIndex] = result;
          return next;
        });
        setStatus(`Sample ${slotIndex + 1} recorded (${result.durationSeconds.toFixed(1)}s).`);
      } else {
        setLoginSample(result);
        setStatus(`Voice sample recorded (${result.durationSeconds.toFixed(1)}s). Ready to verify.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to encode WAV audio.");
    }
  }

  async function submitEnrollment() {
    if (!flowToken) {
      setError("Enrollment flow token missing. Resume setup from Layer 1.");
      return;
    }
    if (samples.some((s) => !s)) {
      setError("Record all 3 voice samples first.");
      return;
    }

    setBusy(true);
    setError("");
    setStatus("Extracting ECAPA-TDNN voiceprint and encrypting...");

    try {
      const form = new FormData();
      samples.forEach((slot, idx) => {
        if (slot) form.append("files", slot.blob, `sample-${idx + 1}.wav`);
      });

      await apiRequest("/auth/voice/enroll", {
        flowToken,
        body: form,
      });

      setStatus("Voice enrollment saved! Proceeding to Layer 5...");
      onComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Voice enrollment failed.");
    } finally {
      setBusy(false);
    }
  }

  async function submitLoginVerification() {
    if (!flowToken || !approvalId) {
      setError("Missing login flow token or approval ID.");
      return;
    }
    if (!loginSample) {
      setError("Record your voice speaking the challenge phrase first.");
      return;
    }

    setBusy(true);
    setError("");
    setStatus("Verifying speaker identity with ECAPA-TDNN...");

    try {
      const form = new FormData();
      form.append("file", loginSample.blob, "verify.wav");

      const res = await apiRequest<{
        verified?: boolean;
        score?: number;
        threshold?: number;
        message?: string;
      }>(`/auth/voice/login/verify/${approvalId}`, {
        flowToken,
        body: form,
      });

      if (!res.verified) {
        throw new Error(res.message || "Voice verification failed.");
      }

      setStatus("Layer 4 voice verified! Proceeding to Layer 5...");
      onComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Voice verification failed.");
      setLoginSample(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main
      style={{
        minHeight: "100vh",
        boxSizing: "border-box",
        padding: "32px",
        background: "#070B09",
        color: "#F4FFF9",
        fontFamily: "Inter, system-ui, sans-serif",
      }}
    >
      <header style={{ maxWidth: "740px", margin: "0 auto" }}>
        <div style={{ color: "#00E59B", fontSize: "12px", fontWeight: 800, letterSpacing: "4px" }}>
          ZERO<span style={{ color: "#F4FFF9" }}>KEY</span>
        </div>
        <p style={{ color: "#A6B8AD", fontSize: "12px" }}>
          LAYER 04 / 05 · VOICE BIOMETRIC (ECAPA-TDNN)
        </p>
      </header>

      <section style={cardStyle}>
        <h1 style={{ marginTop: 0, fontSize: "28px" }}>
          {mode === "signup" ? "Enroll Your Voice" : "Verify Your Voice"}
        </h1>
        <p style={{ color: "#A6B8AD", lineHeight: 1.6 }}>
          {mode === "signup"
            ? "Record 3 clear voice samples (3–15 seconds each, 16 kHz mono WAV). Speak naturally in a quiet room."
            : "Read the dynamic 5-word challenge phrase aloud for 3–15 seconds."}
        </p>

        {mode === "signup" ? (
          <div style={{ display: "grid", gap: "14px", marginTop: "20px" }}>
            {[0, 1, 2].map((idx) => {
              const isRec = recordingSlot === idx;
              const slot = samples[idx];
              return (
                <div
                  key={idx}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: "14px 16px",
                    borderRadius: "12px",
                    border: "1px solid #20372B",
                    background: "#0B120E",
                    gap: "12px",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 700 }}>Sample {idx + 1}</div>
                    <div style={{ fontSize: "12px", color: "#A6B8AD" }}>
                      {isRec
                        ? `Recording... ${elapsedSec.toFixed(1)}s (min 3.0s)`
                        : slot
                          ? `Recorded (${slot.durationSeconds.toFixed(1)}s)`
                          : "Not recorded yet"}
                    </div>
                  </div>
                  {isRec ? (
                    <button
                      style={{ ...btnPrimary, background: "#FF6B6B", color: "#FFF" }}
                      onClick={() => stopRecording(idx)}
                    >
                      STOP
                    </button>
                  ) : (
                    <button
                      style={btnSecondary}
                      disabled={recordingSlot !== null || busy}
                      onClick={() => startRecording(idx)}
                    >
                      {slot ? "RE-RECORD" : "RECORD"}
                    </button>
                  )}
                </div>
              );
            })}

            <button
              style={{
                ...btnPrimary,
                marginTop: "10px",
                opacity: samples.every(Boolean) && !busy ? 1 : 0.5,
              }}
              disabled={!samples.every(Boolean) || busy || recordingSlot !== null}
              onClick={submitEnrollment}
            >
              {busy ? "ENROLLING VOICE..." : "SAVE VOICE ENROLLMENT →"}
            </button>
          </div>
        ) : (
          <div style={{ marginTop: "20px" }}>
            <div
              style={{
                padding: "18px",
                borderRadius: "12px",
                border: "1px solid #28513E",
                background: "#07100B",
                textAlign: "center",
                marginBottom: "18px",
              }}
            >
              <div style={{ fontSize: "11px", color: "#A6B8AD", letterSpacing: "2px" }}>
                SPOKEN CHALLENGE PHRASE
              </div>
              <div
                style={{
                  fontSize: "24px",
                  fontWeight: 800,
                  color: "#00E59B",
                  marginTop: "8px",
                  letterSpacing: "1px",
                }}
              >
                {challengePhrase || "Loading..."}
              </div>
            </div>

            <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
              {recordingSlot === 0 ? (
                <button
                  style={{ ...btnPrimary, background: "#FF6B6B", color: "#FFF" }}
                  onClick={() => stopRecording(0)}
                >
                  STOP RECORDING ({elapsedSec.toFixed(1)}s)
                </button>
              ) : (
                <button
                  style={btnSecondary}
                  disabled={!challengePhrase || busy}
                  onClick={() => startRecording(0)}
                >
                  {loginSample ? "RE-RECORD PHRASE" : "RECORD PHRASE"}
                </button>
              )}

              <button
                style={btnSecondary}
                disabled={busy || recordingSlot !== null}
                onClick={refreshChallenge}
              >
                NEW PHRASE
              </button>

              <button
                style={{
                  ...btnPrimary,
                  opacity: loginSample && !busy ? 1 : 0.5,
                }}
                disabled={!loginSample || busy || recordingSlot !== null}
                onClick={submitLoginVerification}
              >
                {busy ? "VERIFYING..." : "VERIFY VOICE →"}
              </button>
            </div>
          </div>
        )}

        {status && (
          <p style={{ color: "#00E59B", fontSize: "13px", marginTop: "18px" }}>{status}</p>
        )}
        {error && (
          <p style={{ color: "#FF6B6B", fontSize: "13px", marginTop: "10px" }}>{error}</p>
        )}
      </section>
    </main>
  );
}
