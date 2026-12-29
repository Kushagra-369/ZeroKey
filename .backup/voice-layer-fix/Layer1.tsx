
import { useState } from "react";
import "./Layer1.css";
import Layer2 from "../Layer2/Layer2";
import Layer3 from "../Layer3/Layer3";
import Layer4 from "../Layer4/Layer4";
const API = import.meta.env.VITE_API_URL || "http://localhost:5000/api";

export type Identity = {
    user_id: string;
    device_id: string;
};

export type LoginSession = {
    token: string;
    session_id: string;
    expires_at: string;
};

type ApprovalRequest = {
    approval_id: string;
    approver_device_id: string;
};

type Layer3Context = {
    mode: "signup" | "login";
    identity: Identity;
    challengeId?: string;
    approvalRequests?: ApprovalRequest[];
};

const DB_NAME = "ZeroKeyIdentity";
const STORE = "keys";
const KEY_ID = "primary-device";

function openKeyDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);

        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE)) {
                db.createObjectStore(STORE);
            }
        };

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function savePrivateKey(key: CryptoKey): Promise<void> {
    const db = await openKeyDB();

    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE, "readwrite");
        transaction.objectStore(STORE).put(key, KEY_ID);

        transaction.oncomplete = () => {
            db.close();
            resolve();
        };

        transaction.onerror = () => {
            db.close();
            reject(transaction.error);
        };
    });
}

async function getPrivateKey(): Promise<CryptoKey | null> {
    const db = await openKeyDB();

    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE, "readonly");
        const request = transaction.objectStore(STORE).get(KEY_ID);

        request.onsuccess = () => {
            db.close();
            resolve(request.result ?? null);
        };

        request.onerror = () => {
            db.close();
            reject(request.error);
        };
    });
}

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

function toPEM(data: ArrayBuffer): string {
    const bytes = new Uint8Array(data);
    let binary = "";

    bytes.forEach((byte) => {
        binary += String.fromCharCode(byte);
    });

    const encoded = btoa(binary);
    const lines = encoded.match(/.{1,64}/g)?.join("\n") ?? encoded;

    return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----`;
}

async function apiRequest(path: string, body: unknown) {
    const response = await fetch(`${API}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok || !result.success) {
        throw new Error(result.message || `Request failed (${response.status})`);
    }

    return result;
}

