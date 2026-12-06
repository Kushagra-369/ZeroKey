
import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import type { Identity } from "../Layer1/Layer1";

type Layer3Props = {
    mode: "signup" | "login";
    identity: Identity;
    challengeId?: string;
    onSign: (message: string) => Promise<string>;
};

const API_BASE = (
    import.meta.env.VITE_API_URL || "http://localhost:5000/api"
).replace(/\/$/, "");

async function apiRequest<T>(
    endpoint: string,
    body: unknown
): Promise<T> {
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

const colors = {
    background: "#070B09",
    surface: "#101A15",
    surfaceBorder: "#20372B",
    emerald: "#00E59B",
    white: "#F4FFF9",
    muted: "#A6B8AD",
    error: "#FF7777",
};

export default function Layer3({
    mode,
    identity,
    challengeId,
    onSign,
}: Layer3Props) {
    const [qrPayload, setQrPayload] = useState("");
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [status, setStatus] = useState("");

    async function startPhonePairing() {
        setLoading(true);
        setError("");
        setStatus("");
        setQrPayload("");

        try {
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

            // 4. Include the context required by the Android phone
            // to construct the canonical pairing proof.
            const payload = JSON.stringify({
                type: "ZEROKEY_PHONE_PAIRING",
                version: 1,
                api_url: API_BASE,
                pairing_id: result.pairing_id,
                user_id: identity.user_id,
                laptop_device_id: identity.device_id,
                token: result.token,
            });

            setQrPayload(payload);
            setStatus("Pairing QR generated. Scan it using your ZeroKey phone app.");
        } catch (err) {
            setError(
                err instanceof Error
                    ? err.message
                    : "Phone pairing failed."
            );
        } finally {
            setLoading(false);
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

                            <h2
                                style={{
                                    color: colors.white,
                                    fontSize: "20px",
                                    margin: "0 0 10px",
                                }}
                            >
                                Login Verification
                            </h2>

                            <p
                                style={{
                                    color: colors.muted,
                                    fontSize: "13px",
                                    lineHeight: 1.7,
                                    overflowWrap: "anywhere",
                                }}
                            >
                                Challenge ID: {challengeId || "Unavailable"}
                            </p>

                            <p
                                style={{
                                    color: colors.emerald,
                                    fontSize: "13px",
                                    marginTop: "20px",
                                }}
                            >
                                Phone approval flow is not connected yet.
                            </p>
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
                                            padding: "16px",
                                            background: "#FFFFFF",
                                            borderRadius: "16px",
                                            boxShadow: "0 0 35px rgba(0,229,155,0.12)",
                                        }}
                                    >
                                        <QRCodeSVG
                                            value={qrPayload}
                                            size={230}
                                            level="H"
                                            includeMargin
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
