import type { Request, Response } from "express";
import { createPublicKey, verify } from "crypto";
import { db } from "../database/connection";
import { AuthEventModel } from "../models/auth-event.model";
import { TotpModel, TOTP_ENROLLMENT_TTL_SECONDS, TOTP_MAX_ATTEMPTS } from "../models/totp.model";
import { decryptBuffer, encryptBuffer } from "../utils/aead-crypto";
import { decodeBase64Url, isValidUUID } from "../utils/crypto-helpers";
import { getActiveKeyVersion } from "../utils/key-registry";
import {
  TOTP_DEFAULT_ALGORITHM,
  TOTP_DEFAULT_DIGITS,
  TOTP_DEFAULT_PERIOD,
  buildOtpAuthUri,
  generateTotpSecret,
  verifyTotpCode,
} from "../utils/totp";

const CODE_REGEX = /^\d{6}$/;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{43}$/;
const TOTP_ISSUER = "ZeroKey";

function fail(res: Response, status: number, message: string, data?: Record<string, unknown>) {
  return res.status(status).json({
    success: false,
    message,
    ...(data ? { data } : {}),
  });
}

function isSafeApiUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;

    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      host === "0.0.0.0"
    ) {
      return false;
    }

    const parts = host.split(".").map(Number);
    const isIpv4 =
      parts.length === 4 &&
      parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
    const isLoopbackOrPrivate =
      isIpv4 &&
      (parts[0] === 127 ||
        parts[0] === 0 ||
        parts[0] === 10 ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 192 && parts[1] === 168) ||
        (parts[0] === 169 && parts[1] === 254));

    if (parsed.protocol === "https:") {
      return process.env.NODE_ENV === "production" ? !isLoopbackOrPrivate : true;
    }

    if (process.env.NODE_ENV === "production") return false;
    if (parsed.protocol !== "http:") return false;

    return (
      isIpv4 &&
      (parts[0] === 10 ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 192 && parts[1] === 168))
    );
  } catch {
    return false;
  }
}

function resolveApiUrlForQr(req: Request): string | null {
  const envUrl = process.env.PUBLIC_API_URL?.trim().replace(/\/$/, "");
  if (envUrl && isSafeApiUrl(envUrl)) return envUrl;

  const bodyUrl =
    typeof req.body?.api_url === "string"
      ? req.body.api_url.trim().replace(/\/$/, "")
      : "";
  if (bodyUrl && isSafeApiUrl(bodyUrl)) return bodyUrl;

  return null;
}

function verifyPhoneEcdsaSignature(
  phonePublicKeyB64Url: string,
  message: string,
  signatureB64Url: unknown
): boolean {
  const derKey = decodeBase64Url(phonePublicKeyB64Url, 64, 2000);
  const sig = decodeBase64Url(signatureB64Url, 8, 128);
  if (!derKey || !sig) return false;

  try {
    const publicKey = createPublicKey({
      key: derKey,
      format: "der",
      type: "spki",
    });

    if (
      publicKey.asymmetricKeyType !== "ec" ||
      publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1"
    ) {
      return false;
    }

    return verify(
      "sha256",
      Buffer.from(message, "utf8"),
      { key: publicKey, dsaEncoding: "der" },
      sig
    );
  } catch {
    return false;
  }
}

