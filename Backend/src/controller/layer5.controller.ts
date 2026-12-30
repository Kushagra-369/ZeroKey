import type { Request, Response } from "express";
import { randomBytes, timingSafeEqual } from "crypto";
import { db } from "../database/connection";
import { AuthEventModel } from "../models/auth-event.model";
import {
  LAYER5_ALGORITHMS,
  LAYER5_CHALLENGE_TTL_SECONDS,
  LAYER5_COMPONENTS,
  LAYER5_MAX_ATTEMPTS,
  Layer5Model,
  buildLayer5Aad,
  hashLayer5LoginChallenge,
  isLayer5Component,
  isLegacyLayer5Component,
  type Layer5Component,
} from "../models/layer5.model";
import { decryptJson, encryptJson } from "../utils/aead-crypto";
import { decodeBase64Url, isValidUUID } from "../utils/crypto-helpers";
import { isTotpLayer4 } from "../utils/layer4-config";

const CHALLENGE_REGEX = /^[A-Za-z0-9_-]{43}$/;
const SERVICE_TIMEOUT_MS = 20_000;

const MODALITY_LABELS: Record<Layer5Component, string> = {
  left_eye: "iris_ocular_rgb_daugman_loggabor",
  right_eye: "iris_ocular_rgb_daugman_loggabor",
  left_palm: "palmprint_rgb_compcode_gabor",
  right_palm: "palmprint_rgb_compcode_gabor",
  signature: "dynamic_signature_multivariate_dtw",
};

const PROMPTS: Record<Layer5Component, string[]> = {
  left_eye: [
    "Look steadily at the camera with your LEFT eye centered and wide open in good lighting.",
    "Hold still while 3 live frames of your LEFT eye are captured for texture and motion checks.",
  ],
  right_eye: [
    "Look steadily at the camera with your RIGHT eye centered and wide open in good lighting.",
    "Hold still while 3 live frames of your RIGHT eye are captured for texture and motion checks.",
  ],
  left_palm: [
    "Hold your open LEFT palm flat and centered inside the guide box.",
    "Present your LEFT palm facing the camera in even lighting with fingers slightly separated.",
  ],
  right_palm: [
    "Hold your open RIGHT palm flat and centered inside the guide box.",
    "Present your RIGHT palm facing the camera in even lighting with fingers slightly separated.",
  ],
  signature: [
    "Draw your natural handwritten signature smoothly inside the pad.",
  ],
};

const LEGACY_DISABLED_MESSAGE =
  "Legacy experimental Layer 5 factors (both_eyes_iris, normal_signature, custom_dynamic_pattern) are disabled. Re-enroll all 5 independent biometric factors: left_eye, right_eye, left_palm, right_palm, and signature.";

function fail(
  res: Response,
  status: number,
  message: string,
  extra?: Record<string, unknown>
) {
  return res.status(status).json({
    success: false,
    verified: false,
    message,
    ...(extra ?? {}),
  });
}

function isValidChallengeToken(value: unknown): value is string {
  if (typeof value !== "string" || !CHALLENGE_REGEX.test(value)) return false;
  return decodeBase64Url(value, 32, 32) !== null;
}

