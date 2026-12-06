
import type { Identity, LoginSession } from "../Layer1/Layer1";

type Layer4Props = {
    identity: Identity;
    session: LoginSession;
    onLock: () => void;
};

export default function Layer4({
    identity,
    session,
    onLock,
}: Layer4Props) {
    const expiresAt = new Date(session.expires_at);
    const validExpiry = !Number.isNaN(expiresAt.getTime());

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
            <header
                style={{
                    maxWidth: "1100px",
                    margin: "0 auto",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "20px",
                    flexWrap: "wrap",
                }}
            >
                <div>
                    <div style={{
                        color: "#00E59B",
                        fontSize: "12px",
                        fontWeight: 800,
                        letterSpacing: "4px",
                    }}>
                        ZERO<span style={{ color: "#F4FFF9" }}>KEY</span>
                    </div>
                    <p style={{ color: "#A6B8AD", fontSize: "12px" }}>
                        SECURE VAULT · LAYER 04
                    </p>
                </div>

                <button
                    onClick={onLock}
                    style={{
                        padding: "11px 18px",
                        borderRadius: "10px",
                        border: "1px solid #28513E",
                        background: "#101A15",
                        color: "#00E59B",
                        cursor: "pointer",
                        fontWeight: 700,
                    }}
                >
                    LOCK VAULT
                </button>
            </header>

            <section style={{
                maxWidth: "1100px",
                margin: "90px auto 0",
            }}>
                <p style={{
                    color: "#00E59B",
                    fontSize: "12px",
                    letterSpacing: "3px",
                    fontWeight: 800,
                }}>
                    AUTHENTICATION COMPLETE
                </p>

                <h1 style={{
                    fontSize: "clamp(32px, 6vw, 58px)",
                    margin: "12px 0",
                    letterSpacing: "-2px",
                }}>
                    Welcome to your vault.
                </h1>

                <p style={{
                    color: "#A6B8AD",
                    lineHeight: 1.8,
                    maxWidth: "550px",
                }}>
                    Your device identity and trusted phone approval
                    have been verified. Your ZeroKey session is active.
                </p>

                <div style={{
                    marginTop: "40px",
                    padding: "28px",
                    maxWidth: "600px",
                    border: "1px solid #20372B",
                    borderRadius: "18px",
                    background: "linear-gradient(145deg, #101A15, #0B120E)",
                }}>
                    <h2 style={{ fontSize: "18px", marginTop: 0 }}>
                        Session Information
                    </h2>

                    <p style={{ color: "#A6B8AD", fontSize: "13px" }}>
                        User ID
                    </p>
                    <code style={{ overflowWrap: "anywhere" }}>
                        {identity.user_id}
                    </code>

                    <p style={{ color: "#A6B8AD", fontSize: "13px" }}>
                        Device ID
                    </p>
                    <code style={{ overflowWrap: "anywhere" }}>
                        {identity.device_id}
                    </code>

                    <p style={{ color: "#A6B8AD", fontSize: "13px" }}>
                        Session ID
                    </p>
                    <code style={{ overflowWrap: "anywhere" }}>
                        {session.session_id}
                    </code>

                    <p style={{ color: "#A6B8AD", fontSize: "13px" }}>
                        Session expires
                    </p>
                    <p style={{ color: "#00E59B" }}>
                        {validExpiry ? expiresAt.toLocaleString() : "Unknown"}
                    </p>
                </div>

                <p style={{
                    color: "#64786C",
                    fontSize: "11px",
                    marginTop: "30px",
                }}>
                    ZERO TRUST · DEVICE BOUND · TRUSTED APPROVAL
                </p>
            </section>
        </main>
    );
}
