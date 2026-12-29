import { useEffect, useRef, useState } from "react";
import { apiRequest } from "../../utils/api";
import {
  extractBothEyesDescriptor,
  extractPalmRegionDescriptor,
  extractSignatureFeatures,
  type SignaturePoint,
} from "../../utils/layer5Features";

export type Layer5ComponentName =
  | "left_palm"
  | "right_palm"
  | "both_eyes_iris"
  | "normal_signature";

const COMPONENTS: { id: Layer5ComponentName; label: string; kind: "camera" | "signature" }[] = [
  { id: "left_palm", label: "1. Left Palm (Experimental RGB)", kind: "camera" },
  { id: "right_palm", label: "2. Right Palm (Experimental RGB)", kind: "camera" },
  { id: "both_eyes_iris", label: "3. Both Eyes Region (Experimental RGB)", kind: "camera" },
  { id: "normal_signature", label: "4. Handwritten Signature", kind: "signature" },
];

type Layer5Props = {
  mode: "signup" | "login";
  flowToken: string | null;
  approvalId: string | null;
  initialEnrolled?: Partial<Record<Layer5ComponentName, boolean>>;
  onSignupComplete: () => Promise<void>;
  onLoginVerified: () => Promise<void>;
};

const cardStyle: React.CSSProperties = {
  maxWidth: "820px",
  margin: "32px auto 0",
  padding: "28px",
  borderRadius: "18px",
  border: "1px solid #20372B",
  background: "linear-gradient(145deg, #101A15, #0B120E)",
};

const btnPrimary: React.CSSProperties = {
  padding: "11px 18px",
  borderRadius: "10px",
  border: "none",
  background: "#00E59B",
  color: "#07110C",
  fontWeight: 800,
  cursor: "pointer",
};

const btnSecondary: React.CSSProperties = {
  padding: "10px 15px",
  borderRadius: "10px",
  border: "1px solid #28513E",
  background: "#101A15",
  color: "#00E59B",
  fontWeight: 700,
  cursor: "pointer",
};

