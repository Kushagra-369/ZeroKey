import type { Request, Response } from "express";
import { randomBytes,createHash } from "crypto";
import {
  Layer5Model,
  LAYER5_COMPONENTS,
  isLayer5Component,
  type Layer5Component,
} from "../models/layer5.model";
import { encryptJson, decryptJson } from "../utils/aead-crypto";
import { isValidUUID } from "../utils/crypto-helpers";
import { db } from "../database/connection";
import { isTotpLayer4 } from "../utils/layer4-config";
const EXPERIMENTAL_DISCLAIMER =
  "EXPERIMENTAL RGB-WEBCAM / BEHAVIORAL SIGNAL ONLY. Not true NIR palm-vein or dedicated iris biometrics. Subject to false acceptance, false rejection, replay, spoofing, lighting, and pose limitations.";

const MODALITY_LABELS: Record<Layer5Component, string> = {
  left_palm: "experimental_rgb_left_palm",
  right_palm: "experimental_rgb_right_palm",
  both_eyes_iris: "experimental_rgb_eye_region",
  normal_signature: "experimental_behavioral_signature",
};

const THRESHOLDS: Record<Layer5Component, number> = {
  left_palm: 0.78,
  right_palm: 0.78,
  both_eyes_iris: 0.78,
  normal_signature: 0.74,
};

const PROMPTS: Record<Layer5Component, string[]> = {
  left_palm: [
    "Hold your LEFT palm centered and flat inside the frame.",
    "Present your LEFT palm slightly angled toward the light, fingers together.",
  ],
  right_palm: [
    "Hold your RIGHT palm centered and flat inside the frame.",
    "Present your RIGHT palm slightly angled toward the light, fingers together.",
  ],
  both_eyes_iris: [
    "Look straight at the camera with BOTH eyes open and steady.",
    "Center both eyes in the guide oval and hold still for capture.",
  ],
  normal_signature: [
    "Draw your normal handwritten signature naturally inside the canvas.",
  ],
};

function isValidVector(vec: unknown, minLen: number, maxLen: number): vec is number[] {
  if (!Array.isArray(vec) || vec.length < minLen || vec.length > maxLen) return false;
  if (!vec.every((v) => typeof v === "number" && Number.isFinite(v))) return false;
  const mean = vec.reduce((s, v) => s + v, 0) / vec.length;
  const variance = vec.reduce((s, v) => s + (v - mean) ** 2, 0) / vec.length;
  // Reject blank/constant/all-zero spoof vectors
  return variance > 1e-6;
}

function normalize(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (!Number.isFinite(norm) || norm === 0) throw new Error("Zero-norm feature vector");
  return vec.map((v) => v / norm);
}

function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return -1;
  const na = normalize(a);
  const nb = normalize(b);
  return na.reduce((s, v, i) => s + v * nb[i], 0);
}

interface StoredBiometricTemplate {
  vector: number[];
}

interface StoredSignatureTemplate {
  vector: number[];
  strokeCount: number;
}

