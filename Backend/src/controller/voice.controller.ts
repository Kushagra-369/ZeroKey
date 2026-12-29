import type { Request, Response } from "express";
import multer from "multer";
import { randomBytes, createHash } from "node:crypto";
import { db } from "../database/connection";
import { VoiceModel } from "../models/voice.model";
import { isValidUUID } from "../utils/crypto-helpers";
import {
  encryptVoiceEmbedding,
  decryptVoiceEmbedding,
} from "../utils/voice-crypto";
import { decryptJson, encryptJson } from "../utils/aead-crypto";
import { getActiveKeyVersion } from "../utils/key-registry";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 3 },
});

const voiceUpload = upload.array("files", 3);
const loginUpload = upload.single("file");

function validateWav(file: Express.Multer.File) {
  return (
    ["audio/wav", "audio/x-wav", "audio/wave", "application/octet-stream"].includes(
      file.mimetype
    ) &&
    file.originalname.toLowerCase().endsWith(".wav") &&
    file.size > 44 &&
    file.size <= 5 * 1024 * 1024
  );
}

class VoiceServiceError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function callVoiceEmbedding(file: Express.Multer.File): Promise<number[]> {
  const serviceUrl = process.env.VOICE_SERVICE_URL;
  const serviceKey = process.env.VOICE_SERVICE_KEY;
  if (!serviceUrl || !serviceKey) {
    throw new VoiceServiceError(503, "Voice service is not configured.");
  }

  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(file.buffer)], { type: "audio/wav" }),
    file.originalname
  );

  let response: globalThis.Response;
  try {
    response = await fetch(`${serviceUrl}/v1/embedding`, {
      method: "POST",
      headers: { "X-Voice-Service-Key": serviceKey },
      body: form,
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new VoiceServiceError(
      503,
      "Voice processing service is unreachable. Ensure VoiceService is running."
    );
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { detail?: string };
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw new VoiceServiceError(status, body.detail || "Voice processing failed.");
  }

  const data = (await response.json()) as { embedding?: number[]; model?: string };
  if (
    !Array.isArray(data.embedding) ||
    data.embedding.length !== 192 ||
    !data.embedding.every(Number.isFinite)
  ) {
    throw new VoiceServiceError(502, "Voice service returned an invalid embedding.");
  }

  return data.embedding;
}

async function callVoicePhraseCheck(
  file: Express.Multer.File,
  expectedPhrase: string
): Promise<{ status: "verified" | "failed" | "not_configured" | "skipped_unavailable"; transcript: string | null }> {
  const serviceUrl = process.env.VOICE_SERVICE_URL;
  const serviceKey = process.env.VOICE_SERVICE_KEY;
  if (!serviceUrl || !serviceKey) return { status: "not_configured", transcript: null };

  try {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(file.buffer)], { type: "audio/wav" }),
      file.originalname
    );
    form.append("expected_phrase", expectedPhrase);

    const response = await fetch(`${serviceUrl}/v1/verify-phrase`, {
      method: "POST",
      headers: { "X-Voice-Service-Key": serviceKey },
      body: form,
      signal: AbortSignal.timeout(30000),
    });

    if (response.status === 404 || response.status === 501) {
      return { status: "skipped_unavailable", transcript: null };
    }
    if (!response.ok) return { status: "skipped_unavailable", transcript: null };

    const data = (await response.json()) as {
      asr_available?: boolean;
      matched?: boolean;
      transcript?: string;
    };
    if (!data.asr_available) {
      return { status: "skipped_unavailable", transcript: null };
    }
    return {
      status: data.matched ? "verified" : "failed",
      transcript: typeof data.transcript === "string" ? data.transcript.slice(0, 200) : null,
    };
  } catch {
    return { status: "skipped_unavailable", transcript: null };
  }
}

async function callVoiceAntispoof(
  file: Express.Multer.File
): Promise<{ status: "verified" | "failed" | "not_configured" | "skipped_unavailable"; genuineScore: number | null }> {
  const serviceUrl = process.env.VOICE_SERVICE_URL;
  const serviceKey = process.env.VOICE_SERVICE_KEY;
  if (!serviceUrl || !serviceKey) return { status: "not_configured", genuineScore: null };

  try {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(file.buffer)], { type: "audio/wav" }),
      file.originalname
    );
    const response = await fetch(`${serviceUrl}/v1/antispoof`, {
      method: "POST",
      headers: { "X-Voice-Service-Key": serviceKey },
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) return { status: "skipped_unavailable", genuineScore: null };

    const data = (await response.json()) as {
      antispoof_available?: boolean;
      passed?: boolean;
      genuine_score?: number;
    };
    if (!data.antispoof_available) {
      return { status: "skipped_unavailable", genuineScore: null };
    }
    return {
      status: data.passed ? "verified" : "failed",
      genuineScore: typeof data.genuine_score === "number" ? data.genuine_score : null,
    };
  } catch {
    return { status: "skipped_unavailable", genuineScore: null };
  }
}

function normalize(vector: number[]) {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || norm === 0) {
    throw new VoiceServiceError(400, "Invalid audio embedding norm.");
  }
  return vector.map((value) => value / norm);
}

