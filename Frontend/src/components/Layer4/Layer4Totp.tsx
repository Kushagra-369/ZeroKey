import { useEffect, useRef, useState, type FormEvent } from "react";
import { QRCodeSVG } from "qrcode.react";
import { API_BASE, apiRequest, isValidQrApiUrl } from "../../utils/api";

type Layer4TotpProps = {
  mode: "signup" | "login";
  flowToken: string | null;
  approvalId: string | null;
  onComplete: () => void;
};

const CLEAN_API_BASE = API_BASE;

const cardStyle: React.CSSProperties = {
  maxWidth: "560px",
  margin: "42px auto 0",
  padding: "30px",
  borderRadius: "20px",
  border: "1px solid #20372B",
  background: "linear-gradient(145deg, #101A15, #0B120E)",
  boxShadow: "0 20px 70px rgba(0, 229, 155, 0.06)",
  textAlign: "center",
};

const btnPrimary: React.CSSProperties = {
  width: "100%",
  padding: "14px 20px",
  borderRadius: "12px",
  border: "none",
  background: "#00E59B",
  color: "#070B09",
  fontWeight: 800,
  fontSize: "13px",
  letterSpacing: "0.8px",
  cursor: "pointer",
};

const btnSecondary: React.CSSProperties = {
  width: "100%",
  marginTop: "12px",
  padding: "12px 18px",
  borderRadius: "12px",
  border: "1px solid #28513E",
  background: "transparent",
  color: "#00E59B",
  fontWeight: 700,
  fontSize: "12px",
  letterSpacing: "0.6px",
  cursor: "pointer",
};

type InitiateEnrollmentResponse = {
  data: {
    enrollment_id: string;
    otpauth_uri: string;
    issuer: string;
    account_label: string;
    expires_at: string;
  };
};

type EnrollmentStatusResponse = {
  data: {
    enrollment_id: string;
    status: "pending" | "confirmed" | "expired" | "failed";
    confirmed_at: string | null;
    expires_at: string;
  };
};

type LoginStatusResponse = {
  data: {
    enrolled: boolean;
    verified: boolean;
    status: "pending" | "verified" | "locked" | "expired";
    attempt_count: number;
    max_attempts: number;
    remaining_attempts: number;
  };
};

