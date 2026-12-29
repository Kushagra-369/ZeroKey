import type { Request, Response } from "express";
import { db } from "../database/connection";
import multer from "multer";
import { randomBytes, createHash } from "node:crypto";
import { VoiceModel } from "../models/voice.model";
import {
  encryptVoiceEmbedding,
  decryptVoiceEmbedding
} from "../utils/voice-crypto";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 3 }
});

const voiceUpload = upload.array("files", 3);
const loginUpload = upload.single("file");

function validateWav(file: Express.Multer.File) {
  return (
    ["audio/wav", "audio/x-wav", "audio/wave", "application/octet-stream"]
      .includes(file.mimetype) &&
    file.originalname.toLowerCase().endsWith(".wav") &&
    file.size > 0 &&
    file.size <= 5 * 1024 * 1024
  );
}

async function getEmbedding(file: Express.Multer.File): Promise<number[]> {
  const serviceUrl = process.env.VOICE_SERVICE_URL;
  const serviceKey = process.env.VOICE_SERVICE_KEY;
  if (!serviceUrl || !serviceKey) throw new Error("Voice service is not configured");

  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(file.buffer)], { type: "audio/wav" }),
    file.originalname
  );

  const response = await fetch(`${serviceUrl}/v1/embedding`, {
    method: "POST",
    headers: { "X-Voice-Service-Key": serviceKey },
    body: form,
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) throw new Error("Voice processing failed");
  const data = await response.json() as { embedding?: number[]; model?: string };

  if (
    !Array.isArray(data.embedding) ||
    data.embedding.length !== 192 ||
    !data.embedding.every(Number.isFinite)
  ) throw new Error("Invalid voice embedding");

  return data.embedding;
}

function normalize(vector: number[]) {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || norm === 0) throw new Error("Invalid embedding");
  return vector.map(value => value / norm);
}

function cosine(a: number[], b: number[]) {
  if (a.length !== b.length || !a.length) return -1;
  const dot = a.reduce((sum, value, i) => sum + value * b[i], 0);
  return dot;
}

function error(res: Response, status: number, message: string) {
  return res.status(status).json({ success: false, message });
}

export class VoiceController {
  static enrollmentUpload = voiceUpload;
  static verificationUpload = loginUpload;

  static async enroll(req: Request, res: Response) {
    try {
      const userId = res.locals.auth?.userId;
      const files = req.files as Express.Multer.File[] | undefined;

      if (!userId) return error(res, 401, "Authentication required");
      if (!files || files.length !== 3) {
        return error(res, 400, "Exactly 3 WAV samples are required");
      }
      if (!files.every(validateWav)) {
        return error(res, 400, "Upload valid WAV files (maximum 5MB each)");
      }

      const embeddings = await Promise.all(files.map(getEmbedding));
      const average = embeddings[0].map((_, i) =>
        embeddings.reduce((sum, vector) => sum + vector[i], 0) / embeddings.length
      );
      const normalized = normalize(average);
      const encrypted = encryptVoiceEmbedding(normalized);

      await VoiceModel.saveCredential(userId, encrypted, "ECAPA-TDNN");

      return res.json({
        success: true,
        message: "Voice enrollment completed",
        samples: 3
      });
    } catch (err) {
      console.error("[VOICE ENROLL]", err);
      return error(res, 500, "Voice enrollment failed");
    }
  }

  static async createLoginChallenge(req: Request, res: Response) {
    try {
      const approvalId = String(req.params.approvalId);
      const approval = await db.query(
        `SELECT
           a.id,
           c.user_id,
           c.device_id AS requesting_device_id,
           a.approval_status AS status,
           c.purpose
         FROM device_approvals a
         INNER JOIN auth_challenges c ON c.id = a.challenge_id
         INNER JOIN devices target ON target.id = c.device_id
         INNER JOIN devices phone ON phone.id = a.approver_device_id
         INNER JOIN users u ON u.id = c.user_id
         WHERE a.id = $1
           AND a.approval_status = 'approved'
           AND c.purpose = 'login'
           AND c.device_verified_at IS NOT NULL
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
        [approvalId]
      );

      const row = approval.rows[0];
      if (!row || row.status !== "approved" || row.purpose !== "login") {
        return error(res, 403, "Approved login request not found");
      }

      const credential = await VoiceModel.getCredential(row.user_id);
      if (!credential || credential.status !== "active") {
        return error(res, 404, "Voice enrollment not found");
      }

      const words = [
        "silver", "river", "maple", "winter", "falcon", "copper",
        "forest", "velvet", "morning", "planet", "harbor", "crystal"
      ];
      const challengeText = Array.from({ length: 5 }, () =>
        words[randomBytes(2).readUInt16BE(0) % words.length]
      ).join(" ");

      const challengeHash = createHash("sha256").update(challengeText).digest();

      const challenge = await VoiceModel.createChallenge(
        row.user_id,
        row.requesting_device_id,
        approvalId,
        challengeText,
        challengeHash
      );

      return res.json({
        success: true,
        challenge: challenge.challenge_text,
        expiresAt: challenge.expires_at
      });
    } catch (err) {
      console.error("[VOICE CHALLENGE]", err);
      return error(res, 500, "Could not create voice challenge");
    }
  }

  static async verifyLogin(req: Request, res: Response) {
    try {
      const approvalId = String(req.params.approvalId);
      const file = req.file;

      if (!file || !validateWav(file)) {
        return error(res, 400, "Upload one valid WAV file");
      }

      const challenge = await VoiceModel.getChallenge(approvalId);
      if (!challenge) return error(res, 400, "Challenge invalid, expired or already used");

      const credential = await VoiceModel.getCredential(challenge.user_id);
      if (!credential || credential.status !== "active") {
        await VoiceModel.finishChallenge(challenge.id, "failed", null);
        return error(res, 403, "Voice credential unavailable");
      }

      const submitted = normalize(await getEmbedding(file));
      const stored = decryptVoiceEmbedding(
        credential.encrypted_embedding,
        credential.encryption_nonce,
        credential.encryption_tag
      );
      const score = cosine(submitted, normalize(stored));

      const configuredThreshold = Number(process.env.VOICE_SIMILARITY_THRESHOLD ?? "0.65");
      const threshold = Number.isFinite(configuredThreshold)
        ? Math.max(-1, Math.min(1, configuredThreshold))
        : 0.65;

      const matched = score >= threshold;
      await VoiceModel.finishChallenge(
        challenge.id,
        matched ? "verified" : "failed",
        score
      );

      if (!matched) return error(res, 401, "Voice verification failed");

      return res.json({
        success: true,
        verified: true,
        message: "Voice verification passed"
      });
    } catch (err) {
      console.error("[VOICE VERIFY]", err);
      return error(res, 500, "Voice verification failed");
    }
  }
}