export class TotpController {
  /**
   * Starts TOTP enrollment for the authenticated user/device.
   * Requires Bearer session OR scoped enrollment_flow token.
   * Requires an active Layer 3 paired phone (ECDSA-P256).
   * Never activates totp_credentials until the phone confirms its first 6-digit code.
   */
  static async initiateEnrollment(req: Request, res: Response) {
    try {
      const userId: string | undefined =
        res.locals.auth?.userId ?? res.locals.flowAuth?.userId;
      const deviceId: string | undefined =
        res.locals.auth?.deviceId ?? res.locals.flowAuth?.deviceId;

      if (!userId || !deviceId) {
        return fail(res, 401, "Authentication or enrollment flow token required.");
      }

      const apiUrl = resolveApiUrlForQr(req);
      if (!apiUrl) {
        return fail(
          res,
          400,
          "A valid public HTTPS api_url (or PUBLIC_API_URL) is required for phone TOTP enrollment."
        );
      }

      const userCheck = await db.query<{ display_name: string }>(
        `SELECT u.display_name
         FROM users u
         INNER JOIN devices d ON d.user_id = u.id
         WHERE u.id = $1 AND d.id = $2
           AND u.status = 'active'
           AND d.device_status = 'active'
           AND d.key_algorithm = 'Ed25519'
         LIMIT 1`,
        [userId, deviceId]
      );
      if (!userCheck.rows[0]) {
        return fail(res, 403, "User or device is not authorized.");
      }

      // Ensure Layer 3 trusted phone pairing is complete
      const phoneRes = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM devices
         WHERE user_id = $1 AND id != $2
           AND device_status = 'active'
           AND key_algorithm = 'ECDSA-P256'`,
        [userId, deviceId]
      );
      if ((phoneRes.rows[0]?.cnt ?? 0) === 0) {
        return fail(res, 409, "Complete Layer 3 trusted phone pairing before TOTP enrollment.");
      }

      const accountLabel =
        userCheck.rows[0].display_name.trim().slice(0, 80) || userId.slice(0, 8);
      const secret = generateTotpSecret();
      const keyVersion = getActiveKeyVersion("totp");
      const encrypted = encryptBuffer("totp", secret.raw, keyVersion);

      const enrollment = await TotpModel.createEnrollment({
        userId,
        deviceId,
        encrypted,
        issuer: TOTP_ISSUER,
        accountLabel,
        ttlSeconds: TOTP_ENROLLMENT_TTL_SECONDS,
      });

      // Zero raw secret buffer immediately after encryption & URI generation
      const otpauthUri = buildOtpAuthUri({
        issuer: TOTP_ISSUER,
        accountLabel,
        secretBase32: secret.base32,
        algorithm: TOTP_DEFAULT_ALGORITHM,
        digits: TOTP_DEFAULT_DIGITS,
        period: TOTP_DEFAULT_PERIOD,
        zkEnrollmentId: enrollment.id,
        zkApiUrl: apiUrl,
        zkSetupToken: enrollment.setupToken,
        zkUserId: userId,
      });
      secret.raw.fill(0);

      await AuthEventModel.create({
        user_id: userId,
        device_id: deviceId,
        event_type: "totp_enrollment",
        result: "success",
        details: {
          stage: "initiated",
          enrollment_id: enrollment.id,
          key_version: encrypted.keyVersion,
        },
      });

      return res.status(201).json({
        success: true,
        message: "TOTP enrollment QR generated. Scan with your ZeroKey mobile app.",
        data: {
          enrollment_id: enrollment.id,
          otpauth_uri: otpauthUri,
          issuer: TOTP_ISSUER,
          account_label: accountLabel,
          algorithm: TOTP_DEFAULT_ALGORITHM,
          digits: TOTP_DEFAULT_DIGITS,
          period: TOTP_DEFAULT_PERIOD,
          expires_at: enrollment.expiresAt,
        },
      });
    } catch (err) {
      console.error("[TOTP ENROLL INITIATE]", err);
      return fail(res, 500, "Could not initiate TOTP enrollment.");
    }
  }

  /**
   * Poll endpoint used by Desktop during TOTP enrollment.
   */
  static async getEnrollmentStatus(req: Request, res: Response) {
    try {
      const enrollmentId = String(req.params.enrollmentId ?? "");
      if (!isValidUUID(enrollmentId)) {
        return fail(res, 400, "Invalid enrollment ID.");
      }

      const userId: string | undefined =
        res.locals.auth?.userId ?? res.locals.flowAuth?.userId;
      const deviceId: string | undefined =
        res.locals.auth?.deviceId ?? res.locals.flowAuth?.deviceId;

      if (!userId || !deviceId) {
        return fail(res, 401, "Authentication or enrollment flow token required.");
      }

      const status = await TotpModel.getEnrollmentStatus(enrollmentId, userId, deviceId);
      if (!status) {
        return fail(res, 404, "TOTP enrollment request not found.");
      }

      return res.status(200).json({
        success: true,
        data: status,
      });
    } catch (err) {
      console.error("[TOTP ENROLL STATUS]", err);
      return fail(res, 500, "Could not check TOTP enrollment status.");
    }
  }

  /**
   * Called by the paired ZeroKey Android phone after scanning the otpauth:// URI.
   * Requires:
   *  - valid one-time setup token bound to enrollment_id
   *  - valid biometric ECDSA-P256 signature from an active paired phone of the user
   *  - valid first 6-digit RFC 6238 TOTP code generated by the phone
   * Activates totp_credentials ONLY after all checks succeed.
   */
  static async confirmEnrollment(req: Request, res: Response) {
    const { enrollment_id, token, code, phone_public_key, signature } = req.body ?? {};

    if (
      !isValidUUID(enrollment_id) ||
      typeof token !== "string" ||
      !TOKEN_REGEX.test(token) ||
      typeof code !== "string" ||
      !CODE_REGEX.test(code) ||
      typeof phone_public_key !== "string" ||
      typeof signature !== "string"
    ) {
      return fail(res, 400, "Invalid TOTP confirmation payload.");
    }

    const client = await db.connect();
    let secretBuf: Buffer | null = null;
    try {
      await client.query("BEGIN");

      const enrollment = await TotpModel.lockEnrollmentForConfirm(
        client,
        enrollment_id,
        token
      );

      if (!enrollment) {
        await client.query("ROLLBACK");
        return fail(res, 404, "TOTP enrollment not found or token invalid.");
      }

      if (enrollment.status === "confirmed") {
        await client.query("ROLLBACK");
        return fail(res, 409, "TOTP enrollment already confirmed.");
      }

      if (
        enrollment.status !== "pending" ||
        enrollment.consumed_at !== null ||
        new Date(enrollment.expires_at).getTime() <= Date.now()
      ) {
        await client.query("ROLLBACK");
        return fail(res, 410, "TOTP enrollment has expired or is no longer active.");
      }

      if (enrollment.attempt_count >= enrollment.max_attempts) {
        await client.query("ROLLBACK");
        return fail(res, 429, "Maximum TOTP confirmation attempts exceeded. Generate a new QR.");
      }

      // Verify the caller is an active Layer 3 paired phone belonging to this user
      const phoneRes = await client.query<{ id: string }>(
        `SELECT id
         FROM devices
         WHERE user_id = $1
           AND id != $2
           AND device_public_key = $3
           AND device_status = 'active'
           AND key_algorithm = 'ECDSA-P256'
         LIMIT 1`,
        [enrollment.user_id, enrollment.device_id, phone_public_key]
      );

      const phone = phoneRes.rows[0];
      if (!phone) {
        await client.query("ROLLBACK");
        await AuthEventModel.create({
          user_id: enrollment.user_id,
          device_id: enrollment.device_id,
          event_type: "totp_enrollment",
          result: "blocked",
          details: {
            stage: "confirm",
            enrollment_id,
            reason: "unpaired_or_inactive_phone",
          },
        });
        return fail(res, 403, "Phone is not an active trusted device for this account.");
      }

      const signedMessage = JSON.stringify([
        "ZEROKey-TOTP-ENROLL-CONFIRM-v1",
        enrollment.id,
        enrollment.user_id,
        token,
        code,
      ]);

      if (!verifyPhoneEcdsaSignature(phone_public_key, signedMessage, signature)) {
        await client.query("ROLLBACK");
        await AuthEventModel.create({
          user_id: enrollment.user_id,
          device_id: phone.id,
          event_type: "totp_enrollment",
          result: "failure",
          details: {
            stage: "confirm",
            enrollment_id,
            reason: "invalid_phone_signature",
          },
        });
        return fail(res, 401, "Phone signature verification failed.");
      }

      secretBuf = decryptBuffer(
        "totp",
        enrollment.encrypted_secret,
        enrollment.encryption_nonce,
        enrollment.encryption_tag,
        enrollment.encryption_key_version
      );

      const result = verifyTotpCode(secretBuf, code, {
        periodSeconds: enrollment.period_seconds,
        digits: enrollment.digits,
      });

      if (!result.valid || result.matchedStep === null) {
        const failure = await TotpModel.recordEnrollmentFailure(client, enrollment.id);
        await client.query("COMMIT");

        await AuthEventModel.create({
          user_id: enrollment.user_id,
          device_id: phone.id,
          event_type: "totp_enrollment",
          result: failure.failed ? "blocked" : "failure",
          details: {
            stage: "confirm",
            enrollment_id,
            reason: "invalid_totp_code",
            attempt_count: failure.attemptCount,
          },
        });

        const remaining = Math.max(0, failure.maxAttempts - failure.attemptCount);
        return fail(
          res,
          failure.failed ? 429 : 401,
          failure.failed
            ? "Too many invalid codes. Generate a new enrollment QR."
            : "Invalid 6-digit authenticator code.",
          { remaining_attempts: remaining }
        );
      }

      await TotpModel.activateEnrollment(client, enrollment, result.matchedStep);
      await client.query("COMMIT");

      await AuthEventModel.create({
        user_id: enrollment.user_id,
        device_id: phone.id,
        event_type: "totp_enrollment",
        result: "success",
        details: {
          stage: "confirmed",
          enrollment_id,
        },
      });

      return res.status(200).json({
        success: true,
        message: "Authenticator confirmed and activated.",
        data: {
          enrolled: true,
          confirmed: true,
          enrollment_id: enrollment.id,
        },
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("[TOTP ENROLL CONFIRM]", err);
      return fail(res, 500, "Could not confirm TOTP enrollment.");
    } finally {
      secretBuf?.fill(0);
      client.release();
    }
  }

  /**
   * Returns current Layer 4 TOTP verification status for an active login approval.
   */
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

      const row = await TotpModel.getLoginVerificationStatus(
        approvalId,
        flow.userId,
        flow.deviceId
      );

      if (!row) {
        const enrolled = await TotpModel.hasActiveCredential(flow.userId);
        return res.status(200).json({
          success: true,
          data: {
            enrolled,
            verified: false,
            status: "pending",
            attempt_count: 0,
            max_attempts: TOTP_MAX_ATTEMPTS,
            remaining_attempts: TOTP_MAX_ATTEMPTS,
          },
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          enrolled: true,
          verified: row.status === "verified",
          status: row.status,
          attempt_count: row.attempt_count,
          max_attempts: row.max_attempts,
          remaining_attempts: Math.max(0, row.max_attempts - row.attempt_count),
        },
      });
    } catch (err) {
      console.error("[TOTP LOGIN STATUS]", err);
      return fail(res, 500, "Could not check TOTP verification status.");
    }
  }

  /**
   * Verifies a 6-digit RFC 6238 TOTP code submitted from the desktop during login.
   * Requires a valid login_flow token bound to the exact approvalId (Layers 1–3 passed).
   * Enforces atomic replay protection (last_used_step) and per-approval attempt limits.
   */
  static async verifyLogin(req: Request, res: Response) {
    const approvalId = String(req.params.approvalId ?? "");
    const { code } = req.body ?? {};

    if (!isValidUUID(approvalId)) {
      return fail(res, 400, "Invalid approval ID.");
    }

    const flow = res.locals.flowAuth;
    if (!flow || flow.purpose !== "login_flow" || flow.approvalId !== approvalId) {
      return fail(res, 403, "Login flow token does not match this approval.");
    }

    if (typeof code !== "string" || !CODE_REGEX.test(code)) {
      return fail(res, 400, "Enter a valid 6-digit authenticator code.");
    }

    const client = await db.connect();
    let secretBuf: Buffer | null = null;
    try {
      await client.query("BEGIN");

      // Re-verify Layers 1–3 approval state atomically
      const approvalRes = await client.query<{ id: string }>(
        `SELECT a.id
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

      if (!approvalRes.rows[0]) {
        await client.query("ROLLBACK");
        return fail(res, 403, "Approved login request (Layers 1–3) not found or expired.");
      }

      // Lock user's TOTP credential row to serialize concurrent replay attempts
      const credential = await TotpModel.lockActiveCredential(client, flow.userId);
      if (!credential) {
        await client.query("ROLLBACK");
        return fail(res, 404, "TOTP authenticator is not enrolled for this account.");
      }

      const verification = await TotpModel.getOrCreateLoginVerificationForUpdate(
        client,
        flow.userId,
        flow.deviceId,
        approvalId
      );

      if (verification.status === "verified") {
        await client.query("COMMIT");
        return res.status(200).json({
          success: true,
          verified: true,
          already_verified: true,
          message: "Authenticator already verified for this login.",
          data: { verified: true, already_verified: true, next_layer: 5 },
        });
      }

      if (
        verification.status === "locked" ||
        verification.attempt_count >= verification.max_attempts
      ) {
        await client.query("ROLLBACK");
        await AuthEventModel.create({
          user_id: flow.userId,
          device_id: flow.deviceId,
          event_type: "totp_verification",
          result: "blocked",
          details: { approval_id: approvalId, reason: "attempt_limit_exceeded" },
        });
        return fail(
          res,
          429,
          "Too many failed authenticator attempts for this login. Restart login.",
          { remaining_attempts: 0 }
        );
      }

      secretBuf = decryptBuffer(
        "totp",
        credential.encrypted_secret,
        credential.encryption_nonce,
        credential.encryption_tag,
        credential.encryption_key_version
      );

      const check = verifyTotpCode(secretBuf, code, {
        periodSeconds: credential.period_seconds,
        digits: credential.digits,
        lastUsedStep: credential.last_used_step,
      });

      if (!check.valid || check.matchedStep === null) {
        const failure = await TotpModel.recordLoginFailure(client, verification.id);
        await client.query("COMMIT");

        const reason = check.replayed ? "replayed_code" : "invalid_code";
        await AuthEventModel.create({
          user_id: flow.userId,
          device_id: flow.deviceId,
          event_type: "totp_verification",
          result: failure.locked ? "blocked" : "failure",
          details: {
            approval_id: approvalId,
            reason,
            attempt_count: failure.attemptCount,
          },
        });

        const remaining = Math.max(0, failure.maxAttempts - failure.attemptCount);
        const msg = failure.locked
          ? "Too many failed authenticator attempts for this login. Restart login."
          : check.replayed
            ? "This code was already used. Wait for the next 30-second code."
            : "Invalid 6-digit authenticator code.";

        return fail(res, failure.locked ? 429 : 401, msg, {
          verified: false,
          replayed: check.replayed,
          remaining_attempts: remaining,
        });
      }

      const marked = await TotpModel.markLoginVerified(client, {
        userId: flow.userId,
        verificationId: verification.id,
        matchedStep: check.matchedStep,
      });

      if (!marked) {
        const failure = await TotpModel.recordLoginFailure(client, verification.id);
        await client.query("COMMIT");

        await AuthEventModel.create({
          user_id: flow.userId,
          device_id: flow.deviceId,
          event_type: "totp_verification",
          result: "blocked",
          details: {
            approval_id: approvalId,
            reason: "concurrent_replay_detected",
            attempt_count: failure.attemptCount,
          },
        });

        return fail(
          res,
          409,
          "This code was already used. Wait for the next 30-second code.",
          {
            verified: false,
            replayed: true,
            remaining_attempts: Math.max(0, failure.maxAttempts - failure.attemptCount),
          }
        );
      }

      await client.query("COMMIT");

      await AuthEventModel.create({
        user_id: flow.userId,
        device_id: flow.deviceId,
        event_type: "totp_verification",
        result: "success",
        details: { approval_id: approvalId },
      });

      return res.status(200).json({
        success: true,
        verified: true,
        message: "Authenticator verification passed.",
        data: {
          verified: true,
          next_layer: 5,
        },
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("[TOTP LOGIN VERIFY]", err);
      return fail(res, 500, "TOTP verification failed.");
    } finally {
      secretBuf?.fill(0);
      client.release();
    }
  }
}
