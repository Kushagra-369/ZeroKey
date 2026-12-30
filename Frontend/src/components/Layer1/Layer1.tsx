
import { useState } from "react";
import "./Layer1.css";
import Layer2 from "../Layer2/Layer2";
import { inspectFaceStorage } from "../Layer2/FaceStorage";
import Layer3 from "../Layer3/Layer3";
import Layer4 from "../Layer4/Layer4";
import Layer4Totp from "../Layer4/Layer4Totp";
import Layer5, { type Layer5ComponentName } from "../Layer5/Layer5";
import Vault from "../Vault/Vault";
import {
    API_BASE,
    apiRequest as sharedApiRequest,
    base64url,
    randomNonce,
} from "../../utils/api";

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

type FlowStage = "layer1" | "layer2" | "layer3" | "layer4" | "layer5" | "vault";

type Layer3Context = {
    mode: "signup" | "login";
    identity: Identity;
    challengeId?: string;
    challenge?: string;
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
    if (!API_BASE) {
        throw new Error("VITE_API_URL is not configured.");
    }
    const response = await fetch(`${API_BASE}${path}`, {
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

    const [stage, setStage] = useState<FlowStage>("layer1");
    const [flowMode, setFlowMode] = useState<"signup" | "login">("signup");
    const [layer4Method, setLayer4Method] = useState<"voice" | "totp">(
        import.meta.env.VITE_LAYER4_METHOD === "totp" ? "totp" : "voice"
    );
    const [enrollmentToken, setEnrollmentToken] = useState<string | null>(null);
    const [loginFlowToken, setLoginFlowToken] = useState<string | null>(null);
    const [activeApprovalId, setActiveApprovalId] = useState<string | null>(null);
    const [layer5EnrolledMap, setLayer5EnrolledMap] = useState<Partial<Record<Layer5ComponentName, boolean>>>({});

    const setStatus = (value: string) => {
        setMessage(value);
        setVerified(false);
    };
    const [session, setSession] = useState<LoginSession | null>(null);

    const [layer3Context, setLayer3Context] =
        useState<Layer3Context | null>(null);

    async function signWithDeviceKey(msg: string): Promise<string> {
        const privateKey = await getPrivateKey();
        if (!privateKey) {
            throw new Error("Device private key not found");
        }
        const signature = await crypto.subtle.sign(
            "Ed25519",
            privateKey,
            new TextEncoder().encode(msg)
        );
        return base64url(signature);
    }

    async function resumeSetup() {
        const saved = localStorage.getItem("zerokey_identity");
        if (!saved) {
            throw new Error("No registered identity found on this device.");
        }
        const identity = JSON.parse(saved) as Identity;
        const nonce = randomNonce(32);
        const timestamp = Date.now();
        const sigMsg = JSON.stringify([
            "ZEROKey-ENROLLMENT-STATUS-v1",
            identity.user_id,
            identity.device_id,
            nonce,
            String(timestamp),
        ]);
        const signature = await signWithDeviceKey(sigMsg);

        const res = await sharedApiRequest<{
            data: {
                next_server_layer: "layer3" | "layer4" | "layer5" | "complete";
                enrollment_completed: boolean;
                enrollment_token: { token: string; expires_at: string } | null;
                layers: {
                    layer4_method?: "voice" | "totp";
                    layer5_components?: Partial<Record<Layer5ComponentName, boolean>>;
                };
            };
        }>("/auth/enrollment-status", {
            body: {
                user_id: identity.user_id,
                device_id: identity.device_id,
                nonce,
                timestamp,
                signature,
            },
        });

        const data = res.data;
        if (data.layers.layer4_method === "totp" || data.layers.layer4_method === "voice") {
            setLayer4Method(data.layers.layer4_method);
        }
        setLayer5EnrolledMap(data.layers.layer5_components ?? {});
        if (data.enrollment_token?.token) {
            setEnrollmentToken(data.enrollment_token.token);
        }

        // Layer 2 templates are stored in browser-local IndexedDB (origin-scoped).
        // Never silently skip Layer 2 when resuming on a browser/origin without a template.
        const faceStorage = await inspectFaceStorage(identity.user_id);
        const hasLocalFace = faceStorage.hasUserTemplate || faceStorage.hasLegacyTemplate;
        console.info("[ZeroKey Layer2]", {
            event: "resume_storage_check",
            hasUserId: Boolean(identity.user_id),
            userIdPrefix: identity.user_id.slice(0, 8),
            source: faceStorage.source,
            hasLocalFace,
            nextServerLayer: data.next_server_layer,
            origin: window.location.origin,
        });

        if (!hasLocalFace) {
            setFlowMode("signup");
            setLayer3Context({ mode: "signup", identity });
            setStatus(
                "No Layer 2 face enrollment found in this browser. Capture and save your face template to continue."
            );
            setStage("layer2");
            return;
        }

        if (data.next_server_layer === "complete" && data.enrollment_completed) {
            setMode("login");
            setStage("layer1");
            setStatus("All 5 layers are already enrolled. Please log in.");
            setVerified(true);
            return;
        }

        setFlowMode("signup");
        setLayer3Context({ mode: "signup", identity });

        if (data.next_server_layer === "complete") {
            // All server layers enrolled, just finalize signup completion
            if (data.enrollment_token?.token) {
                await sharedApiRequest("/auth/signup/complete", {
                    flowToken: data.enrollment_token.token,
                    body: {},
                });
                setEnrollmentToken(null);
            }
            setMode("login");
            setStage("layer1");
            setStatus("All 5 layers enrolled! Please log in to unlock your Vault.");
            setVerified(true);
            return;
        }

        setStage(data.next_server_layer);
    }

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

            setEnrollmentToken(result.data.enrollment_token?.token ?? null);
            if (result.data.layer4_method === "totp" || result.data.layer4_method === "voice") {
                setLayer4Method(result.data.layer4_method);
            }
            setFlowMode("signup");
            setLayer3Context({
                mode: "signup",
                identity,
            });

            setStatus("Device identity successfully registered.");
            setStage("layer2");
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
            "Layer 1 verified. Proceeding to Layer 2 face verification."
        );
        setVerified(true);
        setFlowMode("login");
        setLayer3Context({
            mode: "login",
            identity,
            challengeId: challengeData.challenge_id,
            challenge: challengeData.challenge,
            approvalRequests: verification.data.approval_requests,
        });
        setStage("layer2");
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

    if (stage === "vault" && session) {
        return (
            <Vault
                identity={JSON.parse(
                    localStorage.getItem("zerokey_identity") || "{}"
                ) as Identity}
                session={session}
                onLock={async () => {
                    try {
                        await sharedApiRequest("/auth/logout", {
                            bearerToken: session.token,
                            body: {},
                        });
                    } catch {
                        // Lock locally even if network/token already expired
                    }
                    setSession(null);
                    setLoginFlowToken(null);
                    setActiveApprovalId(null);
                    setLayer3Context(null);
                    setStage("layer1");
                    setMode("login");
                }}
            />
        );
    }

    if (stage === "layer5" && layer3Context) {
        return (
            <Layer5
                mode={flowMode}
                flowToken={flowMode === "signup" ? enrollmentToken : loginFlowToken}
                approvalId={activeApprovalId}
                initialEnrolled={layer5EnrolledMap}
                onSignupComplete={async () => {
                    if (enrollmentToken) {
                        await sharedApiRequest("/auth/signup/complete", {
                            flowToken: enrollmentToken,
                            body: {},
                        });
                    }
                    setEnrollmentToken(null);
                    setLayer3Context(null);
                    setStage("layer1");
                    setMode("login");
                    setStatus("All 5 layers enrolled! Please log in to unlock your Vault.");
                    setVerified(true);
                }}
                onLoginVerified={async () => {
                    if (!activeApprovalId || !layer3Context.challengeId) {
                        throw new Error("Missing approval context for final login.");
                    }
                    const nonce = randomNonce(32);
                    const challengeRequestMessage = JSON.stringify([
                        "ZEROKey-FINAL-CHALLENGE-REQUEST-v1",
                        activeApprovalId,
                        layer3Context.challengeId,
                        layer3Context.identity.user_id,
                        layer3Context.identity.device_id,
                        nonce,
                        "login",
                        "request_final_challenge",
                    ]);
                    const challengeRequestSignature = await signWithDeviceKey(challengeRequestMessage);

                    const finalChallengeRes = await sharedApiRequest<{
                        data: { challenge: string };
                    }>(`/auth/login/final-challenge/${activeApprovalId}`, {
                        body: {
                            device_id: layer3Context.identity.device_id,
                            nonce,
                            signature: challengeRequestSignature,
                        },
                    });

                    const finalLoginMessage = JSON.stringify([
                        "ZEROKey-FINAL-LOGIN-v1",
                        activeApprovalId,
                        layer3Context.challengeId,
                        layer3Context.identity.user_id,
                        layer3Context.identity.device_id,
                        finalChallengeRes.data.challenge,
                        "login",
                        "confirm",
                    ]);
                    const finalSignature = await signWithDeviceKey(finalLoginMessage);

                    const finalLoginRes = await sharedApiRequest<{ data: LoginSession }>(
                        `/auth/login/finalize/${activeApprovalId}`,
                        {
                            body: {
                                challenge: finalChallengeRes.data.challenge,
                                signature: finalSignature,
                            },
                        }
                    );

                    setSession(finalLoginRes.data);
                    setLoginFlowToken(null);
                    setActiveApprovalId(null);
                    setLayer3Context(null);
                    setStage("vault");
                }}
            />
        );
    }

    if (stage === "layer4" && layer3Context) {
        if (layer4Method === "totp") {
            return (
                <Layer4Totp
                    mode={flowMode}
                    flowToken={flowMode === "signup" ? enrollmentToken : loginFlowToken}
                    approvalId={activeApprovalId}
                    onComplete={() => setStage("layer5")}
                />
            );
        }
        return (
            <Layer4
                mode={flowMode}
                flowToken={flowMode === "signup" ? enrollmentToken : loginFlowToken}
                approvalId={activeApprovalId}
                onComplete={() => setStage("layer5")}
            />
        );
    }

    if (stage === "layer3" && layer3Context) {
        return (
            <Layer3
                {...layer3Context}
                onSign={signWithDeviceKey}
                onLoginApproved={(approvalId, flowToken, method) => {
                    if (method === "totp" || method === "voice") {
                        setLayer4Method(method);
                    }
                    setActiveApprovalId(approvalId);
                    setLoginFlowToken(flowToken);
                    setStage("layer4");
                }}
                onLoginComplete={(loginSession) => {
                    setSession(loginSession);
                    setLayer3Context(null);
                    setStage("vault");
                }}
                onSignupComplete={() => {
                    setStage("layer4");
                }}
            />
        );
    }

    if (stage === "layer2" && layer3Context) {
        return (
            <Layer2
                mode={flowMode}
                identity={layer3Context.identity}
                challengeId={layer3Context.challengeId}
                challenge={layer3Context.challenge}
                onSign={signWithDeviceKey}
                onVerified={() => setStage("layer3")}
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
                        <>
                            <div className="identity-login-info">
                                <span className="status-dot" />
                                Checking this device's locally stored identity key
                            </div>
                            <button
                                type="button"
                                className="identity-submit"
                                style={{ marginBottom: "10px", background: "transparent", border: "1px solid #28513E", color: "#00E59B" }}
                                onClick={async () => {
                                    setLoading(true);
                                    setMessage("");
                                    try {
                                        await resumeSetup();
                                    } catch (err) {
                                        setStatus(err instanceof Error ? err.message : "Could not check enrollment status.");
                                    } finally {
                                        setLoading(false);
                                    }
                                }}
                                disabled={loading}
                            >
                                RESUME INCOMPLETE SETUP
                                <span>↻</span>
                            </button>
                        </>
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