export default function Layer5({
  mode,
  flowToken,
  approvalId,
  initialEnrolled,
  onSignupComplete,
  onLoginVerified,
}: Layer5Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);

  const [completed, setCompleted] = useState<Record<Layer5ComponentName, boolean>>({
    left_palm: Boolean(initialEnrolled?.left_palm),
    right_palm: Boolean(initialEnrolled?.right_palm),
    both_eyes_iris: Boolean(initialEnrolled?.both_eyes_iris),
    normal_signature: Boolean(initialEnrolled?.normal_signature),
  });

  const firstPending =
    COMPONENTS.find((c) => !completed[c.id])?.id ?? "left_palm";
  const [active, setActive] = useState<Layer5ComponentName>(firstPending);

  const [cameraOn, setCameraOn] = useState(false);
  const [camSamples, setCamSamples] = useState<number[][]>([]);

  const [strokes, setStrokes] = useState<SignaturePoint[][]>([]);
  const [sigSamples, setSigSamples] = useState<{ vector: number[]; strokeCount: number }[]>([]);

  const [promptText, setPromptText] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  const activeMeta = COMPONENTS.find((c) => c.id === active)!;

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraOn(false);
  };

  useEffect(() => {
    return () => stopCamera();
  }, []);

  // Reset transient capture buffers when switching components
  useEffect(() => {
    setCamSamples([]);
    setStrokes([]);
    setSigSamples([]);
    setError("");
    if (activeMeta.kind !== "camera") {
      stopCamera();
    }
    clearCanvas();
  }, [active, activeMeta.kind]);

  // In login mode, fetch per-component challenge when active component changes
  useEffect(() => {
    if (mode !== "login" || !approvalId || !flowToken || completed[active]) return;
    let cancelled = false;

    async function loadChallenge() {
      setBusy(true);
      setError("");
      try {
        const res = await apiRequest<{
          already_verified?: boolean;
          data: {
            prompt?: string;
            progress?: Record<Layer5ComponentName, string>;
          };
        }>(`/auth/layer5/login/challenge/${approvalId}/${active}`, {
          flowToken: flowToken ?? undefined,
          body: {},
        });
        if (cancelled) return;
        if (res.already_verified) {
          markDone(active, res.data?.progress);
          return;
        }
        setPromptText(res.data?.prompt || "");
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load Layer 5 challenge.");
        }
      } finally {
        if (!cancelled) setBusy(false);
      }
    }

    loadChallenge();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, approvalId, flowToken, active]);

  function markDone(
    comp: Layer5ComponentName,
    serverProgress?: Record<string, boolean | string>
  ) {
    setCompleted((prev) => {
      const next = { ...prev, [comp]: true };
      if (serverProgress) {
        for (const c of COMPONENTS) {
          const val = serverProgress[c.id];
          if (val === true || val === "verified") next[c.id] = true;
        }
      }
      const nextPending = COMPONENTS.find((c) => !next[c.id]);
      if (nextPending) {
        setActive(nextPending.id);
      }
      return next;
    });
  }

  async function finishAllIfReady(allDone: boolean) {
    if (!allDone) return;
    stopCamera();
    setBusy(true);
    try {
      if (mode === "signup") {
        setStatus("All 5 Layer 5 components enrolled! Finalizing signup...");
        await onSignupComplete();
      } else {
        setStatus("All 5 Layer 5 components verified! Completing login...");
        await onLoginVerified();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not finalize flow.");
    } finally {
      setBusy(false);
    }
  }

  async function startCamera() {
    setError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      setCameraOn(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Webcam access failed.");
    }
  }

  async function captureCameraFrame() {
    if (!videoRef.current || !cameraOn) {
      setError("Start the camera first.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const vec =
        active === "both_eyes_iris"
          ? await extractBothEyesDescriptor(videoRef.current)
          : extractPalmRegionDescriptor(videoRef.current);

      if (mode === "signup") {
        const next = [...camSamples, vec];
        setCamSamples(next);
        setStatus(`Captured sample ${next.length}/3 for ${activeMeta.label}.`);
      } else {
        await submitLoginPayload({ vector: vec });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Capture failed.");
    } finally {
      setBusy(false);
    }
  }

  function clearCanvas() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#07100B";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    setStrokes([]);
  }

  function getCanvasPos(e: React.PointerEvent<HTMLCanvasElement>): SignaturePoint {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * e.currentTarget.width,
      y: ((e.clientY - rect.top) / rect.height) * e.currentTarget.height,
      t: performance.now(),
    };
  }

  function onPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    drawingRef.current = true;
    const pt = getCanvasPos(e);
    setStrokes((prev) => [...prev, [pt]]);
  }

  function onPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawingRef.current) return;
    const pt = getCanvasPos(e);
    setStrokes((prev) => {
      if (prev.length === 0) return [[pt]];
      const copy = [...prev];
      const last = copy[copy.length - 1];
      const prevPt = last[last.length - 1];
      const ctx = canvasRef.current?.getContext("2d");
      if (ctx && prevPt) {
        ctx.strokeStyle = "#00E59B";
        ctx.lineWidth = 2.5;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(prevPt.x, prevPt.y);
        ctx.lineTo(pt.x, pt.y);
        ctx.stroke();
      }
      copy[copy.length - 1] = [...last, pt];
      return copy;
    });
  }

  function onPointerUp() {
    drawingRef.current = false;
  }

  async function captureSignatureSample() {
    setError("");
    try {
      const feat = extractSignatureFeatures(strokes);
      if (mode === "signup") {
        const next = [...sigSamples, feat];
        setSigSamples(next);
        clearCanvas();
        setStatus(`Captured signature sample ${next.length}/2.`);
      } else {
        setBusy(true);
        await submitLoginPayload({
          vector: feat.vector,
          stroke_count: feat.strokeCount,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid signature.");
    } finally {
      setBusy(false);
    }
  }

  async function submitEnrollment() {
    if (!flowToken) {
      setError("Enrollment flow token missing.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      let body: Record<string, unknown> = {};
      if (activeMeta.kind === "camera") {
        if (camSamples.length < 3) throw new Error("Capture 3 camera samples first.");
        body = { samples: camSamples };
      } else if (activeMeta.kind === "signature") {
        if (sigSamples.length < 2) throw new Error("Capture 2 signature samples first.");
        const avgStrokes = Math.round(
          sigSamples.reduce((s, x) => s + x.strokeCount, 0) / sigSamples.length
        );
        body = {
          samples: sigSamples.map((s) => s.vector),
          stroke_count: Math.max(1, avgStrokes),
        };
      }

      const res = await apiRequest<{
        data: {
          progress: Record<Layer5ComponentName, boolean>;
          all_complete: boolean;
        };
      }>(`/auth/layer5/enroll/${active}`, {
        flowToken,
        body,
      });

      setStatus(`Enrolled ${activeMeta.label}.`);
      markDone(active, res.data.progress);
      await finishAllIfReady(res.data.all_complete);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Layer 5 enrollment failed.");
    } finally {
      setBusy(false);
    }
  }

  async function submitLoginPayload(body: Record<string, unknown>) {
    if (!flowToken || !approvalId) {
      throw new Error("Missing login flow token or approval ID.");
    }
    const res = await apiRequest<{
      verified: boolean;
      data: {
        score?: number;
        threshold?: number;
        progress: Record<Layer5ComponentName, string>;
        all_verified: boolean;
      };
    }>(`/auth/layer5/login/verify/${approvalId}/${active}`, {
      flowToken,
      body,
    });

    setStatus(
      `Verified ${activeMeta.label} (score ${res.data.score?.toFixed(2) ?? "ok"}).`
    );
    markDone(active, res.data.progress);
    await finishAllIfReady(res.data.all_verified);
  }


  const doneCount = COMPONENTS.filter((c) => completed[c.id]).length;

  return (
    <main
      style={{
        minHeight: "100vh",
        boxSizing: "border-box",
        padding: "28px",
        background: "#070B09",
        color: "#F4FFF9",
        fontFamily: "Inter, system-ui, sans-serif",
      }}
    >
      <header style={{ maxWidth: "820px", margin: "0 auto" }}>
        <div style={{ color: "#00E59B", fontSize: "12px", fontWeight: 800, letterSpacing: "4px" }}>
          ZERO<span style={{ color: "#F4FFF9" }}>KEY</span>
        </div>
        <p style={{ color: "#A6B8AD", fontSize: "12px" }}>
          LAYER 05 / 05 · MULTI-FACTOR BIOMETRIC &amp; BEHAVIORAL ({doneCount}/5 COMPLETE)
        </p>
      </header>

      <section style={cardStyle}>
        <div
          style={{
            padding: "10px 14px",
            borderRadius: "10px",
            border: "1px solid #4A3E1D",
            background: "#1B1609",
            color: "#F5D076",
            fontSize: "12px",
            marginBottom: "18px",
          }}
        >
          Experimental RGB-webcam &amp; behavioral signals only (not true NIR palm-vein or dedicated iris hardware).
        </div>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "20px" }}>
          {COMPONENTS.map((c) => {
            const isDone = completed[c.id];
            const isCurrent = active === c.id;
            return (
              <button
                key={c.id}
                onClick={() => setActive(c.id)}
                disabled={busy}
                style={{
                  padding: "8px 12px",
                  borderRadius: "8px",
                  border: isCurrent ? "1px solid #00E59B" : "1px solid #20372B",
                  background: isDone ? "#0D2B1F" : isCurrent ? "#13221B" : "#0B120E",
                  color: isDone ? "#00E59B" : "#F4FFF9",
                  fontSize: "12px",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                {isDone ? "✓ " : ""}
                {c.label}
              </button>
            );
          })}
        </div>

        <h2 style={{ marginTop: 0 }}>{activeMeta.label}</h2>
        {promptText && mode === "login" && (
          <p style={{ color: "#00E59B", fontSize: "14px" }}>{promptText}</p>
        )}

        {activeMeta.kind === "camera" && (
          <div>
            <div style={{ position: "relative", maxWidth: "480px", marginBottom: "14px" }}>
              <video
                ref={videoRef}
                muted
                playsInline
                style={{
                  width: "100%",
                  borderRadius: "12px",
                  border: "1px solid #28513E",
                  background: "#050806",
                }}
              />
            </div>
            <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
              {!cameraOn ? (
                <button style={btnSecondary} onClick={startCamera} disabled={busy}>
                  START CAMERA
                </button>
              ) : (
                <>
                  <button style={btnSecondary} onClick={captureCameraFrame} disabled={busy}>
                    {mode === "signup"
                      ? `CAPTURE SAMPLE (${camSamples.length}/3)`
                      : "CAPTURE & VERIFY →"}
                  </button>
                  <button style={btnSecondary} onClick={stopCamera} disabled={busy}>
                    STOP CAMERA
                  </button>
                </>
              )}
              {mode === "signup" && camSamples.length >= 3 && (
                <button style={btnPrimary} onClick={submitEnrollment} disabled={busy}>
                  {busy ? "SAVING..." : `SAVE ${activeMeta.label.toUpperCase()} →`}
                </button>
              )}
            </div>
          </div>
        )}

        {activeMeta.kind === "signature" && (
          <div>
            <canvas
              ref={canvasRef}
              width={520}
              height={180}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerLeave={onPointerUp}
              style={{
                width: "100%",
                maxWidth: "520px",
                borderRadius: "12px",
                border: "1px solid #28513E",
                background: "#07100B",
                touchAction: "none",
                cursor: "crosshair",
                display: "block",
                marginBottom: "12px",
              }}
            />
            <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
              <button style={btnSecondary} onClick={clearCanvas} disabled={busy}>
                CLEAR
              </button>
              <button style={btnSecondary} onClick={captureSignatureSample} disabled={busy}>
                {mode === "signup"
                  ? `ADD SIGNATURE SAMPLE (${sigSamples.length}/2)`
                  : "VERIFY SIGNATURE →"}
              </button>
              {mode === "signup" && sigSamples.length >= 2 && (
                <button style={btnPrimary} onClick={submitEnrollment} disabled={busy}>
                  {busy ? "SAVING..." : "SAVE SIGNATURE →"}
                </button>
              )}
            </div>
          </div>
        )}

        {status && <p style={{ color: "#00E59B", fontSize: "13px", marginTop: "16px" }}>{status}</p>}
        {error && <p style={{ color: "#FF6B6B", fontSize: "13px", marginTop: "10px" }}>{error}</p>}
      </section>
    </main>
  );
}
