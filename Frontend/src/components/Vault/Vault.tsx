import { useCallback, useEffect, useState } from "react";
import type { Identity, LoginSession } from "../Layer1/Layer1";
import { API_BASE, apiRequest } from "../../utils/api";

type VaultProps = {
  identity: Identity;
  session: LoginSession;
  onLock: () => void;
};

type VaultItem = {
  id: string;
  item_type: "password" | "secure_note" | "key_secret" | "file";
  metadata: { title?: string; username?: string; url?: string; filename?: string; original_size?: number };
  storage_state: string;
  integrity_status: string;
  total_size: number;
  chunk_count: number;
  updated_at: string;
};

type SessionRecord = {
  id: string;
  device_id: string;
  device_name: string;
  key_algorithm: string;
  created_at: string;
  expires_at: string;
  is_current: boolean;
};

type DeviceRecord = {
  id: string;
  device_name: string;
  key_algorithm: string;
  device_status: string;
  registered_at: string;
};

const CHUNK_SIZE = 1024 * 1024; // 1 MB

const card: React.CSSProperties = {
  padding: "22px",
  border: "1px solid #20372B",
  borderRadius: "16px",
  background: "linear-gradient(145deg, #101A15, #0B120E)",
};

const btnPrimary: React.CSSProperties = {
  padding: "10px 16px",
  borderRadius: "10px",
  border: "none",
  background: "#00E59B",
  color: "#07110C",
  fontWeight: 800,
  cursor: "pointer",
};

const btnSecondary: React.CSSProperties = {
  padding: "8px 14px",
  borderRadius: "8px",
  border: "1px solid #28513E",
  background: "#101A15",
  color: "#00E59B",
  fontWeight: 700,
  cursor: "pointer",
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "10px 12px",
  borderRadius: "8px",
  border: "1px solid #28513E",
  background: "#07100B",
  color: "#F4FFF9",
  marginTop: "6px",
};