function cosine(a: number[], b: number[]) {
  if (a.length !== b.length || !a.length) return -1;
  return a.reduce((sum, value, i) => sum + value * b[i], 0);
}

function error(res: Response, status: number, message: string) {
  return res.status(status).json({ success: false, message });
}

export class VoiceController {
  static enrollmentUpload = voiceUpload;
  static verificationUpload = loginUpload;

  /**
   * Accepts EITHER authenticated Bearer session OR valid enrollment_flow token (X-Flow-Token).
   * Preserves VOICE_ENCRYPTION_KEY (v1) via voice-crypto.ts while supporting future key versions.
   */
  static async enroll(req: Request, res: Response) {
    try {
      const userId: string | undefined =
        res.locals.auth?.userId ?? res.locals.flowAuth?.userId;
      const files = req.files as Express.Multer.File[] | undefined;

      if (!userId) return error(res, 401, "Authentication or enrollment flow token required.");
      if (!files || files.length !== 3) {
        return error(res, 400, "Exactly 3 WAV samples are required (3–15 seconds each, 16 kHz mono).");
      }
      if (!files.every(validateWav)) {
        return error(res, 400, "Upload valid WAV files (maximum 5MB each).");
      }

      const embeddings = await Promise.all(files.map(callVoiceEmbedding));
      const average = embeddings[0].map(
        (_, i) => embeddings.reduce((sum, vector) => sum + vector[i], 0) / embeddings.length
      );
      const normalized = normalize(average);
      const activeVer = getActiveKeyVersion("voice");

      if (activeVer === "v1") {
        const encrypted = encryptVoiceEmbedding(normalized);
        await VoiceModel.saveCredential(userId, encrypted, "ECAPA-TDNN", "v1");
      } else {
        const blob = encryptJson("voice", normalized, activeVer);
        await VoiceModel.saveCredential(
          userId,
          { encryptedEmbedding: blob.ciphertext, nonce: blob.nonce, tag: blob.tag },
          "ECAPA-TDNN",
          blob.keyVersion
        );
      }

      return res.json({
        success: true,
        message: "Voice enrollment completed.",
        data: { enrolled: true, samples: 3, model: "ECAPA-TDNN", key_version: activeVer },
      });
    } catch (err) {
      if (err instanceof VoiceServiceError) {
        return error(res, err.status, err.message);
      }
      console.error("[VOICE ENROLL]", err);
      return error(res, 500, "Voice enrollment failed.");
    }
  }

  /**
   * Requires valid login_flow token (X-Flow-Token) bound to the exact approvalId.
   */
  static async createLoginChallenge(req: Request, res: Response) {
    try {
      const approvalId = String(req.params.approvalId ?? "");
      if (!isValidUUID(approvalId)) return error(res, 400, "Invalid approval ID.");

      const flow = res.locals.flowAuth;
      if (!flow || flow.purpose !== "login_flow" || flow.approvalId !== approvalId) {
        return error(res, 403, "Login flow token does not match this approval.");
      }

      const approval = await db.query(
        `SELECT a.id, c.user_id, c.device_id AS requesting_device_id,
                a.approval_status AS status, c.purpose
         FROM device_approvals a
         INNER JOIN auth_challenges c ON c.id = a.challenge_id
         INNER JOIN devices target ON target.id = c.device_id
         INNER JOIN devices phone ON phone.id = a.approver_device_id
         INNER JOIN users u ON u.id = c.user_id
         WHERE a.id = $1
           AND c.user_id = $2
           AND c.device_id = $3
           AND a.approval_status = 'approved'
           AND c.purpose = 'login'
           AND c.device_verified_at IS NOT NULL
           AND c.layer2_verified_at IS NOT NULL
           AND c.consumed_at IS NULL
           AND c.expires_at > NOW()
           AND target.user_id = u.id
           AND phone.user_id = u.id
           AND target.device_status = 'active'
           AND phone.device_status = 'active'
           AND target.key_algorithm = 'Ed25519'
           AND phone.key_algorithm = 'ECDSA-P256'
           AND u.status = 'active'
         LIMIT 1`,
        [approvalId, flow.userId, flow.deviceId]
      );

      const row = approval.rows[0];
      if (!row) {
        return error(res, 403, "Approved login request (Layers 1–3) not found or expired.");
      }

      const existingVerified = await VoiceModel.getVerifiedChallenge(approvalId);
      if (existingVerified) {
        return res.json({
          success: true,
          already_verified: true,
          challenge: null,
          message: "Voice already verified for this login.",
        });
      }

      const credential = await VoiceModel.getCredential(row.user_id);
      if (!credential || credential.status !== "active") {
        return error(res, 404, "Voice enrollment not found for this account.");
      }

      const words = [
        "silver", "river", "maple", "winter", "falcon", "copper",
        "forest", "velvet", "morning", "planet", "harbor", "crystal",
      ];
      const challengeText = Array.from({ length: 5 }, () =>
        words[randomBytes(2).readUInt16BE(0) % words.length]
      ).join(" ");
      const challengeHash = createHash("sha256").update(challengeText).digest();

      const challenge = await VoiceModel.createOrRefreshChallenge(
        row.user_id,
        row.requesting_device_id,
        approvalId,
        challengeText,
        challengeHash
      );

      if (!challenge) {
        return error(res, 409, "Voice challenge already verified for this login.");
      }

      return res.json({
        success: true,
        challenge: challenge.challenge_text,
        expiresAt: challenge.expires_at,
        attempt: challenge.attempt_count,
        note: "Speak the displayed phrase clearly (3–15 seconds, 16 kHz mono WAV).",
      });
    } catch (err) {
      console.error("[VOICE CHALLENGE]", err);
      return error(res, 500, "Could not create voice challenge.");
    }
  }