export default function Layer4Totp({
  mode,
  flowToken,
  approvalId,
  onComplete,
}: Layer4TotpProps) {
  const pollAbortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Signup state
  const [otpauthUri, setOtpauthUri] = useState("");
  const [expiresAt, setExpiresAt] = useState<string | null>(null);

  // Login state
  const [code, setCode] = useState("");
  const [remainingAttempts, setRemainingAttempts] = useState<number | null>(null);
  const [locked, setLocked] = useState(false);

  // Shared state
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    return () => {
      pollAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (mode !== "login" || !approvalId || !flowToken) return;
    let cancelled = false;

    async function checkLoginStatus() {
      try {
        const res = await apiRequest<LoginStatusResponse>(
          `/auth/totp/login/status/${encodeURIComponent(approvalId!)}`,
          { method: "GET", flowToken: flowToken! }
        );
        if (cancelled) return;
        if (res.data.verified) {
          onComplete();
          return;
        }
        if (!res.data.enrolled) {
          setError("No TOTP authenticator is enrolled for this account.");
          return;
        }
        setRemainingAttempts(res.data.remaining_attempts);
        if (res.data.status === "locked" || res.data.remaining_attempts <= 0) {
          setLocked(true);
          setError("Too many failed attempts for this login. Restart login.");
        } else {
          setStatus("Open your ZeroKey mobile Authenticator and enter the 6-digit code.");
          inputRef.current?.focus();
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : "Could not check authenticator verification status."
          );
        }
      }
    }

    checkLoginStatus();
    return () => {
      cancelled = true;
    };
  }, [mode, approvalId, flowToken, onComplete]);

  async function startEnrollment() {
    if (!flowToken) {
      setError("Enrollment flow token missing. Resume setup from Layer 1.");
      return;
    }
    if (!isValidQrApiUrl(CLEAN_API_BASE)) {
      setError(
        "TOTP enrollment QR requires VITE_API_URL to be a valid public HTTPS backend URL."
      );
      return;
    }

    pollAbortRef.current?.abort();
    const controller = new AbortController();
    pollAbortRef.current = controller;

    setBusy(true);
    setError("");
    setStatus("Generating encrypted TOTP provisioning QR...");
    setOtpauthUri("");
    setExpiresAt(null);

    try {
      const initRes = await apiRequest<InitiateEnrollmentResponse>(
        "/auth/totp/enroll/initiate",
        {
          method: "POST",
          flowToken,
          body: { api_url: CLEAN_API_BASE },
          signal: controller.signal,
        }
      );

      if (controller.signal.aborted) return;

      const { enrollment_id, otpauth_uri, expires_at } = initRes.data;
      setOtpauthUri(otpauth_uri);
      setExpiresAt(expires_at);
      setStatus("Scan this QR with your ZeroKey mobile app and confirm with biometrics.");

      for (let attempt = 0; attempt < 150; attempt++) {
        if (controller.signal.aborted) return;

        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(resolve, 2000);
          controller.signal.addEventListener(
            "abort",
            () => {
              window.clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true }
          );
        });

        const statusRes = await apiRequest<EnrollmentStatusResponse>(
          `/auth/totp/enroll/${encodeURIComponent(enrollment_id)}/status`,
          {
            method: "GET",
            flowToken,
            signal: controller.signal,
          }
        );

        const currentStatus = statusRes.data.status;
        if (currentStatus === "confirmed") {
          setStatus("Authenticator verified and activated! Proceeding to Layer 5...");
          setOtpauthUri("");
          onComplete();
          return;
        }
        if (currentStatus === "expired") {
          throw new Error("Enrollment QR expired. Generate a new QR.");
        }
        if (currentStatus === "failed") {
          throw new Error("Too many invalid confirmation codes. Generate a new QR.");
        }
      }

      throw new Error("Enrollment timed out. Generate a new QR.");
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setOtpauthUri("");
      setError(err instanceof Error ? err.message : "Could not enroll authenticator.");
    } finally {
      if (pollAbortRef.current === controller) {
        pollAbortRef.current = null;
        setBusy(false);
      }
    }
  }

  async function handleVerifyLogin(e: FormEvent) {
    e.preventDefault();
    if (locked || busy) return;
    if (!flowToken || !approvalId) {
      setError("Missing login flow token or approval ID.");
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setError("Enter the 6-digit code from your ZeroKey mobile Authenticator.");
      return;
    }

    setBusy(true);
    setError("");
    setStatus("Verifying 6-digit authenticator code...");

    try {
      const response = await fetch(
        `${CLEAN_API_BASE}/auth/totp/login/verify/${encodeURIComponent(approvalId)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Flow-Token": flowToken,
          },
          body: JSON.stringify({ code }),
        }
      );

      const result = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        verified?: boolean;
        message?: string;
        data?: {
          verified?: boolean;
          replayed?: boolean;
          remaining_attempts?: number;
        };
      };

      if (typeof result.data?.remaining_attempts === "number") {
        setRemainingAttempts(result.data.remaining_attempts);
        if (result.data.remaining_attempts <= 0) {
          setLocked(true);
        }
      }

      if (response.status === 429) {
        setLocked(true);
        setCode("");
        setError(result.message || "Too many failed attempts. Restart login.");
        setStatus("");
        return;
      }

      if (!response.ok || !result.success || !(result.verified ?? result.data?.verified)) {
        setCode("");
        setError(result.message || "Invalid 6-digit authenticator code.");
        setStatus("");
        inputRef.current?.focus();
        return;
      }

      setCode("");
      setStatus("Layer 4 authenticator verified! Proceeding to Layer 5...");
      onComplete();
    } catch (err) {
      setCode("");
      setError(err instanceof Error ? err.message : "Authenticator verification failed.");
      setStatus("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main
      style={{
        minHeight: "100vh",
        boxSizing: "border-box",
        padding: "32px 20px",
        background: "#070B09",
        color: "#F4FFF9",
        fontFamily: "Inter, system-ui, sans-serif",
      }}
    >
      <header style={{ maxWidth: "560px", margin: "0 auto", textAlign: "center" }}>
        <div
          style={{
            color: "#00E59B",
            fontSize: "12px",
            fontWeight: 800,
            letterSpacing: "4px",
          }}
        >
          ZERO<span style={{ color: "#F4FFF9" }}>KEY</span>
        </div>
        <p style={{ color: "#A6B8AD", fontSize: "12px", letterSpacing: "1.2px" }}>
          LAYER 04 / 05 · TOTP AUTHENTICATOR (RFC 6238)
        </p>
      </header>

      <section style={cardStyle}>
        <h1 style={{ marginTop: 0, fontSize: "28px", marginBottom: "10px" }}>
          {mode === "signup" ? "Set Up Authenticator" : "Enter Authenticator Code"}
        </h1>
        <p style={{ color: "#A6B8AD", fontSize: "14px", lineHeight: 1.6, marginTop: 0 }}>
          {mode === "signup"
            ? "Scan this QR code using your paired ZeroKey Android app. Your phone will confirm its first 6-digit code to activate."
            : "Open the Authenticator page inside your ZeroKey Android app and enter the current 6-digit code."}
        </p>

        {mode === "signup" ? (
          <div style={{ marginTop: "22px" }}>
            {!isValidQrApiUrl(CLEAN_API_BASE) && (
              <p
                style={{
                  color: "#F5D076",
                  fontSize: "12px",
                  lineHeight: 1.5,
                  margin: "0 auto 16px",
                  padding: "10px 12px",
                  borderRadius: "10px",
                  border: "1px solid #4A3E1D",
                  background: "#1B1609",
                }}
              >
                Remote authenticator enrollment requires <code>VITE_API_URL</code> to be a public HTTPS backend URL. Current: <code>{CLEAN_API_BASE || "(unset)"}</code>
              </p>
            )}

            {!otpauthUri ? (
              <button
                style={{ ...btnPrimary, opacity: busy ? 0.7 : 1 }}
                disabled={busy}
                onClick={startEnrollment}
              >
                {busy ? "GENERATING QR..." : "GENERATE AUTHENTICATOR QR"}
              </button>
            ) : (
              <div>
                <div
                  style={{
                    display: "inline-flex",
                    padding: "18px",
                    background: "#FFFFFF",
                    borderRadius: "16px",
                    boxShadow: "0 0 35px rgba(0,229,155,0.12)",
                  }}
                >
                  <QRCodeSVG
                    value={otpauthUri}
                    size={280}
                    level="M"
                    bgColor="#FFFFFF"
                    fgColor="#000000"
                    marginSize={4}
                  />
                </div>

                {expiresAt && (
                  <p style={{ color: "#A6B8AD", fontSize: "12px", marginTop: "14px" }}>
                    QR expires at {new Date(expiresAt).toLocaleTimeString()}
                  </p>
                )}

                <button style={btnSecondary} onClick={startEnrollment}>
                  GENERATE NEW QR
                </button>
              </div>
            )}
          </div>
        ) : (
          <form onSubmit={handleVerifyLogin} style={{ marginTop: "24px" }}>
            <input
              ref={inputRef}
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              aria-label="6-digit authenticator code"
              disabled={busy || locked}
              value={code}
              onChange={(e) => {
                const digitsOnly = e.target.value.replace(/\D/g, "").slice(0, 6);
                setCode(digitsOnly);
              }}
              style={{
                width: "100%",
                boxSizing: "border-box",
                padding: "16px 18px",
                borderRadius: "14px",
                border: "1px solid #28513E",
                background: "#07100B",
                color: "#00E59B",
                fontSize: "34px",
                fontWeight: 800,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                letterSpacing: "12px",
                textAlign: "center",
                outline: "none",
                marginBottom: "18px",
              }}
            />

            <button
              type="submit"
              disabled={code.length !== 6 || busy || locked}
              style={{
                ...btnPrimary,
                opacity: code.length === 6 && !busy && !locked ? 1 : 0.5,
                cursor: code.length === 6 && !busy && !locked ? "pointer" : "not-allowed",
              }}
            >
              {busy ? "VERIFYING..." : "VERIFY 6-DIGIT CODE →"}
            </button>

            {remainingAttempts !== null && !locked && (
              <p style={{ color: "#A6B8AD", fontSize: "12px", marginTop: "12px" }}>
                Attempts remaining: {remainingAttempts}
              </p>
            )}
          </form>
        )}

        {status && (
          <p style={{ color: "#00E59B", fontSize: "13px", marginTop: "18px", lineHeight: 1.5 }}>
            {status}
          </p>
        )}
        {error && (
          <p
            role="alert"
            style={{
              color: "#FF6B6B",
              fontSize: "13px",
              marginTop: "14px",
              padding: "10px 12px",
              borderRadius: "10px",
              border: "1px solid rgba(255,107,107,0.25)",
              background: "rgba(255,107,107,0.08)",
              lineHeight: 1.5,
            }}
          >
            {error}
          </p>
        )}
      </section>
    </main>
  );
}
