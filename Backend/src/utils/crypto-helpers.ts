import { createPublicKey, verify, type KeyObject } from "crypto";

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUUID(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

export function decodeBase64Url(
  value: unknown,
  minLength = 1,
  maxLength = 4096
): Buffer | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }
  const buf = Buffer.from(value, "base64url");
  if (
    buf.length < minLength ||
    buf.length > maxLength ||
    buf.toString("base64url") !== value
  ) {
    return null;
  }
  return buf;
}

export function parseEd25519PublicKey(value: string): KeyObject {
  if (value.includes("BEGIN PUBLIC KEY")) {
    const key = createPublicKey(value);
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("Expected Ed25519 public key");
    }
    return key;
  }

  const raw = Buffer.from(value, "base64");
  if (raw.length !== 32 || raw.toString("base64") !== value) {
    throw new Error("Unsupported Ed25519 public key format");
  }
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  return createPublicKey({
    key: Buffer.concat([prefix, raw]),
    format: "der",
    type: "spki",
  });
}

export function verifyEd25519Signature(
  publicKeyStr: string,
  message: string,
  signatureBase64Url: unknown
): boolean {
  const sig = decodeBase64Url(signatureBase64Url, 64, 64);
  if (!sig) return false;
  try {
    const pub = parseEd25519PublicKey(publicKeyStr);
    return verify(null, Buffer.from(message, "utf8"), pub, sig);
  } catch {
    return false;
  }
}

export function isFreshTimestamp(ts: unknown, maxSkewMs = 120_000): boolean {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return false;
  return Math.abs(Date.now() - ts) <= maxSkewMs;
}
