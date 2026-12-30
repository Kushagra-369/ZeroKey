import { createHmac, randomBytes, timingSafeEqual } from "crypto";

export const TOTP_DEFAULT_DIGITS = 6;
export const TOTP_DEFAULT_PERIOD = 30;
export const TOTP_DEFAULT_ALGORITHM = "SHA1" as const;
export const TOTP_SECRET_BYTES = 20; // 160-bit secret per RFC 4226 / RFC 6238
export const TOTP_DEFAULT_WINDOW = 1; // ±1 step (allows minor clock skew)

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const CODE_REGEX = /^\d{6}$/;

export function encodeBase32(data: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";

  for (let i = 0; i < data.length; i++) {
    value = (value << 8) | data[i];
    bits += 8;

    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

export function decodeBase32(input: string): Buffer {
  const cleaned = input.replace(/=+$/g, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) {
      throw new Error("Invalid Base32 character in TOTP secret.");
    }
    value = (value << 5) | idx;
    bits += 5;

    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

export function generateTotpSecret(byteLength = TOTP_SECRET_BYTES): {
  raw: Buffer;
  base32: string;
} {
  if (byteLength < 20) {
    throw new Error("TOTP secret must be at least 20 bytes (160 bits).");
  }
  const raw = randomBytes(byteLength);
  return { raw, base32: encodeBase32(raw) };
}

export function getTimeStep(
  timestampMs = Date.now(),
  periodSeconds = TOTP_DEFAULT_PERIOD
): bigint {
  return BigInt(Math.floor(timestampMs / 1000 / periodSeconds));
}

export function generateTotpCodeForStep(
  secret: Buffer,
  step: bigint,
  digits = TOTP_DEFAULT_DIGITS
): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(step, 0);

  const hmac = createHmac("sha1", secret).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;

  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const otp = binary % 10 ** digits;
  return otp.toString().padStart(digits, "0");
}

export function generateTotpCode(
  secret: Buffer,
  options?: {
    timestampMs?: number;
    periodSeconds?: number;
    digits?: number;
  }
): string {
  const period = options?.periodSeconds ?? TOTP_DEFAULT_PERIOD;
  const digits = options?.digits ?? TOTP_DEFAULT_DIGITS;
  const step = getTimeStep(options?.timestampMs ?? Date.now(), period);
  return generateTotpCodeForStep(secret, step, digits);
}

export interface TotpVerifyResult {
  valid: boolean;
  replayed: boolean;
  matchedStep: bigint | null;
}

/**
 * Constant-time RFC 6238 verification with optional replay detection.
 * Rejects any matched step <= lastUsedStep.
 */
export function verifyTotpCode(
  secret: Buffer,
  submittedCode: string,
  options?: {
    timestampMs?: number;
    periodSeconds?: number;
    digits?: number;
    window?: number;
    lastUsedStep?: bigint | string | null;
  }
): TotpVerifyResult {
  if (typeof submittedCode !== "string" || !CODE_REGEX.test(submittedCode)) {
    return { valid: false, replayed: false, matchedStep: null };
  }

  const period = options?.periodSeconds ?? TOTP_DEFAULT_PERIOD;
  const digits = options?.digits ?? TOTP_DEFAULT_DIGITS;
  const window = options?.window ?? TOTP_DEFAULT_WINDOW;
  const currentStep = getTimeStep(options?.timestampMs ?? Date.now(), period);
  const lastUsedStep =
    options?.lastUsedStep !== null && options?.lastUsedStep !== undefined
      ? BigInt(options.lastUsedStep)
      : null;

  const submittedBuf = Buffer.from(submittedCode, "ascii");
  let matchedStep: bigint | null = null;

  for (let delta = -window; delta <= window; delta++) {
    const candidateStep = currentStep + BigInt(delta);
    if (candidateStep < 0n) continue;

    const expectedBuf = Buffer.from(
      generateTotpCodeForStep(secret, candidateStep, digits),
      "ascii"
    );

    if (
      expectedBuf.length === submittedBuf.length &&
      timingSafeEqual(expectedBuf, submittedBuf)
    ) {
      // Prefer the newest matching step if a collision somehow occurred
      if (matchedStep === null || candidateStep > matchedStep) {
        matchedStep = candidateStep;
      }
    }
  }

  if (matchedStep === null) {
    return { valid: false, replayed: false, matchedStep: null };
  }

  if (lastUsedStep !== null && matchedStep <= lastUsedStep) {
    return { valid: false, replayed: true, matchedStep };
  }

  return { valid: true, replayed: false, matchedStep };
}

/**
 * Builds a standard RFC 6238 otpauth://totp/ provisioning URI.
 * Optional zk_* query parameters carry ZeroKey's one-time enrollment
 * confirmation endpoint and token so the internal mobile Authenticator can
 * verify its first code back to the backend (ignored by external parsers).
 */
export function buildOtpAuthUri(params: {
  issuer: string;
  accountLabel: string;
  secretBase32: string;
  algorithm?: "SHA1";
  digits?: number;
  period?: number;
  zkEnrollmentId?: string;
  zkApiUrl?: string;
  zkSetupToken?: string;
  zkUserId?: string;
}): string {
  const issuer = params.issuer.trim();
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(params.accountLabel.trim())}`;
  const query = new URLSearchParams({
    secret: params.secretBase32,
    issuer,
    algorithm: params.algorithm ?? TOTP_DEFAULT_ALGORITHM,
    digits: String(params.digits ?? TOTP_DEFAULT_DIGITS),
    period: String(params.period ?? TOTP_DEFAULT_PERIOD),
  });

  if (params.zkEnrollmentId) query.set("zk_id", params.zkEnrollmentId);
  if (params.zkApiUrl) query.set("zk_api", params.zkApiUrl);
  if (params.zkSetupToken) query.set("zk_token", params.zkSetupToken);
  if (params.zkUserId) query.set("zk_uid", params.zkUserId);

  return `otpauth://totp/${label}?${query.toString()}`;
}