export class Layer5Controller {
  static async enroll(req: Request, res: Response) {
    try {
      const componentParam = req.params.component;
      if (!isLayer5Component(componentParam)) {
        return res.status(400).json({ success: false, message: "Invalid Layer 5 component." });
      }
      const userId: string | undefined =
        res.locals.auth?.userId ?? res.locals.flowAuth?.userId;
      if (!userId) {
        return res.status(401).json({ success: false, message: "Authentication or enrollment flow token required." });
      }

      const { samples, stroke_count } = req.body ?? {};
      let payloadToStore: StoredBiometricTemplate | StoredSignatureTemplate;
      let sampleCount = 1;

      if (componentParam === "normal_signature") {
        if (!Array.isArray(samples) || samples.length < 2 || samples.length > 5) {
          return res.status(400).json({
            success: false,
            message: "Normal signature enrollment requires 2–5 signature samples.",
          });
        }
        for (const s of samples) {
          if (!isValidVector(s, 32, 512)) {
            return res.status(400).json({
              success: false,
              message: "Invalid or blank signature feature vector.",
            });
          }
        }
        const len = (samples[0] as number[]).length;
        if (!samples.every((s: number[]) => s.length === len)) {
          return res.status(400).json({ success: false, message: "Signature sample dimensions mismatch." });
        }
        const avg = Array.from({ length: len }, (_, i) =>
          (samples as number[][]).reduce((acc, s) => acc + s[i], 0) / samples.length
        );
        const sc = Number.isInteger(stroke_count) && stroke_count > 0 ? stroke_count : 1;
        payloadToStore = { vector: avg, strokeCount: sc };
        sampleCount = samples.length;
      } else {
        // left_palm, right_palm, both_eyes_iris (experimental RGB webcam)
        if (!Array.isArray(samples) || samples.length < 3 || samples.length > 5) {
          return res.status(400).json({
            success: false,
            message: `${componentParam} requires 3–5 captured RGB webcam samples.`,
          });
        }
        for (const s of samples) {
          if (!isValidVector(s, 32, 512)) {
            return res.status(400).json({
              success: false,
              message: "Captured frame descriptor is empty or too uniform (check lighting/framing).",
            });
          }
        }
        const len = (samples[0] as number[]).length;
        if (!samples.every((s: number[]) => s.length === len)) {
          return res.status(400).json({ success: false, message: "Sample dimensions mismatch." });
        }
        const avg = Array.from({ length: len }, (_, i) =>
          (samples as number[][]).reduce((acc, s) => acc + s[i], 0) / samples.length
        );
        payloadToStore = { vector: avg };
        sampleCount = samples.length;
      }

      const encrypted = encryptJson("layer5", payloadToStore);
      await Layer5Model.saveCredential({
        userId,
        component: componentParam,
        encryptedTemplate: encrypted.ciphertext,
        nonce: encrypted.nonce,
        tag: encrypted.tag,
        keyVersion: encrypted.keyVersion,
        modalityType: MODALITY_LABELS[componentParam],
        sampleCount,
      });

      const progress = await Layer5Model.getEnrollmentMap(userId);
      const allComplete = LAYER5_COMPONENTS.every((c) => progress[c]);

      return res.status(200).json({
        success: true,
        message: `Layer 5 component '${componentParam}' enrolled.`,
        data: {
          component: componentParam,
          enrolled: true,
          is_experimental: true,
          validation_status: "unvalidated",
          disclaimer: EXPERIMENTAL_DISCLAIMER,
          progress,
          all_complete: allComplete,
        },
      });
    } catch (error) {
      console.error("[LAYER5 ENROLL]", error);
      return res.status(500).json({ success: false, message: "Layer 5 enrollment failed." });
    }
  }

  static async createLoginChallenge(req: Request, res: Response) {
    try {
      const approvalId = String(req.params.approvalId ?? "");
      const componentParam = req.params.component;
      if (!isValidUUID(approvalId) || !isLayer5Component(componentParam)) {
        return res.status(400).json({ success: false, message: "Invalid approval ID or Layer 5 component." });
      }

      const flow = res.locals.flowAuth;
      if (!flow || flow.purpose !== "login_flow" || flow.approvalId !== approvalId) {
        return res.status(403).json({ success: false, message: "Login flow token does not match this approval." });
      }

      // Ensure Layer 4 (TOTP or legacy voice per LAYER4_METHOD) already passed for this approval
      if (isTotpLayer4()) {
        const totpCheck = await db.query(
          `SELECT id FROM totp_login_verifications
           WHERE approval_id = $1 AND user_id = $2 AND device_id = $3
             AND status = 'verified' AND verified_at IS NOT NULL
           LIMIT 1`,
          [approvalId, flow.userId, flow.deviceId]
        );
        if (totpCheck.rows.length === 0) {
          return res.status(409).json({
            success: false,
            message: "Complete Layer 4 TOTP verification before Layer 5.",
          });
        }
      } else {
        const voiceCheck = await db.query(
          `SELECT id FROM voice_login_challenges
           WHERE approval_id = $1 AND user_id = $2 AND device_id = $3
             AND status = 'verified' AND verified_at IS NOT NULL
           LIMIT 1`,
          [approvalId, flow.userId, flow.deviceId]
        );
        if (voiceCheck.rows.length === 0) {
          return res.status(409).json({
            success: false,
            message: "Complete Layer 4 voice verification before Layer 5.",
          });
        }
      }

      const cred = await Layer5Model.getCredential(flow.userId, componentParam);
      if (!cred) {
        return res.status(404).json({
          success: false,
          message: `Layer 5 component '${componentParam}' is not enrolled for this account.`,
        });
      }

      const promptList = PROMPTS[componentParam];
      const prompt = promptList[randomBytes(1)[0] % promptList.length];
      const nonce = randomBytes(16).toString("base64url");
      const challengeHash = createHash("sha256").update(`${approvalId}:${componentParam}:${nonce}`).digest();

      const row = await Layer5Model.createOrRefreshChallenge({
        userId: flow.userId,
        deviceId: flow.deviceId,
        approvalId,
        component: componentParam,
        challengeHash,
        challengePrompt: prompt,
      });

      const progress = await Layer5Model.getLoginVerificationMap(approvalId);
      if (!row) {
        return res.json({
          success: true,
          already_verified: true,
          data: { component: componentParam, status: "verified", progress },
        });
      }

      return res.json({
        success: true,
        data: {
          component: componentParam,
          prompt: row.challenge_prompt,
          expires_at: row.expires_at,
          attempt: row.attempt_count,
          is_experimental: true,
          disclaimer: EXPERIMENTAL_DISCLAIMER,
          progress,
        },
      });
    } catch (error) {
      console.error("[LAYER5 CHALLENGE]", error);
      return res.status(500).json({ success: false, message: "Could not create Layer 5 challenge." });
    }
  }

