import { useEffect, useRef, useState } from "react";
import { apiRequest } from "../../utils/api";
import type { SignaturePoint } from "../../utils/layer5Features";

export type Layer5ComponentName = "signature" | "secret_url";
const COMPONENTS = [
 {id:"signature",label:"1. Signature",kind:"signature",algoLabel:"Multivariate Kinematic DTW"},
 {id:"secret_url",label:"2. Secret URL",kind:"secret_url",algoLabel:"HMAC-SHA256"},
] as const;

type Layer5Props = {
  mode: "signup" | "login";
  flowToken: string | null;
  approvalId: string | null;
  initialEnrolled?: Partial<Record<Layer5ComponentName, boolean>>;
  onSignupComplete: () => Promise<void>;
  onLoginVerified: () => Promise<void>;
};

const cardStyle: React.CSSProperties = {
  maxWidth: "860px",
  margin: "28px auto 0",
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
    signature: Boolean(initialEnrolled?.signature),
    secret_url: Boolean(initialEnrolled?.secret_url),
  });

  const firstPending =
    COMPONENTS.find((c) => !completed[c.id])?.id ?? "signature";
  const [active, setActive] = useState<Layer5ComponentName>(firstPending);

  const [, setCameraOn] = useState(false);
  const [secretUrl, setSecretUrl] = useState("");
  const [strokes, setStrokes] = useState<SignaturePoint[][]>([]);
  const [sigSamples, setSigSamples] = useState<SignaturePoint[][][]>([]);
  const [lastPointerType, setLastPointerType] = useState<string>("unknown");

  const [challengeToken, setChallengeToken] = useState<string>("");
  const [promptText, setPromptText] = useState<string>("");
  const [remainingAttempts, setRemainingAttempts] = useState<number | null>(null);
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

  function clearCanvas() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#07100B";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    setStrokes([]);
  }

  useEffect(() => {
    setSecretUrl("");
    setStrokes([]);
    setSigSamples([]);
    setChallengeToken("");
    setPromptText("");
    setRemainingAttempts(null);
    setError("");
    stopCamera();
    clearCanvas();
  }, [active, activeMeta.kind]);

  // In login mode, request a fresh single-use backend challenge bound to this user/approval/factor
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
            challenge?: string;
            prompt?: string;
            remaining_attempts?: number;
            progress?: Record<Layer5ComponentName, string>;
          };
        }>(`/auth/layer5/login/challenge/${encodeURIComponent(approvalId!)}/${active}`, {
          flowToken: flowToken ?? undefined,
          body: {},
        });
        if (cancelled) return;
        if (res.already_verified) {
          markDone(active, res.data?.progress);
          return;
        }
        setChallengeToken(res.data?.challenge || "");
        setPromptText(res.data?.prompt || "");
        if (typeof res.data?.remaining_attempts === "number") {
          setRemainingAttempts(res.data.remaining_attempts);
        }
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
        setStatus("Both Layer 5 factors enrolled! Finalizing signup...");
        await onSignupComplete();
      } else {
        setStatus("Both Layer 5 factors verified on backend! Completing login...");
        await onLoginVerified();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not finalize flow.");
    } finally {
      setBusy(false);
    }
  }

  function getCanvasPos(e: React.PointerEvent<HTMLCanvasElement>): SignaturePoint {
    const rect = e.currentTarget.getBoundingClientRect();
    setLastPointerType(e.pointerType || "unknown");
    return {
      x: ((e.clientX - rect.left) / rect.width) * e.currentTarget.width,
      y: ((e.clientY - rect.top) / rect.height) * e.currentTarget.height,
      t: performance.now(),
      pressure: e.pressure,
      tiltX: e.tiltX,
      tiltY: e.tiltY,
      pointerType: e.pointerType,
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
        ctx.lineWidth = Math.max(1.5, Math.min(4.5, (pt.pressure || 0.5) * 4));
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
    const totalPts = strokes.reduce((s, st) => s + st.length, 0);
    if (totalPts < 16) {
      setError("Signature is too short. Draw your full natural signature.");
      return;
    }
    setError("");
    if (mode === "signup") {
      const next = [...sigSamples, strokes];
      setSigSamples(next);
      clearCanvas();
      setStatus(`Added signature sample ${next.length}/3.`);
    } else {
      setBusy(true);
      try {
        await submitLoginPayload({ strokes });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Signature verification failed.");
      } finally {
        setBusy(false);
      }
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
      if (activeMeta.kind === "secret_url") {
        if (!secretUrl) throw new Error("Enter your secret URL.");
        body = { secret_url: secretUrl };
      } else {
        if (sigSamples.length < 3) throw new Error("Capture 3 signature samples first.");
        body = { samples: sigSamples };
      }

      const res = await apiRequest<{
        data: {
          progress: Record<Layer5ComponentName, boolean>;
          all_complete: boolean;
          has_real_pressure?: boolean;
        };
      }>(`/auth/layer5/enroll/${active}`, {
        flowToken,
        body,
      });

      const pressureNote =
        active === "signature"
          ? res.data.has_real_pressure
            ? " (hardware pen pressure captured)"
            : " (trajectory & timing only; no variable hardware pressure detected)"
          : "";

      setStatus(`Enrolled ${activeMeta.label}${pressureNote}.`);
      if (active === "secret_url") setSecretUrl("");
      markDone(active, res.data.progress);
      await finishAllIfReady(res.data.all_complete);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Layer 5 enrollment failed.");
    } finally {
      setBusy(false);
    }
  }

  async function submitLoginPayload(payload: Record<string, unknown>) {
    if (!flowToken || !approvalId) {
      throw new Error("Login session expired. Restart login.");
    }

    if (!challengeToken) {
      throw new Error("Challenge is loading. Please wait a moment and try again.");
    }
    const res = await apiRequest<{
      verified: boolean;
      data: {
        progress: Record<Layer5ComponentName, string>;
        all_verified: boolean;
      };
    }>(`/auth/layer5/login/verify/${encodeURIComponent(approvalId)}/${active}`, {
      flowToken,
      body: { challenge: challengeToken, ...payload },
    });

    setStatus(`Verified ${activeMeta.label}.`);
    if (active === "secret_url") setSecretUrl("");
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
      <header style={{ maxWidth: "860px", margin: "0 auto" }}>
        <div style={{ color: "#00E59B", fontSize: "12px", fontWeight: 800, letterSpacing: "4px" }}>
          ZERO<span style={{ color: "#F4FFF9" }}>KEY</span>
        </div>
        <p style={{ color: "#A6B8AD", fontSize: "12px" }}>
          LAYER 05 / 05 · SIGNATURE & SECRET URL VERIFICATION ({doneCount}/2 COMPLETE)
        </p>
      </header>

      <section style={cardStyle}>
        <div
          style={{
            padding: "11px 14px",
            borderRadius: "10px",
            border: "1px solid #4A3E1D",
            background: "#1B1609",
            color: "#F5D076",
            fontSize: "12px",
            lineHeight: 1.45,
            marginBottom: "18px",
          }}
        >
          <strong>Security:</strong> Signature and secret URL are required. Never use a public or shared URL as a secret.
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

        <h2 style={{ margin: "0 0 4px" }}>{activeMeta.label}</h2>
        <p style={{ color: "#91A69A", fontSize: "12px", marginTop: 0 }}>
          Method: {activeMeta.algoLabel}
          {mode === "login" && remainingAttempts !== null
            ? ` · Remaining attempts: ${remainingAttempts}`
            : ""}
        </p>

        {promptText && mode === "login" && (
          <p style={{ color: "#00E59B", fontSize: "14px" }}>{promptText}</p>
        )}

        {activeMeta.kind === "secret_url" && (
          <div style={{display:"grid",gap:12}}>
            <input type="password" autoComplete="off" spellCheck={false} value={secretUrl}
              onChange={(e) => setSecretUrl(e.target.value)} placeholder="Enter secret HTTPS URL"
              style={{padding:12,background:"#101A15",color:"white",border:"1px solid #28513E"}} />
            <button style={btnPrimary} disabled={busy || !secretUrl}
              onClick={() => mode === "signup" ? submitEnrollment() : submitLoginPayload({secret_url:secretUrl}).catch(e => setError(e instanceof Error ? e.message : "Verification failed"))}>
              {busy ? "PROCESSING..." : mode === "signup" ? "SAVE SECRET URL" : "VERIFY SECRET URL"}
            </button>
          </div>
        )}

        {activeMeta.kind === "signature" && (
          <div>
            <p style={{ color: "#91A69A", fontSize: "11px", marginTop: 0 }}>
              Input detected: <strong>{lastPointerType}</strong>{" "}
              {lastPointerType === "pen"
                ? "(hardware pressure may be used if variable)"
                : "(mouse/touch: trajectory, direction, and timing used — pressure is NOT claimed)"}
            </p>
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
                  ? `ADD SIGNATURE SAMPLE (${sigSamples.length}/3)`
                  : "VERIFY SIGNATURE →"}
              </button>
              {mode === "signup" && sigSamples.length >= 3 && (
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