export default function Vault({ identity, session, onLock }: VaultProps) {
  const [tab, setTab] = useState<"items" | "sessions" | "devices">("items");
  const [items, setItems] = useState<VaultItem[]>([]);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [revealedSecret, setRevealedSecret] = useState<{
    id: string;
    title: string;
    payload: Record<string, unknown>;
  } | null>(null);

  const [itemType, setItemType] = useState<"password" | "secure_note" | "key_secret">("password");
  const [title, setTitle] = useState("");
  const [username, setUsername] = useState("");
  const [secretValue, setSecretValue] = useState("");

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  const token = session.token;

  const loadAll = useCallback(async () => {
    setError("");
    try {
      const [itemsRes, sessRes, devRes] = await Promise.all([
        apiRequest<{ data: VaultItem[] }>("/vault/items", { bearerToken: token }),
        apiRequest<{ data: SessionRecord[] }>("/auth/sessions", { bearerToken: token }),
        apiRequest<{ data: DeviceRecord[] }>("/auth/devices", { bearerToken: token }),
      ]);
      setItems(itemsRes.data ?? []);
      setSessions(sessRes.data ?? []);
      setDevices(devRes.data ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load vault data.");
    }
  }, [token]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function createSecret(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim() || !secretValue.trim()) {
      setError("Title and secret value are required.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const metadata: Record<string, string> = { title: title.trim() };
      if (username.trim()) metadata.username = username.trim();
      const payload =
        itemType === "password"
          ? { username: username.trim(), password: secretValue }
          : itemType === "secure_note"
            ? { note: secretValue }
            : { secret: secretValue };

      await apiRequest("/vault/secrets", {
        bearerToken: token,
        body: { item_type: itemType, metadata, payload },
      });
      setTitle("");
      setUsername("");
      setSecretValue("");
      setStatus("Encrypted secret saved to Vault.");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save secret.");
    } finally {
      setBusy(false);
    }
  }

  async function viewSecret(item: VaultItem) {
    setBusy(true);
    setError("");
    try {
      const res = await apiRequest<{
        data: { metadata: { title?: string }; payload: Record<string, unknown> };
      }>(`/vault/secrets/${item.id}`, { bearerToken: token });
      setRevealedSecret({
        id: item.id,
        title: res.data.metadata.title || "Secret",
        payload: res.data.payload,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not decrypt secret.");
    } finally {
      setBusy(false);
    }
  }

  async function uploadEncryptedFile(file: File) {
    setBusy(true);
    setError("");
    setStatus(`Encrypting & uploading ${file.name}...`);
    try {
      const chunkCount = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
      const initRes = await apiRequest<{ data: { item_id: string } }>("/vault/files/initiate", {
        bearerToken: token,
        body: {
          filename: file.name,
          mime_type: file.type || "application/octet-stream",
          total_size: file.size,
          chunk_count: chunkCount,
        },
      });
      const itemId = initRes.data.item_id;

      for (let i = 0; i < chunkCount; i++) {
        const slice = file.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        const form = new FormData();
        form.append("chunk", slice, `${file.name}.part${i}`);
        await apiRequest(`/vault/files/${itemId}/chunks/${i}`, {
          method: "PUT",
          bearerToken: token,
          body: form,
        });
      }

      await apiRequest(`/vault/files/${itemId}/commit`, {
        bearerToken: token,
        body: {},
      });
      setStatus(`File "${file.name}" encrypted and committed (${chunkCount} chunk(s)).`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "File upload failed.");
    } finally {
      setBusy(false);
    }
  }

  async function downloadFile(item: VaultItem) {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`${API_BASE}/vault/files/${item.id}/download`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.message || `Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = item.metadata.filename || item.metadata.title || "vault-file.bin";
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "File download failed.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteItem(itemId: string) {
    setBusy(true);
    setError("");
    try {
      await apiRequest(`/vault/items/${itemId}`, {
        method: "DELETE",
        bearerToken: token,
      });
      if (revealedSecret?.id === itemId) setRevealedSecret(null);
      setStatus("Item deleted (two-phase).");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setBusy(false);
    }
  }

  const expiresAt = new Date(session.expires_at);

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
      <header
        style={{
          maxWidth: "1040px",
          margin: "0 auto 24px",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "16px",
          flexWrap: "wrap",
        }}
      >
        <div>
          <div style={{ color: "#00E59B", fontSize: "12px", fontWeight: 800, letterSpacing: "4px" }}>
            ZERO<span style={{ color: "#F4FFF9" }}>KEY</span>
          </div>
          <p style={{ color: "#A6B8AD", fontSize: "12px", margin: "4px 0 0" }}>
            5-LAYER AUTHENTICATED VAULT · USER {identity.user_id.slice(0, 8)} · EXPIRES{" "}
            {Number.isNaN(expiresAt.getTime()) ? "Unknown" : expiresAt.toLocaleTimeString()}
          </p>
        </div>
        <button style={btnSecondary} onClick={onLock}>
          LOCK VAULT
        </button>
      </header>

      <div style={{ maxWidth: "1040px", margin: "0 auto" }}>
        <div style={{ display: "flex", gap: "10px", marginBottom: "20px" }}>
          {(["items", "sessions", "devices"] as const).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              style={{
                ...btnSecondary,
                background: tab === t ? "#00E59B" : "#101A15",
                color: tab === t ? "#07110C" : "#00E59B",
              }}
            >
              {t === "items"
                ? `VAULT ITEMS (${items.length})`
                : t === "sessions"
                  ? `SESSIONS (${sessions.length})`
                  : `DEVICES (${devices.length})`}
            </button>
          ))}
        </div>

        {status && <p style={{ color: "#00E59B", fontSize: "13px" }}>{status}</p>}
        {error && <p style={{ color: "#FF6B6B", fontSize: "13px" }}>{error}</p>}

        {tab === "items" && (
          <div style={{ display: "grid", gap: "20px" }}>
            <form onSubmit={createSecret} style={card}>
              <h2 style={{ marginTop: 0, fontSize: "18px" }}>Add Encrypted Secret</h2>
              <div style={{ display: "grid", gap: "12px", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))" }}>
                <label style={{ fontSize: "12px", color: "#A6B8AD" }}>
                  TYPE
                  <select
                    value={itemType}
                    onChange={(e) => setItemType(e.target.value as typeof itemType)}
                    style={inputStyle}
                  >
                    <option value="password">Password</option>
                    <option value="secure_note">Secure Note</option>
                    <option value="key_secret">API / Key Secret</option>
                  </select>
                </label>
                <label style={{ fontSize: "12px", color: "#A6B8AD" }}>
                  TITLE
                  <input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. GitHub, Production Key"
                    style={inputStyle}
                  />
                </label>
                {itemType === "password" && (
                  <label style={{ fontSize: "12px", color: "#A6B8AD" }}>
                    USERNAME / EMAIL
                    <input
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="optional"
                      style={inputStyle}
                    />
                  </label>
                )}
              </div>
              <label style={{ display: "block", fontSize: "12px", color: "#A6B8AD", marginTop: "12px" }}>
                SECRET PAYLOAD
                <textarea
                  rows={3}
                  value={secretValue}
                  onChange={(e) => setSecretValue(e.target.value)}
                  placeholder="Encrypted with AES-256-GCM before storage"
                  style={inputStyle}
                />
              </label>
              <div style={{ display: "flex", gap: "12px", alignItems: "center", marginTop: "14px", flexWrap: "wrap" }}>
                <button type="submit" style={btnPrimary} disabled={busy}>
                  SAVE ENCRYPTED SECRET
                </button>
                <label style={{ ...btnSecondary, display: "inline-block" }}>
                  UPLOAD ENCRYPTED FILE
                  <input
                    type="file"
                    style={{ display: "none" }}
                    disabled={busy}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) uploadEncryptedFile(f);
                      e.target.value = "";
                    }}
                  />
                </label>
              </div>
            </form>

            {revealedSecret && (
              <div style={{ ...card, borderColor: "#00E59B" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong>Decrypted: {revealedSecret.title}</strong>
                  <button style={btnSecondary} onClick={() => setRevealedSecret(null)}>
                    HIDE
                  </button>
                </div>
                <pre style={{ marginTop: "10px", color: "#00E59B", overflowX: "auto" }}>
                  {JSON.stringify(revealedSecret.payload, null, 2)}
                </pre>
              </div>
            )}

            <div style={card}>
              <h2 style={{ marginTop: 0, fontSize: "18px" }}>Stored Vault Items</h2>
              {items.length === 0 ? (
                <p style={{ color: "#A6B8AD" }}>No items stored yet.</p>
              ) : (
                <div style={{ display: "grid", gap: "10px" }}>
                  {items.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        padding: "12px 14px",
                        borderRadius: "10px",
                        border: "1px solid #20372B",
                        background: "#07100B",
                        gap: "12px",
                        flexWrap: "wrap",
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 700 }}>
                          {item.metadata.title || item.metadata.filename || "Untitled"}
                        </div>
                        <div style={{ fontSize: "12px", color: "#A6B8AD" }}>
                          {item.item_type.toUpperCase()} · {item.storage_state} · {item.integrity_status}
                          {item.item_type === "file" ? ` · ${item.chunk_count} chunk(s)` : ""}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: "8px" }}>
                        {item.item_type === "file" ? (
                          <button style={btnSecondary} onClick={() => downloadFile(item)} disabled={busy}>
                            DOWNLOAD
                          </button>
                        ) : (
                          <button style={btnSecondary} onClick={() => viewSecret(item)} disabled={busy}>
                            DECRYPT
                          </button>
                        )}
                        <button
                          style={{ ...btnSecondary, borderColor: "#633", color: "#FF6B6B" }}
                          onClick={() => deleteItem(item.id)}
                          disabled={busy}
                        >
                          DELETE
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "sessions" && (
          <div style={card}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px" }}>
              <h2 style={{ margin: 0, fontSize: "18px" }}>Active Sessions</h2>
              <button
                style={btnSecondary}
                disabled={busy}
                onClick={async () => {
                  await apiRequest("/auth/sessions/revoke-others", { bearerToken: token, body: {} });
                  await loadAll();
                }}
              >
                REVOKE OTHER SESSIONS
              </button>
            </div>
            <div style={{ display: "grid", gap: "10px" }}>
              {sessions.map((s) => (
                <div
                  key={s.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: "12px",
                    borderRadius: "10px",
                    border: "1px solid #20372B",
                    background: "#07100B",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 700 }}>
                      {s.device_name} {s.is_current ? "(Current)" : ""}
                    </div>
                    <div style={{ fontSize: "12px", color: "#A6B8AD" }}>
                      {s.key_algorithm} · Expires {new Date(s.expires_at).toLocaleString()}
                    </div>
                  </div>
                  {!s.is_current && (
                    <button
                      style={{ ...btnSecondary, borderColor: "#633", color: "#FF6B6B" }}
                      onClick={async () => {
                        await apiRequest(`/auth/sessions/${s.id}/revoke`, {
                          bearerToken: token,
                          body: {},
                        });
                        await loadAll();
                      }}
                    >
                      REVOKE
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === "devices" && (
          <div style={card}>
            <h2 style={{ marginTop: 0, fontSize: "18px" }}>Registered Devices</h2>
            <div style={{ display: "grid", gap: "10px" }}>
              {devices.map((d) => (
                <div
                  key={d.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: "12px",
                    borderRadius: "10px",
                    border: "1px solid #20372B",
                    background: "#07100B",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 700 }}>{d.device_name}</div>
                    <div style={{ fontSize: "12px", color: "#A6B8AD" }}>
                      {d.key_algorithm} · {d.device_status} · {d.id.slice(0, 8)}
                    </div>
                  </div>
                  {d.device_status === "active" && d.id !== identity.device_id && (
                    <button
                      style={{ ...btnSecondary, borderColor: "#633", color: "#FF6B6B" }}
                      onClick={async () => {
                        await apiRequest(`/auth/devices/${d.id}/revoke`, {
                          bearerToken: token,
                          body: {},
                        });
                        await loadAll();
                      }}
                    >
                      REVOKE DEVICE
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