export default function Layer1() {
    const [mode, setMode] = useState<"signup" | "login">("signup");
    const [displayName, setDisplayName] = useState("");
    const [deviceName, setDeviceName] = useState(
        navigator.userAgent.includes("Linux") ? "Kali Linux Device" : "My Device"
    );
    const [loading, setLoading] = useState(false);
    const [verified, setVerified] = useState(false);
    const [message, setMessage] = useState("");

    const [layer2Mode, setLayer2Mode] = useState<"signup" | "login" | null>(null);
    const [layer3Active, setLayer3Active] = useState(false);

    const setStatus = (value: string) => {
        setMessage(value);
        setVerified(false);
    };
    const [session, setSession] = useState<LoginSession | null>(null);

    const [layer3Context, setLayer3Context] =
        useState<Layer3Context | null>(null);

    async function signup() {
        if (displayName.trim().length < 2 || deviceName.trim().length < 2) {
            throw new Error("Enter a valid name and device name.");
        }

        if (!window.crypto?.subtle || !window.isSecureContext) {
            throw new Error("Secure browser context required. Use localhost or HTTPS.");
        }

        // Generate Ed25519 identity keys.
        const pair = await crypto.subtle.generateKey(
            { name: "Ed25519" },
            true,
            ["sign", "verify"]
        ) as CryptoKeyPair;

        // Export public key for backend registration.
        const publicKeyBuffer = await crypto.subtle.exportKey(
            "spki",
            pair.publicKey
        );

        const publicKeyPEM = toPEM(publicKeyBuffer);

        // Re-import private key as non-extractable before storing it.
        const privateKeyBuffer = await crypto.subtle.exportKey(
            "pkcs8",
            pair.privateKey
        );

        const privateKey = await crypto.subtle.importKey(
            "pkcs8",
            privateKeyBuffer,
            { name: "Ed25519" },
            false,
            ["sign"]
        );

        new Uint8Array(privateKeyBuffer).fill(0);

        await savePrivateKey(privateKey);

        const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
        const nonce = base64url(
            nonceBytes.buffer.slice(0) as ArrayBuffer
        );

        const signedMessage = [
            "ZEROKey-DEVICE-REGISTRATION-v1",
            displayName.trim(),
            deviceName.trim(),
            publicKeyPEM,
            nonce,
        ].join(":");

        const signatureBuffer = await crypto.subtle.sign(
            "Ed25519",
            privateKey,
            new TextEncoder().encode(signedMessage)
        );

        try {
            const result = await apiRequest(
                "/auth/signup/register-device",
                {
                    display_name: displayName.trim(),
                    device_name: deviceName.trim(),
                    device_public_key: publicKeyPEM,
                    nonce,
                    signature: base64url(signatureBuffer),
                }
            );

            const identity: Identity = {
                user_id: result.data.user_id,
                device_id: result.data.device_id,
            };



            localStorage.setItem("zerokey_identity", JSON.stringify(identity));

            setLayer3Context({
                mode: "signup",
                identity,
            });

            setStatus("Device identity successfully registered.");
            setLayer2Mode("signup");
            setVerified(true);
        } catch (error) {
            await savePrivateKeyRemoval();
            throw error;
        }
    }

    async function savePrivateKeyRemoval() {
        const db = await openKeyDB();

        await new Promise<void>((resolve, reject) => {
            const transaction = db.transaction(STORE, "readwrite");
            transaction.objectStore(STORE).delete(KEY_ID);

            transaction.oncomplete = () => {
                db.close();
                resolve();
            };

            transaction.onerror = () => {
                db.close();
                reject(transaction.error);
            };
        });
    }

    async function login() {
        const saved = localStorage.getItem("zerokey_identity");

        if (!saved) {
            throw new Error("No registered identity found on this device.");
        }

        const identity = JSON.parse(saved) as Identity;
        const privateKey = await getPrivateKey();

        if (!privateKey) {
            throw new Error("Private identity key is missing on this device.");
        }

        // Request a fresh backend challenge.
        const challengeResult = await apiRequest(
            "/auth/login/initiate",
            {
                user_id: identity.user_id,
                device_id: identity.device_id,
            }
        );

        const challengeData = challengeResult.data;

        const signedMessage = [
            challengeData.challenge_id,
            identity.user_id,
            identity.device_id,
            "login",
            challengeData.challenge,
        ].join(":");

        const signatureBuffer = await crypto.subtle.sign(
            "Ed25519",
            privateKey,
            new TextEncoder().encode(signedMessage)
        );

        // Verify the device signature with the backend.
        const verification = await apiRequest(
            "/auth/login/verify-device",
            {
                user_id: identity.user_id,
                device_id: identity.device_id,
                challenge_id: challengeData.challenge_id,
                challenge: challengeData.challenge,
                signature: base64url(signatureBuffer),
            }
        );

        if (!verification.data?.device_verified) {
            throw new Error("Device identity verification failed.");
        }

        setStatus(
            "Layer 1 verified. Backend is awaiting trusted-device approval."
        );
        setVerified(true);
        setLayer3Context({
            mode: "login",
            identity,
            challengeId: challengeData.challenge_id,
            approvalRequests: verification.data.approval_requests,
        });
        setLayer2Mode("login");
    }

    async function handleSubmit() {
        setLoading(true);
        setMessage("");
        setVerified(false);

        try {
            if (mode === "signup") {
                await signup();
            } else {
                await login();
            }
        } catch (error) {
            setStatus(
                error instanceof Error ? error.message : "Authentication failed."
            );
        } finally {
            setLoading(false);
        }
    }

    if (session) {
        return (
            <Layer4
                identity={JSON.parse(
                    localStorage.getItem("zerokey_identity") || "{}"
                ) as Identity}
                session={session}
                onLock={() => setSession(null)}
            />
        );
    }

    if (layer3Active && layer3Context) {
        return (
            <Layer3
                {...layer3Context}
                onSign={async (message: string) => {
                    const privateKey = await getPrivateKey();

                    if (!privateKey) {
                        throw new Error("Device private key not found");
                    }

                    const signature = await crypto.subtle.sign(
                        "Ed25519",
                        privateKey,
                        new TextEncoder().encode(message)
                    );

                    return base64url(signature);
                }}

                onLoginComplete={(loginSession) => {
                    setSession(loginSession);
                    setLayer3Active(false);
                    setLayer3Context(null);
                    setLayer2Mode(null);
                }}

                onSignupComplete={() => {
                    setLayer3Active(false);
                    setLayer3Context(null);
                    setLayer2Mode(null);
                }}
            />
        );
    }

    if (layer2Mode !== null) {
        return (
            <Layer2
                mode={layer2Mode}
                onVerified={() => {
                    setLayer2Mode(null);
                    setLayer3Active(true);
                }}
            />
        );
    }

    return (
        <main className="layer-one">
            <div className="identity-panel">
                <div className="identity-top">
                    <span className="identity-mark">Z</span>
                    <span className="identity-brand">ZERO<span>KEY</span></span>
                    <span className="identity-layer">LAYER 01 / 05</span>
                </div>

                <div className="identity-content">
                    <div className="identity-symbol">
                        <div className="identity-ring">
                            <span>01</span>
                        </div>
                    </div>

                    <p className="identity-eyebrow">FIRST SECURITY BARRIER</p>
                    <h1>Device Identity</h1>
                    <p className="identity-description">
                        Your device is your identity. Only a registered cryptographic
                        identity can pass this layer.
                    </p>

                    <div className="identity-tabs">
                        <button
                            className={mode === "signup" ? "active" : ""}
                            onClick={() => {
                                setMode("signup");
                                setMessage("");
                                setVerified(false);
                            }}
                            disabled={loading}
                        >
                            SIGN UP
                        </button>

                        <button
                            className={mode === "login" ? "active" : ""}
                            onClick={() => {
                                setMode("login");
                                setMessage("");
                                setVerified(false);
                            }}
                            disabled={loading}
                        >
                            LOG IN
                        </button>
                    </div>

                    {mode === "signup" && (
                        <div className="identity-fields">
                            <label>
                                YOUR IDENTITY NAME
                                <input
                                    value={displayName}
                                    onChange={(e) => setDisplayName(e.target.value)}
                                    placeholder="Enter your name"
                                    maxLength={100}
                                    autoComplete="name"
                                />
                            </label>

                            <label>
                                DEVICE NAME
                                <input
                                    value={deviceName}
                                    onChange={(e) => setDeviceName(e.target.value)}
                                    placeholder="This device"
                                    maxLength={100}
                                />
                            </label>
                        </div>
                    )}

                    {mode === "login" && (
                        <div className="identity-login-info">
                            <span className="status-dot" />
                            Checking this device's locally stored identity key
                        </div>
                    )}

                    <button
                        className="identity-submit"
                        onClick={handleSubmit}
                        disabled={loading || verified}
                    >
                        {loading
                            ? "VERIFYING..."
                            : verified
                                ? "IDENTITY VERIFIED"
                                : mode === "signup"
                                    ? "REGISTER DEVICE"
                                    : "VERIFY DEVICE"}
                        <span>{verified ? "✓" : "↗"}</span>
                    </button>

                    {message && (
                        <div className={`identity-message ${verified ? "success" : "error"}`}>
                            <span>{verified ? "✓" : "!"}</span>
                            {message}
                        </div>
                    )}
                </div>

                <div className="identity-footer">
                    <span>ED25519 CRYPTOGRAPHIC IDENTITY</span>
                    <span>ZERO TRUST ARCHITECTURE</span>
                </div>
            </div>
        </main>
    );
}