  static async verifyLogin(req: Request, res: Response) {
    try {
      const approvalId = String(req.params.approvalId ?? "");
      if (!isValidUUID(approvalId)) return error(res, 400, "Invalid approval ID.");

      const flow = res.locals.flowAuth;
      if (!flow || flow.purpose !== "login_flow" || flow.approvalId !== approvalId) {
        return error(res, 403, "Login flow token does not match this approval.");
      }

      const file = req.file;
      if (!file || !validateWav(file)) {
        return error(res, 400, "Upload one valid WAV file (maximum 5MB).");
      }

      const challenge = await VoiceModel.getChallenge(approvalId);
      if (!challenge || challenge.user_id !== flow.userId || challenge.device_id !== flow.deviceId) {
        return error(res, 400, "Voice challenge invalid, expired, or already used. Request a new challenge.");
      }

      const credential = await VoiceModel.getCredential(challenge.user_id);
      if (!credential || credential.status !== "active") {
        await VoiceModel.finishChallenge(challenge.id, "failed", null);
        return error(res, 403, "Voice credential unavailable.");
      }

      const submitted = normalize(await callVoiceEmbedding(file));
      const keyVer: string = credential.encryption_key_version || "v1";
      const stored =
        keyVer === "v1"
          ? decryptVoiceEmbedding(
              credential.encrypted_embedding,
              credential.encryption_nonce,
              credential.encryption_tag
            )
          : decryptJson<number[]>(
              "voice",
              credential.encrypted_embedding,
              credential.encryption_nonce,
              credential.encryption_tag,
              keyVer
            );

      const score = cosine(submitted, normalize(stored));
      const configuredThreshold = Number(process.env.VOICE_SIMILARITY_THRESHOLD ?? "0.65");
      const threshold = Number.isFinite(configuredThreshold)
        ? Math.max(-1, Math.min(1, configuredThreshold))
        : 0.65;

      // Optional genuine ASR phrase check & AASIST anti-spoofing check (honest status reporting)
      const [phraseCheck, antispoofCheck] = await Promise.all([
        callVoicePhraseCheck(file, challenge.challenge_text),
        callVoiceAntispoof(file),
      ]);

      const requireAsr = process.env.VOICE_REQUIRE_ASR === "true";
      const requireAntispoof = process.env.VOICE_REQUIRE_ANTISPOOF === "true";

      const asrPassed =
        phraseCheck.status === "verified" ||
        (!requireAsr && phraseCheck.status !== "failed");
      const antispoofPassed =
        antispoofCheck.status === "verified" ||
        (!requireAntispoof && antispoofCheck.status !== "failed");

      const matched = score >= threshold && asrPassed && antispoofPassed;

      const updated = await VoiceModel.finishChallenge(
        challenge.id,
        matched ? "verified" : "failed",
        score,
        {
          asrStatus: phraseCheck.status,
          antispoofStatus: antispoofCheck.status,
          transcriptPreview: phraseCheck.transcript,
        }
      );

      if (!updated) {
        return error(res, 409, "Voice challenge already processed. Request a new challenge.");
      }

      if (!matched) {
        const reason =
          score < threshold
            ? "Speaker similarity below threshold."
            : !asrPassed
              ? phraseCheck.status === "failed"
                ? "Spoken phrase did not match the challenge."
                : "ASR phrase verification is required but unavailable."
              : antispoofCheck.status === "failed"
                ? "Audio failed anti-spoofing check."
                : "Anti-spoofing verification is required but unavailable.";

        return res.status(401).json({
          success: false,
          verified: false,
          message: `Voice verification failed: ${reason}`,
          data: {
            score: Number(score.toFixed(4)),
            threshold,
            asr_status: phraseCheck.status,
            antispoof_status: antispoofCheck.status,
            voice_liveness_verified: antispoofCheck.status === "verified",
          },
        });
      }

      return res.json({
        success: true,
        verified: true,
        message: "Voice verification passed.",
        data: {
          verified: true,
          score: Number(score.toFixed(4)),
          threshold,
          asr_status: phraseCheck.status,
          antispoof_status: antispoofCheck.status,
          voice_liveness_verified: antispoofCheck.status === "verified",
          next_layer: 5,
        },
      });
    } catch (err) {
      if (err instanceof VoiceServiceError) {
        return error(res, err.status, err.message);
      }
      console.error("[VOICE VERIFY]", err);
      return error(res, 500, "Voice verification failed.");
    }
  }
}