  static async verifyLogin(req: Request, res: Response) {
    try {
      const approvalId = String(req.params.approvalId ?? "");
      const componentParam = req.params.component;
      if (!isValidUUID(approvalId) || !isLayer5Component(componentParam)) {
        return res.status(400).json({ success: false, message: "Invalid approval ID or Layer 5 component." });
      }

      const flow = res.locals.flowAuth;
      if (!flow || flow.purpose !== "login_flow" || flow.approvalId !== approvalId) {
        return res.status(403).json({ success: false, message: "Login flow token does not match this approval." });
      }

      const pending = await Layer5Model.getPendingChallenge(approvalId, componentParam);
      if (!pending || pending.user_id !== flow.userId || pending.device_id !== flow.deviceId) {
        return res.status(400).json({
          success: false,
          message: "Layer 5 challenge invalid, expired, or already processed.",
        });
      }

      const cred = await Layer5Model.getCredential(flow.userId, componentParam);
      if (!cred) {
        await Layer5Model.finishChallenge(pending.id, "failed", 0, THRESHOLDS[componentParam]);
        return res.status(404).json({ success: false, message: "Layer 5 credential not found." });
      }

      const threshold = THRESHOLDS[componentParam];
      let score = 0;
      let matched = false;

      if (componentParam === "normal_signature") {
        const stored = decryptJson<StoredSignatureTemplate>(
          "layer5",
          cred.encrypted_template,
          cred.encryption_nonce,
          cred.encryption_tag,
          cred.encryption_key_version
        );
        const { vector, stroke_count } = req.body ?? {};
        if (!isValidVector(vector, 32, 512) || vector.length !== stored.vector.length) {
          return res.status(400).json({ success: false, message: "Invalid signature submission." });
        }
        const strokeOk =
          Number.isInteger(stroke_count) &&
          Math.abs(stroke_count - stored.strokeCount) <= 1;
        score = cosine(vector, stored.vector);
        matched = strokeOk && score >= threshold;
      } else {
        const stored = decryptJson<StoredBiometricTemplate>(
          "layer5",
          cred.encrypted_template,
          cred.encryption_nonce,
          cred.encryption_tag,
          cred.encryption_key_version
        );
        const { vector } = req.body ?? {};
        if (!isValidVector(vector, 32, 512) || vector.length !== stored.vector.length) {
          return res.status(400).json({ success: false, message: "Invalid capture descriptor." });
        }
        score = cosine(vector, stored.vector);
        matched = score >= threshold;
      }

      const updated = await Layer5Model.finishChallenge(
        pending.id,
        matched ? "verified" : "failed",
        score,
        threshold
      );
      if (!updated) {
        return res.status(409).json({ success: false, message: "Challenge already processed." });
      }

      const progress = await Layer5Model.getLoginVerificationMap(approvalId);
      const allVerified = LAYER5_COMPONENTS.every((c) => progress[c] === "verified");

      if (!matched) {
        return res.status(401).json({
          success: false,
          verified: false,
          message: `Layer 5 '${componentParam}' verification failed.`,
          data: {
            component: componentParam,
            score: Number(score.toFixed(4)),
            threshold,
            is_experimental: true,
            progress,
            all_verified: allVerified,
          },
        });
      }

      return res.json({
        success: true,
        verified: true,
        message: `Layer 5 '${componentParam}' verified.`,
        data: {
          component: componentParam,
          score: Number(score.toFixed(4)),
          threshold,
          is_experimental: true,
          disclaimer: EXPERIMENTAL_DISCLAIMER,
          progress,
          all_verified: allVerified,
        },
      });
    } catch (error) {
      console.error("[LAYER5 VERIFY]", error);
      return res.status(500).json({ success: false, message: "Layer 5 verification failed." });
    }
  }
}