function safeHashEqual(expected: Buffer | null, actual: Buffer): boolean {
  if (!expected || !Buffer.isBuffer(expected) || expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}

interface BiometricServiceConfig {
  url: string;
  key: string;
}

function getBiometricServiceConfig(): BiometricServiceConfig | null {
  const url = process.env.BIOMETRIC_SERVICE_URL?.trim().replace(/\/+$/, "");
  const key = process.env.BIOMETRIC_SERVICE_KEY?.trim();
  if (!url || !key) return null;
  return { url, key };
}

class BiometricServiceError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

async function callBiometricService<T>(
  path: string,
  payload: Record<string, unknown>
): Promise<T> {
  const cfg = getBiometricServiceConfig();
  if (!cfg) {
    throw new BiometricServiceError(
      503,
      "Biometric inference service is not configured. Refusing to fall back to weak client-side matching."
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SERVICE_TIMEOUT_MS);
  try {
    const res = await fetch(`${cfg.url}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Biometric-Service-Key": cfg.key,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const detail =
        typeof json.detail === "string"
          ? json.detail
          : typeof json.message === "string"
            ? json.message
            : "Biometric processing rejected the sample.";
      // Pass through 400 validation/quality errors cleanly; fail closed on 5xx/401
      const status = res.status >= 400 && res.status < 500 && res.status !== 401 ? res.status : 503;
      throw new BiometricServiceError(status, detail);
    }

    return json as T;
  } catch (err) {
    if (err instanceof BiometricServiceError) throw err;
    throw new BiometricServiceError(
      503,
      "Biometric inference service is temporarily unavailable."
    );
  } finally {
    clearTimeout(timer);
  }
}

interface BiometricEnrollResult {
  success: boolean;
  algorithm_version: string;
  validation_status: string;
  sample_count: number;
  quality_score: number;
  has_real_pressure?: boolean;
  has_real_timing?: boolean;
  sample_hashes: string[];
  template: Record<string, unknown>;
}

interface BiometricVerifyResult {
  matched: boolean;
  quality_ok: boolean;
  quality_score?: number;
  liveness_ok: boolean;
  liveness_status?: string;
  has_real_pressure?: boolean;
  has_real_timing?: boolean;
  algorithm_version: string;
  sample_hashes?: string[];
  failure_reason?: string | null;
}

export class Layer5Controller {
  // ==========================================
  // ENROLLMENT (ALL 5 FACTORS INDEPENDENTLY)
  // ==========================================

  static async enroll(req: Request, res: Response) {
    try {
      const componentParam = req.params.component;

      if (isLegacyLayer5Component(componentParam)) {
        return fail(res, 403, LEGACY_DISABLED_MESSAGE, {
          code: "LEGACY_FACTOR_DISABLED",
        });
      }

      if (!isLayer5Component(componentParam)) {
        return fail(res, 400, "Invalid Layer 5 biometric factor.");
      }

      const userId: string | undefined =
        res.locals.auth?.userId ?? res.locals.flowAuth?.userId;
      const deviceId: string | undefined =
        res.locals.auth?.deviceId ?? res.locals.flowAuth?.deviceId;
      if (!userId || !deviceId) {
        return fail(res, 401, "Authentication or enrollment flow token required.");
      }

      // Login flow tokens must never enroll/overwrite biometric credentials
      if (res.locals.flowAuth && res.locals.flowAuth.purpose === "login_flow") {
        return fail(res, 403, "Login flow tokens cannot enroll Layer 5 credentials.");
      }

      const body = req.body ?? {};
      let serviceResult: BiometricEnrollResult;

      if (componentParam === "left_eye" || componentParam === "right_eye") {
        const side = componentParam === "left_eye" ? "left" : "right";
        const { images, iris_centers } = body;
        if (!Array.isArray(images) || images.length < 3 || images.length > 6) {
          return fail(res, 400, `${componentParam} enrollment requires 3–6 live image captures.`);
        }
        serviceResult = await callBiometricService<BiometricEnrollResult>("/v1/eye/enroll", {
          side,
          images,
          iris_centers: Array.isArray(iris_centers) ? iris_centers : undefined,
        });
      } else if (componentParam === "left_palm" || componentParam === "right_palm") {
        const side = componentParam === "left_palm" ? "left" : "right";
        const { images, handedness } = body;
        if (!Array.isArray(images) || images.length < 3 || images.length > 6) {
          return fail(res, 400, `${componentParam} enrollment requires 3–6 live palm captures.`);
        }
        if (typeof handedness !== "string" || !handedness.trim()) {
          return fail(
            res,
            400,
            "Hand chirality (handedness: 'left' or 'right') is required to prevent left/right substitution."
          );
        }
        serviceResult = await callBiometricService<BiometricEnrollResult>("/v1/palm/enroll", {
          side,
          handedness,
          images,
        });
      } else {
        // signature
        const { samples } = body;
        if (!Array.isArray(samples) || samples.length < 3 || samples.length > 6) {
          return fail(res, 400, "Signature enrollment requires 3–6 dynamic signature samples.");
        }
        serviceResult = await callBiometricService<BiometricEnrollResult>("/v1/signature/enroll", {
          samples,
        });
      }

      if (
        !serviceResult.success ||
        !serviceResult.template ||
        serviceResult.algorithm_version !== LAYER5_ALGORITHMS[componentParam]
      ) {
        return fail(res, 503, "Unexpected response from biometric inference service.");
      }

      // Bind AES-256-GCM ciphertext strictly to (userId, component, algorithmVersion)
      const aad = buildLayer5Aad(userId, componentParam, serviceResult.algorithm_version);
      const encrypted = encryptJson("layer5", serviceResult.template, undefined, aad);

      await Layer5Model.saveCredential({
        userId,
        component: componentParam,
        encryptedTemplate: encrypted.ciphertext,
        nonce: encrypted.nonce,
        tag: encrypted.tag,
        keyVersion: encrypted.keyVersion,
        modalityType: MODALITY_LABELS[componentParam],
        algorithmVersion: serviceResult.algorithm_version,
        validationStatus: serviceResult.validation_status,
        qualityScore: serviceResult.quality_score,
        hasRealPressure: Boolean(serviceResult.has_real_pressure),
        sampleCount: serviceResult.sample_count,
        sampleHashes: Array.isArray(serviceResult.sample_hashes)
          ? serviceResult.sample_hashes
          : [],
      });

      await AuthEventModel.create({
        user_id: userId,
        device_id: deviceId,
        event_type: "layer5_enrollment",
        result: "success",
        details: {
          component: componentParam,
          algorithm_version: serviceResult.algorithm_version,
          validation_status: serviceResult.validation_status,
          sample_count: serviceResult.sample_count,
          has_real_pressure: Boolean(serviceResult.has_real_pressure),
        },
      }).catch(() => undefined);

      const progress = await Layer5Model.getEnrollmentMap(userId);
      const allComplete = LAYER5_COMPONENTS.every((c) => progress[c]);

      return res.status(200).json({
        success: true,
        message: `Layer 5 '${componentParam}' enrolled.`,
        data: {
          component: componentParam,
          enrolled: true,
          algorithm_version: serviceResult.algorithm_version,
          validation_status: serviceResult.validation_status,
          has_real_pressure:
            componentParam === "signature" ? Boolean(serviceResult.has_real_pressure) : undefined,
          progress,
          all_complete: allComplete,
        },
      });
    } catch (error) {
      if (error instanceof BiometricServiceError) {
        return fail(res, error.status, error.message);
      }
      console.error("[LAYER5 ENROLL]", error);
      return fail(res, 500, "Layer 5 enrollment failed.");
    }
  }

  // ==========================================
  // LOGIN CHALLENGE GENERATION
  // ==========================================

  static async createLoginChallenge(req: Request, res: Response) {
    try {
      const approvalId = String(req.params.approvalId ?? "");
      const componentParam = req.params.component;

      if (!isValidUUID(approvalId)) {
        return fail(res, 400, "Invalid approval ID.");
      }

      const flow = res.locals.flowAuth;
      if (!flow || flow.purpose !== "login_flow" || flow.approvalId !== approvalId) {
        return fail(res, 403, "Login flow token does not match this approval.");
      }

      if (isLegacyLayer5Component(componentParam)) {
        return fail(res, 403, LEGACY_DISABLED_MESSAGE, {
          code: "LEGACY_FACTOR_DISABLED",
        });
      }

      if (!isLayer5Component(componentParam)) {
        return fail(res, 400, "Invalid Layer 5 biometric factor.");
      }

      // Re-verify Layers 1–3 approval state atomically
      const approvalRes = await db.query<{
        approval_id: string;
        challenge_id: string;
      }>(
        `SELECT a.id AS approval_id, c.id AS challenge_id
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

      const approval = approvalRes.rows[0];
      if (!approval) {
        return fail(res, 403, "Approved login request (Layers 1–3) not found or expired.");
      }

      if (flow.challengeId && flow.challengeId !== approval.challenge_id) {
        return fail(res, 403, "Login flow token challenge binding mismatch.");
      }

      // Ensure Layer 4 passed for this approval
      const layer4Table = isTotpLayer4()
        ? "totp_login_verifications"
        : "voice_login_challenges";
      const l4Check = await db.query(
        `SELECT id FROM ${layer4Table}
         WHERE approval_id = $1
           AND user_id = $2
           AND device_id = $3
           AND status = 'verified'
           AND verified_at IS NOT NULL
         LIMIT 1`,
        [approvalId, flow.userId, flow.deviceId]
      );
      if (l4Check.rows.length === 0) {
        return fail(
          res,
          409,
          `Complete Layer 4 ${isTotpLayer4() ? "TOTP" : "voice"} verification before Layer 5.`
        );
      }

      // Require active, non-legacy, compatible biometric credential
      const cred = await Layer5Model.getActiveCredential(flow.userId, componentParam);
      if (!cred) {
        return fail(
          res,
          404,
          `Layer 5 biometric factor '${componentParam}' is not enrolled (or only has a disabled legacy template). Please re-enroll.`,
          { code: "LAYER5_ENROLLMENT_REQUIRED" }
        );
      }

      const challenge = randomBytes(32).toString("base64url");
      const challengeHash = hashLayer5LoginChallenge({
        approvalId: approval.approval_id,
        challengeId: approval.challenge_id,
        userId: flow.userId,
        deviceId: flow.deviceId,
        component: componentParam,
        challenge,
      });
      const promptList = PROMPTS[componentParam];
      const prompt = promptList[randomBytes(1)[0] % promptList.length];

      const result = await Layer5Model.createOrRefreshChallenge({
        userId: flow.userId,
        deviceId: flow.deviceId,
        approvalId: approval.approval_id,
        challengeId: approval.challenge_id,
        component: componentParam,
        challengeHash,
        challengePrompt: prompt,
        ttlSeconds: LAYER5_CHALLENGE_TTL_SECONDS,
      });

      const progress = await Layer5Model.getLoginVerificationMap(approvalId);

      if (result.state === "already_verified") {
        return res.status(200).json({
          success: true,
          already_verified: true,
          data: { component: componentParam, status: "verified", progress },
        });
      }
      if (result.state === "locked") {
        return fail(
          res,
          429,
          `Too many failed attempts for '${componentParam}'. Restart login.`,
          { status: "locked", remaining_attempts: 0, progress }
        );
      }
      if (result.state === "expired") {
        return fail(
          res,
          410,
          `Previous verification for '${componentParam}' expired. Restart login.`,
          { progress }
        );
      }
      if (result.state === "binding_mismatch") {
        return fail(res, 403, "Layer 5 challenge binding mismatch.");
      }

      return res.status(200).json({
        success: true,
        data: {
          component: componentParam,
          challenge,
          prompt: result.row.challenge_prompt,
          expires_at: result.row.expires_at,
          attempt_count: result.row.attempt_count,
          max_attempts: result.row.max_attempts,
          remaining_attempts: Math.max(0, result.row.max_attempts - result.row.attempt_count),
          algorithm_version: LAYER5_ALGORITHMS[componentParam],
          progress,
        },
      });
    } catch (error) {
      console.error("[LAYER5 CHALLENGE]", error);
      return fail(res, 500, "Could not create Layer 5 challenge.");
    }
  }

  // ==========================================
  // LOGIN VERIFICATION STATUS
  // ==========================================

  static async getLoginStatus(req: Request, res: Response) {
    try {
      const approvalId = String(req.params.approvalId ?? "");
      if (!isValidUUID(approvalId)) {
        return fail(res, 400, "Invalid approval ID.");
      }
      const flow = res.locals.flowAuth;
      if (!flow || flow.purpose !== "login_flow" || flow.approvalId !== approvalId) {
        return fail(res, 403, "Login flow token does not match this approval.");
      }

      const progress = await Layer5Model.getLoginVerificationMap(approvalId);
      const enrolled = await Layer5Model.getEnrollmentMap(flow.userId);
      const allVerified = LAYER5_COMPONENTS.every((c) => progress[c] === "verified");

      return res.status(200).json({
        success: true,
        data: { progress, enrolled, all_verified: allVerified },
      });
    } catch (error) {
      console.error("[LAYER5 STATUS]", error);
      return fail(res, 500, "Could not check Layer 5 verification status.");
    }
  }

  // ==========================================
  // LOGIN VERIFICATION (BACKEND + PYTHON SERVICE)
  // ==========================================

  static async verifyLogin(req: Request, res: Response) {
    const approvalId = String(req.params.approvalId ?? "");
    const componentParam = req.params.component;

    if (!isValidUUID(approvalId)) {
      return fail(res, 400, "Invalid approval ID.");
    }

    const flow = res.locals.flowAuth;
    if (!flow || flow.purpose !== "login_flow" || flow.approvalId !== approvalId) {
      return fail(res, 403, "Login flow token does not match this approval.");
    }

    if (isLegacyLayer5Component(componentParam)) {
      await AuthEventModel.create({
        user_id: flow.userId,
        device_id: flow.deviceId,
        event_type: "layer5_verification",
        result: "blocked",
        details: { approval_id: approvalId, component: componentParam, reason: "legacy_factor_disabled" },
      }).catch(() => undefined);
      return fail(res, 403, LEGACY_DISABLED_MESSAGE, { code: "LEGACY_FACTOR_DISABLED" });
    }

    if (!isLayer5Component(componentParam)) {
      return fail(res, 400, "Invalid Layer 5 biometric factor.");
    }

    const body = req.body ?? {};
    if (!isValidChallengeToken(body.challenge)) {
      return fail(res, 400, "Valid Layer 5 challenge token is required.");
    }

    const client = await db.connect();
    try {
      await client.query("BEGIN");

      const row = await Layer5Model.lockVerificationForUpdate(
        client,
        approvalId,
        componentParam
      );
      if (!row) {
        await client.query("ROLLBACK");
        return fail(res, 404, "Layer 5 challenge not found.");
      }

      if (
        row.user_id !== flow.userId ||
        row.device_id !== flow.deviceId ||
        (flow.challengeId && row.challenge_id !== flow.challengeId)
      ) {
        await client.query("ROLLBACK");
        return fail(res, 403, "Layer 5 challenge binding mismatch.");
      }

      if (row.status === "verified" || row.consumed_at !== null) {
        await client.query("ROLLBACK");
        await AuthEventModel.create({
          user_id: flow.userId,
          device_id: flow.deviceId,
          event_type: "layer5_verification",
          result: "blocked",
          details: { approval_id: approvalId, component: componentParam, reason: "challenge_replay" },
        }).catch(() => undefined);
        return fail(res, 409, "Layer 5 challenge already used or verified.");
      }

      if (row.status === "locked" || row.attempt_count >= row.max_attempts) {
        await client.query("ROLLBACK");
        return fail(
          res,
          429,
          `Too many failed attempts for '${componentParam}'. Restart login.`,
          { remaining_attempts: 0 }
        );
      }

      if (row.status === "expired" || new Date(row.expires_at).getTime() <= Date.now()) {
        await Layer5Model.markExpired(client, row.id);
        await client.query("COMMIT");
        return fail(res, 410, "Layer 5 challenge has expired.");
      }

      if (row.status !== "pending" || !row.challenge_id) {
        await client.query("ROLLBACK");
        return fail(res, 400, "Layer 5 challenge is invalid.");
      }

      // Constant-time challenge hash verification
      const expectedHash = hashLayer5LoginChallenge({
        approvalId: row.approval_id,
        challengeId: row.challenge_id,
        userId: row.user_id,
        deviceId: row.device_id,
        component: componentParam,
        challenge: body.challenge,
      });
      if (!safeHashEqual(row.challenge_hash, expectedHash)) {
        const failure = await Layer5Model.recordFailure(client, row.id);
        await client.query("COMMIT");
        await AuthEventModel.create({
          user_id: flow.userId,
          device_id: flow.deviceId,
          event_type: "layer5_verification",
          result: failure.locked ? "blocked" : "failure",
          details: { approval_id: approvalId, component: componentParam, reason: "invalid_challenge_hash" },
        }).catch(() => undefined);
        return fail(
          res,
          failure.locked ? 429 : 401,
          failure.locked
            ? `Too many failed attempts for '${componentParam}'. Restart login.`
            : "Invalid Layer 5 challenge binding.",
          { remaining_attempts: Math.max(0, failure.maxAttempts - failure.attemptCount) }
        );
      }

      // Re-verify Layers 1–4 state atomically
      const layer4Table = isTotpLayer4()
        ? "totp_login_verifications"
        : "voice_login_challenges";
      const gateRes = await client.query(
        `SELECT a.id
         FROM device_approvals a
         INNER JOIN auth_challenges c ON c.id = a.challenge_id
         INNER JOIN devices target ON target.id = c.device_id
         INNER JOIN devices phone ON phone.id = a.approver_device_id
         INNER JOIN users u ON u.id = c.user_id
         WHERE a.id = $1
           AND c.id = $2
           AND c.user_id = $3
           AND c.device_id = $4
           AND a.approval_status = 'approved'
           AND c.purpose = 'login'
           AND c.device_verified_at IS NOT NULL
           AND c.layer2_verified_at IS NOT NULL
           AND c.consumed_at IS NULL
           AND c.expires_at > NOW()
           AND target.device_status = 'active'
           AND phone.device_status = 'active'
           AND u.status = 'active'
           AND EXISTS (
             SELECT 1 FROM ${layer4Table} l4
             WHERE l4.approval_id = a.id
               AND l4.user_id = c.user_id
               AND l4.device_id = c.device_id
               AND l4.status = 'verified'
               AND l4.verified_at IS NOT NULL
           )
         LIMIT 1`,
        [row.approval_id, row.challenge_id, row.user_id, row.device_id]
      );
      if (gateRes.rows.length === 0) {
        await client.query("ROLLBACK");
        return fail(res, 403, "Prior authentication layers are no longer valid.");
      }

      // Load active non-legacy credential & decrypt with strict AAD binding
      const cred = await Layer5Model.getActiveCredential(flow.userId, componentParam);
      if (!cred) {
        await client.query("ROLLBACK");
        return fail(
          res,
          404,
          `Layer 5 biometric factor '${componentParam}' is not enrolled.`,
          { code: "LAYER5_ENROLLMENT_REQUIRED" }
        );
      }

      let storedTemplate: Record<string, unknown>;
      try {
        const aad = buildLayer5Aad(
          flow.userId,
          componentParam,
          LAYER5_ALGORITHMS[componentParam]
        );
        storedTemplate = decryptJson<Record<string, unknown>>(
          "layer5",
          cred.encrypted_template,
          cred.encryption_nonce,
          cred.encryption_tag,
          cred.encryption_key_version,
          aad
        );
      } catch {
        await client.query("ROLLBACK");
        await AuthEventModel.create({
          user_id: flow.userId,
          device_id: flow.deviceId,
          event_type: "layer5_verification",
          result: "blocked",
          details: { approval_id: approvalId, component: componentParam, reason: "template_integrity_failure" },
        }).catch(() => undefined);
        return fail(res, 500, "Stored biometric template integrity check failed.");
      }

      const usedHashes = await Layer5Model.getUsedSampleHashes(flow.userId, componentParam);

      // Dispatch to Python BiometricService
      let verifyResult: BiometricVerifyResult;
      try {
        if (componentParam === "left_eye" || componentParam === "right_eye") {
          const side = componentParam === "left_eye" ? "left" : "right";
          if (!Array.isArray(body.images) || body.images.length < 2 || body.images.length > 6) {
            await client.query("ROLLBACK");
            return fail(res, 400, "Provide 2–6 sequential live eye images for verification & liveness.");
          }
          verifyResult = await callBiometricService<BiometricVerifyResult>("/v1/eye/verify", {
            side,
            images: body.images,
            iris_centers: Array.isArray(body.iris_centers) ? body.iris_centers : undefined,
            template: storedTemplate,
            used_sample_hashes: usedHashes,
          });
        } else if (componentParam === "left_palm" || componentParam === "right_palm") {
          const side = componentParam === "left_palm" ? "left" : "right";
          if (!Array.isArray(body.images) || body.images.length < 2 || body.images.length > 6) {
            await client.query("ROLLBACK");
            return fail(res, 400, "Provide 2–6 sequential live palm images for verification & liveness.");
          }
          if (typeof body.handedness !== "string" || !body.handedness.trim()) {
            await client.query("ROLLBACK");
            return fail(res, 400, "Hand chirality (handedness) is required.");
          }
          verifyResult = await callBiometricService<BiometricVerifyResult>("/v1/palm/verify", {
            side,
            handedness: body.handedness,
            images: body.images,
            template: storedTemplate,
            used_sample_hashes: usedHashes,
          });
        } else {
          if (!Array.isArray(body.strokes) || body.strokes.length === 0) {
            await client.query("ROLLBACK");
            return fail(res, 400, "Signature stroke trajectory is required.");
          }
          verifyResult = await callBiometricService<BiometricVerifyResult>("/v1/signature/verify", {
            strokes: body.strokes,
            template: storedTemplate,
            used_sample_hashes: usedHashes,
          });
        }
      } catch (err) {
        if (err instanceof BiometricServiceError) {
          if (err.status === 400) {
            const failure = await Layer5Model.recordFailure(client, row.id);
            await client.query("COMMIT");
            await AuthEventModel.create({
              user_id: flow.userId,
              device_id: flow.deviceId,
              event_type: "layer5_verification",
              result: failure.locked ? "blocked" : "failure",
              details: { approval_id: approvalId, component: componentParam, reason: "sample_rejected" },
            }).catch(() => undefined);
            return fail(
              res,
              failure.locked ? 429 : 400,
              err.message,
              { remaining_attempts: Math.max(0, failure.maxAttempts - failure.attemptCount) }
            );
          }
          await client.query("ROLLBACK");
          return fail(res, err.status, err.message);
        }
        throw err;
      }

      const verified = Boolean(
        verifyResult.matched &&
          verifyResult.quality_ok &&
          verifyResult.liveness_ok &&
          verifyResult.algorithm_version === LAYER5_ALGORITHMS[componentParam]
      );

      if (!verified) {
        const failure = await Layer5Model.recordFailure(client, row.id);
        await client.query("COMMIT");
        await AuthEventModel.create({
          user_id: flow.userId,
          device_id: flow.deviceId,
          event_type: "layer5_verification",
          result: failure.locked ? "blocked" : "failure",
          details: {
            approval_id: approvalId,
            component: componentParam,
            reason: verifyResult.failure_reason || "verification_failed",
            liveness_status: verifyResult.liveness_status || "unknown",
          },
        }).catch(() => undefined);

        const progress = await Layer5Model.getLoginVerificationMap(approvalId);
        // Never expose raw similarity scores, distances, or thresholds!
        return fail(
          res,
          failure.locked ? 429 : 401,
          failure.locked
            ? `Too many failed attempts for '${componentParam}'. Restart login.`
            : verifyResult.liveness_ok === false
              ? "Liveness or replay check failed. Present a live biometric sample."
              : `Layer 5 '${componentParam}' verification failed.`,
          {
            remaining_attempts: Math.max(0, failure.maxAttempts - failure.attemptCount),
            data: { component: componentParam, progress, all_verified: false },
          }
        );
      }

      const marked = await Layer5Model.markVerified(client, {
        id: row.id,
        verificationMethod: verifyResult.algorithm_version,
        livenessStatus: verifyResult.liveness_status ?? "passed",
        qualityScore: Number(verifyResult.quality_score ?? 0),
      });
      if (!marked) {
        await client.query("ROLLBACK");
        return fail(res, 409, "Layer 5 challenge already processed or expired.");
      }

      if (Array.isArray(verifyResult.sample_hashes) && verifyResult.sample_hashes.length > 0) {
        await Layer5Model.recordUsedSampleHashes(
          client,
          flow.userId,
          componentParam,
          verifyResult.sample_hashes,
          "login"
        );
      }

      await client.query("COMMIT");

      await AuthEventModel.create({
        user_id: flow.userId,
        device_id: flow.deviceId,
        event_type: "layer5_verification",
        result: "success",
        details: {
          approval_id: approvalId,
          component: componentParam,
          algorithm_version: verifyResult.algorithm_version,
          liveness_status: verifyResult.liveness_status ?? "passed",
        },
      }).catch(() => undefined);

      const progress = await Layer5Model.getLoginVerificationMap(approvalId);
      const allVerified = LAYER5_COMPONENTS.every((c) => progress[c] === "verified");

      return res.status(200).json({
        success: true,
        verified: true,
        message: `Layer 5 '${componentParam}' verified.`,
        data: {
          component: componentParam,
          verified: true,
          progress,
          all_verified: allVerified,
        },
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("[LAYER5 VERIFY]", error);
      return fail(res, 500, "Layer 5 verification failed.");
    } finally {
      client.release();
    }
  }
}
