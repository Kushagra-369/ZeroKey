
import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { API_BASE, isValidQrApiUrl } from "../../utils/api";
import type { Identity } from "../Layer1/Layer1";

type Layer3Props = {
    mode: "signup" | "login";
    identity: Identity;
    challengeId?: string;
    approvalRequests?: {
        approval_id: string;
        approver_device_id: string;
    }[];
    onSign: (message: string) => Promise<string>;
    onSignupComplete: () => void;
    onLoginApproved?: (
        approvalId: string,
        flowToken: string,
        layer4Method?: "voice" | "totp"
    ) => void;
    onLoginComplete: (session: {
        token: string;
        session_id: string;
        expires_at: string;
    }) => void;
};

async function apiRequest<T>(
    endpoint: string,
    body: unknown
): Promise<T> {
    if (!API_BASE) {
        throw new Error("VITE_API_URL is not configured.");
    }
    const response = await fetch(`${API_BASE}${endpoint}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok || !result.success) {
        throw new Error(result.message || "Request failed");
    }

    return result.data as T;
}

type PairingResponse = {
    pairing_id: string;
    challenge: string;
};

type QRResponse = {
    pairing_id: string;
    token: string;
};

type PairingStatusResponse = {
    status: "challenge_issued" | "qr_ready" | "phone_scanned" | "completed" | "expired" | "rejected";
};

async function getPairingStatus(
    pairingId: string,
    identity: Identity,
    signal: AbortSignal
): Promise<PairingStatusResponse> {
    const params = new URLSearchParams({
        user_id: identity.user_id,
        laptop_device_id: identity.device_id,
    });

    const response = await fetch(
        `${API_BASE}/auth/phone-pairing/${encodeURIComponent(pairingId)}/status?${params}`,
        { method: "GET", signal }
    );
    const result = await response.json().catch(() => ({}));

    if (!response.ok || !result.success) {
        throw new Error(result.message || "Could not check phone pairing status.");
    }
    return result.data as PairingStatusResponse;
}

const colors = {
    background: "#070B09",
    surface: "#101A15",
    surfaceBorder: "#20372B",
    emerald: "#00E59B",
    white: "#F4FFF9",
    muted: "#A6B8AD",
    error: "#FF7777",
};

type ApprovalStatusResponse = {
    approval_id: string;
    status: "pending" | "approved" | "rejected" | "expired";
};

type FinalChallengeResponse = {
    approval_id: string;
    challenge: string;
    expires_at: string;
};

type FinalLoginResponse = {
    session_id: string;
    token: string;
    expires_at: string;
};

function base64url(data: ArrayBuffer): string {
    const bytes = new Uint8Array(data);
    let binary = "";

    bytes.forEach((byte) => {
        binary += String.fromCharCode(byte);
    });

    return btoa(binary)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
}

async function getApprovalStatus(
    approvalId: string,
    deviceId: string,
    signal: AbortSignal
): Promise<ApprovalStatusResponse> {
    const params = new URLSearchParams({ device_id: deviceId });

    const response = await fetch(
        `${API_BASE}/auth/approvals/${encodeURIComponent(approvalId)}/status?${params}`,
        { method: "GET", signal }
    );

    const result = await response.json().catch(() => ({}));

    if (!response.ok || !result.success) {
        throw new Error(result.message || "Could not check approval status.");
    }

    return result.data as ApprovalStatusResponse;
}

export default function Layer3({
    mode,
    identity,
    challengeId,
    approvalRequests,
    onSign,
    onLoginApproved,
    onLoginComplete,
    onSignupComplete,
}: Layer3Props) {
    const [qrPayload, setQrPayload] = useState("");
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [status, setStatus] = useState("");

    const approvalAbortRef = useRef<AbortController | null>(null);
    const pairingAbortRef = useRef<AbortController | null>(null);

    useEffect(() => {
        return () => {
            approvalAbortRef.current?.abort();
            pairingAbortRef.current?.abort();
        };
    }, []);

    async function startPhonePairing() {
        setLoading(true);
        setError("");
        setStatus("");
        setQrPayload("");

        try {
            if (!isValidQrApiUrl(API_BASE)) {
                throw new Error(
                    "Phone pairing QR requires VITE_API_URL to be a valid public HTTPS backend URL."
                );
            }

            // 1. Initiate pairing request.
            const pairing = await apiRequest<PairingResponse>(
                "/auth/phone-pairing/initiate",
                {
                    user_id: identity.user_id,
                    laptop_device_id: identity.device_id,
                }
            );

            // 2. Laptop signs the pairing challenge using existing Ed25519 identity.
            const message = JSON.stringify([
                "ZEROKey-PHONE-PAIRING-v1",
                pairing.pairing_id,
                identity.user_id,
                identity.device_id,
                pairing.challenge,
                "phone_pairing",
            ]);

            const signature = await onSign(message);

            // 3. Backend verifies laptop signature and issues QR token.
            const result = await apiRequest<QRResponse>(
                "/auth/phone-pairing/issue-qr",
                {
                    pairing_id: pairing.pairing_id,
                    challenge: pairing.challenge,
                    signature,
                }
            );

            // 4. Compact single-use pairing URI (~85 chars -> QR Version 5)
            // Phone resolves pairing_id, user_id, and laptop_device_id via GET /api/auth/phone-pairing/resolve.
            const params = new URLSearchParams({
                u: API_BASE,
                t: result.token,
            });
            const payload = `zerokey://p?${params.toString()}`;

            setQrPayload(payload);
            setStatus("QR generated. Scan it using your ZeroKey phone app.");

            pairingAbortRef.current?.abort();
            const pairingController = new AbortController();
            pairingAbortRef.current = pairingController;

            for (let attempt = 0; attempt < 90; attempt++) {
                if (pairingController.signal.aborted) return;

                const pairingStatus = await getPairingStatus(
                    result.pairing_id,
                    identity,
                    pairingController.signal
                );

                if (pairingStatus.status === "completed") {
                    setStatus("Phone paired successfully. Moving to voice enrollment...");
                    onSignupComplete();
                    return;
                }

                if (pairingStatus.status === "expired" || pairingStatus.status === "rejected") {
                    throw new Error("Phone pairing expired or was rejected. Generate a new QR.");
                }

                setStatus("Waiting for phone authorization...");
                await new Promise<void>((resolve, reject) => {
                    const timer = window.setTimeout(resolve, 2000);
                    pairingController.signal.addEventListener("abort", () => {
                        window.clearTimeout(timer);
                        reject(new DOMException("Aborted", "AbortError"));
                    }, { once: true });
                });
            }

            throw new Error("Phone pairing timed out. Generate a new QR.");
        } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") return;
            setError(
                err instanceof Error
                    ? err.message
                    : "Phone pairing failed."
            );
        } finally {
            setLoading(false);
        }
    }

    async function startLoginApproval() {
        setLoading(true);
        setError("");
        setStatus("");
        setQrPayload("");

        approvalAbortRef.current?.abort();

        const controller = new AbortController();
        approvalAbortRef.current = controller;

        try {
            if (!isValidQrApiUrl(API_BASE)) {
                throw new Error(
                    "Login approval QR requires VITE_API_URL to be a valid public HTTPS backend URL."
                );
            }

            if (!challengeId || !approvalRequests?.length) {
                throw new Error("No trusted phone is available for approval.");
            }

            const request = approvalRequests[0];
            const approvalId = request.approval_id;

            const payload = JSON.stringify({
                type: "ZEROKEY_LOGIN_APPROVAL",
                version: 1,
                api_url: API_BASE,
                approval_id: approvalId,
                challenge_id: challengeId,
                user_id: identity.user_id,
                laptop_device_id: identity.device_id,
                approver_device_id: request.approver_device_id,
            });

            setQrPayload(payload);
            setStatus("Scan the QR with your trusted phone and approve using biometrics.");

            // Wait for phone approval.
            let approved = false;

            for (let attempt = 0; attempt < 180; attempt++) {
                if (controller.signal.aborted) return;

                const result = await getApprovalStatus(
                    approvalId,
                    identity.device_id,
                    controller.signal
                );

                if (result.status === "approved") {
                    approved = true;
                    break;
                }

                if (result.status === "rejected") {
                    throw new Error("Login request was rejected on your phone.");
                }

                if (result.status === "expired") {
                    throw new Error("Login approval has expired. Generate a new QR.");
                }

                setStatus("Waiting for trusted phone approval...");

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
            }

            if (!approved) {
                throw new Error("Approval timed out. Please generate a new QR.");
            }

            if (controller.signal.aborted) return;

            if (onLoginApproved) {
                setStatus("Phone approved. Issuing Layer 4/5 flow token...");
                const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
                const nonce = base64url(nonceBytes.buffer as ArrayBuffer);
                const timestamp = Date.now();
                const flowMessage = JSON.stringify([
                    "ZEROKey-LOGIN-FLOW-TOKEN-v1",
                    approvalId,
                    challengeId,
                    identity.user_id,
                    identity.device_id,
                    nonce,
                    String(timestamp),
                ]);
                const flowSignature = await onSign(flowMessage);
                const flowRes = await apiRequest<{
                    approval_id: string;
                    challenge_id: string;
                    flow_token: string;
                    expires_at: string;
                    layer4_method?: "voice" | "totp";
                }>(`/auth/login/flow-token/${approvalId}`, {
                    user_id: identity.user_id,
                    device_id: identity.device_id,
                    nonce,
                    timestamp,
                    signature: flowSignature,
                });
                if (controller.signal.aborted) return;
                setStatus(
                    flowRes.layer4_method === "totp"
                        ? "Phone approved. Moving to Layer 4 Authenticator..."
                        : "Phone approved. Moving to Layer 4 Voice Verification..."
                );
                onLoginApproved(approvalId, flowRes.flow_token, flowRes.layer4_method);
                return;
            }

            setStatus("Phone approved. Verifying laptop identity...");

            // Request final challenge.
            const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
            const nonce = base64url(nonceBytes.buffer as ArrayBuffer);

            const challengeRequestMessage = JSON.stringify([
                "ZEROKey-FINAL-CHALLENGE-REQUEST-v1",
                approvalId,
                challengeId,
                identity.user_id,
                identity.device_id,
                nonce,
                "login",
                "request_final_challenge",
            ]);

            const challengeRequestSignature = await onSign(
                challengeRequestMessage
            );

            const finalChallenge = await apiRequest<FinalChallengeResponse>(
                `/auth/login/final-challenge/${approvalId}`,
                {
                    device_id: identity.device_id,
                    nonce,
                    signature: challengeRequestSignature,
                }
            );

            if (controller.signal.aborted) return;

            setStatus("Final challenge received. Completing secure login...");

            // Sign final login confirmation.
            const finalLoginMessage = JSON.stringify([
                "ZEROKey-FINAL-LOGIN-v1",
                approvalId,
                challengeId,
                identity.user_id,
                identity.device_id,
                finalChallenge.challenge,
                "login",
                "confirm",
            ]);

            const finalSignature = await onSign(finalLoginMessage);

            const finalLogin = await apiRequest<FinalLoginResponse>(
                `/auth/login/finalize/${approvalId}`,
                {
                    challenge: finalChallenge.challenge,
                    signature: finalSignature,
                }
            );

            if (controller.signal.aborted) return;

            if (
                !finalLogin.token ||
                !finalLogin.session_id ||
                !finalLogin.expires_at
            ) {
                throw new Error("Backend returned an incomplete login session.");
            }

            setStatus("Login successful. Opening your ZeroKey vault...");

            onLoginComplete(finalLogin);
        } catch (err) {
            if (
                err instanceof DOMException &&
                err.name === "AbortError"
            ) {
                return;
            }

            setError(
                err instanceof Error
                    ? err.message
                    : "Login verification failed."
            );
        } finally {
            if (approvalAbortRef.current === controller) {
                approvalAbortRef.current = null;
                setLoading(false);
            }
        }
    }

    const isLogin = mode === "login";

    return (
        <main
            style={{
                minHeight: "100vh",
                width: "100%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "32px 20px",
                boxSizing: "border-box",
                background: colors.background,
                color: colors.white,
                fontFamily: "Inter, system-ui, sans-serif",
            }}
        >
            <div
                style={{
                    width: "100%",
                    maxWidth: "520px",
                    margin: "auto",
                    textAlign: "center",
                }}
            >
                {/* Header */}
                <div style={{ marginBottom: "30px" }}>
                    <div
                        style={{
                            color: colors.emerald,
                            fontSize: "12px",
                            fontWeight: 800,
                            letterSpacing: "4px",
                            marginBottom: "12px",
                        }}
                    >
                        ZERO TRUST AUTHENTICATION
                    </div>

                    <h1
                        style={{
                            margin: 0,
                            fontSize: "clamp(26px, 5vw, 36px)",
                            fontWeight: 800,
                            letterSpacing: "-1px",
                            color: colors.white,
                        }}
                    >
                        {isLogin
                            ? "Trusted Phone Approval"
                            : "Trusted Phone Pairing"}
                    </h1>

                    <p
                        style={{
                            margin: "12px auto 0",
                            maxWidth: "410px",
                            color: colors.muted,
                            fontSize: "14px",
                            lineHeight: 1.7,
                        }}
                    >
                        {isLogin
                            ? "Approve your login request securely using your trusted phone."
                            : "Connect your Android phone to ZeroKey and register it as a trusted device."}
                    </p>
                </div>

                {/* Main Card */}
                <section
                    style={{
                        width: "100%",
                        boxSizing: "border-box",
                        padding: "clamp(22px, 5vw, 34px)",
                        borderRadius: "22px",
                        border: `1px solid ${colors.surfaceBorder}`,
                        background: `linear-gradient(145deg, ${colors.surface}, #0B120E)`,
                        boxShadow: "0 20px 70px rgba(0, 229, 155, 0.07)",
                    }}
                >
                    {isLogin ? (
                        <>
                            <div
                                style={{
                                    width: "64px",
                                    height: "64px",
                                    margin: "0 auto 20px",
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    borderRadius: "18px",
                                    background: "rgba(0, 229, 155, 0.10)",
                                    border: "1px solid rgba(0, 229, 155, 0.25)",
                                    color: colors.emerald,
                                    fontSize: "28px",
                                }}
                            >
                                ◈
                            </div>

                            <h2 style={{ color: colors.white, fontSize: "20px", margin: "0 0 10px" }}>
                                Login Verification
                            </h2>

                            <p style={{ color: colors.muted, fontSize: "13px", lineHeight: 1.7 }}>
                                Scan this QR using your trusted ZeroKey phone.
                            </p>

                            {!isValidQrApiUrl(API_BASE) && (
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
                                    Remote phone pairing and approval require <code>VITE_API_URL</code> to be a public HTTPS backend URL. Current: <code>{API_BASE || "(unset)"}</code>
                                </p>
                            )}

                            {!qrPayload && (
                                <button
                                    onClick={startLoginApproval}
                                    disabled={loading}
                                    style={{
                                        width: "100%",
                                        marginTop: "18px",
                                        padding: "15px 20px",
                                        border: "none",
                                        borderRadius: "12px",
                                        background: colors.emerald,
                                        color: colors.background,
                                        fontSize: "13px",
                                        fontWeight: 800,
                                        cursor: loading ? "not-allowed" : "pointer",
                                        opacity: loading ? 0.7 : 1,
                                    }}
                                >
                                    {loading ? "GENERATING..." : "GENERATE LOGIN QR"}
                                </button>
                            )}

                            {qrPayload && (
                                <div>
                                    <div style={{
                                        display: "inline-flex",
                                        padding: "20px",
                                        background: "#FFFFFF",
                                        borderRadius: "16px",
                                        marginTop: "18px",
                                    }}>
                                        <QRCodeSVG
                                            value={qrPayload}
                                            size={300}
                                            level="M"
                                            bgColor="#FFFFFF"
                                            fgColor="#000000"
                                            marginSize={4}
                                        />
                                    </div>

                                    <p style={{
                                        color: colors.emerald,
                                        fontSize: "13px",
                                        fontWeight: 600,
                                        marginTop: "20px",
                                        lineHeight: 1.6,
                                    }}>
                                        {status}
                                    </p>
                                </div>
                            )}
                        </>
                    ) : (
                        <>
                            <div
                                style={{
                                    width: "64px",
                                    height: "64px",
                                    margin: "0 auto 20px",
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    borderRadius: "18px",
                                    background: "rgba(0, 229, 155, 0.10)",
                                    border: "1px solid rgba(0, 229, 155, 0.25)",
                                    color: colors.emerald,
                                    fontSize: "28px",
                                }}
                            >
                                ⌁
                            </div>

                            <h2
                                style={{
                                    color: colors.white,
                                    fontSize: "20px",
                                    margin: "0 0 10px",
                                }}
                            >
                                Register Trusted Phone
                            </h2>

                            <p
                                style={{
                                    color: colors.muted,
                                    fontSize: "13px",
                                    lineHeight: 1.7,
                                    margin: "0 auto 24px",
                                    maxWidth: "360px",
                                }}
                            >
                                Generate a secure pairing QR and scan it with
                                your ZeroKey Android application.
                            </p>

                            {!isValidQrApiUrl(API_BASE) && (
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
                                    Remote phone pairing and approval require <code>VITE_API_URL</code> to be a public HTTPS backend URL. Current: <code>{API_BASE || "(unset)"}</code>
                                </p>
                            )}

                            {!qrPayload && (
                                <button
                                    onClick={startPhonePairing}
                                    disabled={loading}
                                    style={{
                                        width: "100%",
                                        padding: "15px 20px",
                                        border: "none",
                                        borderRadius: "12px",
                                        background: loading
                                            ? "#287B60"
                                            : colors.emerald,
                                        color: colors.background,
                                        fontSize: "13px",
                                        fontWeight: 800,
                                        letterSpacing: "1px",
                                        cursor: loading
                                            ? "not-allowed"
                                            : "pointer",
                                        opacity: loading ? 0.7 : 1,
                                    }}
                                >
                                    {loading
                                        ? "GENERATING SECURE QR..."
                                        : "GENERATE PAIRING QR"}
                                </button>
                            )}

                            {qrPayload && (
                                <div>
                                    <div
                                        style={{
                                            display: "inline-flex",
                                            padding: "20px",
                                            background: "#FFFFFF",
                                            borderRadius: "16px",
                                            boxShadow: "0 0 35px rgba(0,229,155,0.12)",
                                        }}
                                    >
                                        <QRCodeSVG
                                            value={qrPayload}
                                            size={300}
                                            level="M"
                                            bgColor="#FFFFFF"
                                            fgColor="#000000"
                                            marginSize={4}
                                        />
                                    </div>

                                    <p
                                        style={{
                                            color: colors.emerald,
                                            fontSize: "13px",
                                            fontWeight: 600,
                                            marginTop: "20px",
                                            lineHeight: 1.6,
                                        }}
                                    >
                                        {status}
                                    </p>

                                    <button
                                        onClick={startPhonePairing}
                                        disabled={loading}
                                        style={{
                                            width: "100%",
                                            marginTop: "14px",
                                            padding: "13px 18px",
                                            borderRadius: "12px",
                                            border: `1px solid ${colors.emerald}`,
                                            background: "transparent",
                                            color: colors.emerald,
                                            fontSize: "12px",
                                            fontWeight: 700,
                                            letterSpacing: "1px",
                                            cursor: loading
                                                ? "not-allowed"
                                                : "pointer",
                                        }}
                                    >
                                        {loading
                                            ? "GENERATING..."
                                            : "GENERATE NEW QR"}
                                    </button>
                                </div>
                            )}
                        </>
                    )}

                    {error && (
                        <p
                            role="alert"
                            style={{
                                marginTop: "18px",
                                padding: "12px",
                                borderRadius: "10px",
                                background: "rgba(255, 80, 80, 0.08)",
                                border: "1px solid rgba(255, 100, 100, 0.2)",
                                color: colors.error,
                                fontSize: "13px",
                                lineHeight: 1.5,
                            }}
                        >
                            {error}
                        </p>
                    )}
                </section>

                {/* Security Footer */}
                <div
                    style={{
                        marginTop: "24px",
                        color: colors.muted,
                        fontSize: "11px",
                        letterSpacing: "1.5px",
                    }}
                >
                    <span style={{ color: colors.emerald }}>●</span>
                    {" "}ANDROID KEYSTORE
                    {"  ·  "}
                    <span style={{ color: colors.emerald }}>●</span>
                    {" "}BIOMETRIC SECURITY
                </div>
            </div>
        </main>
    );
}
