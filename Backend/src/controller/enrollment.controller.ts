import { Request, Response } from "express";
import { db } from "../database/connection";
import {
  isValidUUID,
  verifyEd25519Signature,
  isFreshTimestamp,
} from "../utils/crypto-helpers";
import { EnrollmentTokenModel } from "../utils/enrollment-token";
import { SessionModel } from "../models/session.model";
import { AuthEventModel } from "../models/auth-event.model";
import { getLayer4Method, isTotpLayer4 } from "../utils/layer4-config";

export const LAYER5_COMPONENTS = [
  "left_eye",
  "right_eye",
  "left_palm",
  "right_palm",
  "signature",
] as const;

export class EnrollmentController {
  /**
   * Server-side enrollment status (Layer 1 Ed25519 proof required).
   * Allows existing users to resume from the exact incomplete layer
   * without re-registering their device or granting a Vault session.
   */
  static async getStatus(req: Request, res: Response) {
    try {
      const { user_id, device_id, nonce, timestamp, signature } = req.body ?? {};

      if (
        !isValidUUID(user_id) ||
        !isValidUUID(device_id) ||
        typeof nonce !== "string" ||
        !/^[A-Za-z0-9_-]{22,86}$/.test(nonce) ||
        !isFreshTimestamp(timestamp)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid enrollment status request.",
        });
      }

      const devRes = await db.query(
        `SELECT d.id, d.user_id, d.device_public_key, d.key_algorithm,
                d.device_status, u.status AS user_status,
                u.display_name, u.enrollment_completed_at
         FROM devices d
         INNER JOIN users u ON u.id = d.user_id
         WHERE d.id = $1 AND d.user_id = $2
         LIMIT 1`,
        [device_id, user_id]
      );

      const dev = devRes.rows[0];
      if (!dev || dev.device_status !== "active" || dev.user_status !== "active") {
        return res.status(403).json({
          success: false,
          message: "Device is not authorized.",
        });
      }

      if (dev.key_algorithm !== "Ed25519") {
        return res.status(400).json({
          success: false,
          message: "Only Ed25519 devices can query enrollment status.",
        });
      }

      const message = JSON.stringify([
        "ZEROKey-ENROLLMENT-STATUS-v1",
        user_id,
        device_id,
        nonce,
        String(timestamp),
      ]);

      if (!verifyEd25519Signature(dev.device_public_key, message, signature)) {
        return res.status(401).json({
          success: false,
          message: "Device signature verification failed.",
        });
      }

      // Layer 3: active trusted phone (ECDSA-P256)
      const phonesRes = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM devices
         WHERE user_id = $1 AND id != $2
           AND device_status = 'active' AND key_algorithm = 'ECDSA-P256'`,
        [user_id, device_id]
      );
      const phoneCount = phonesRes.rows[0]?.cnt ?? 0;

      // Layer 4: feature-flagged between TOTP credential and legacy voice credential
      const layer4Method = getLayer4Method();
      let layer4Enrolled = false;
      if (layer4Method === "totp") {
        const totpRes = await db.query<{ status: string }>(
          `SELECT status
           FROM totp_credentials
           WHERE user_id = $1 AND status = 'active'
           LIMIT 1`,
          [user_id]
        );
        layer4Enrolled = totpRes.rows.length > 0;
      } else {
        const voiceRes = await db.query<{ status: string; model_version: string }>(
          `SELECT status, model_version
           FROM voice_credentials
           WHERE user_id = $1 AND status = 'active'
           LIMIT 1`,
          [user_id]
        );
        layer4Enrolled = voiceRes.rows.length > 0;
      }

      // Layer 5: all 5 independent non-legacy biometric factors
      const l5Res = await db.query<{
        component: string;
        is_legacy: boolean;
        is_authoritative: boolean;
      }>(
        `SELECT component, is_legacy, is_authoritative
         FROM layer5_credentials
         WHERE user_id = $1
           AND status = 'active'
           AND is_legacy = FALSE
           AND is_authoritative = TRUE`,
        [user_id]
      );
      const enrolledSet = new Set(l5Res.rows.map((r) => r.component));
      const layer5Components: Record<string, boolean> = {};
      for (const comp of LAYER5_COMPONENTS) {
        layer5Components[comp] = enrolledSet.has(comp);
      }
      const layer5Complete = LAYER5_COMPONENTS.every((c) => enrolledSet.has(c));

      const nextServerLayer =
        phoneCount === 0
          ? "layer3"
          : !layer4Enrolled
            ? "layer4"
            : !layer5Complete
              ? "layer5"
              : "complete";

      // Issue short-lived enrollment flow token only when enrollment is incomplete
      let enrollmentToken: { token: string; expires_at: Date } | null = null;
      if (nextServerLayer !== "complete" || !dev.enrollment_completed_at) {
        const issued = await EnrollmentTokenModel.issue({
          userId: user_id,
          deviceId: device_id,
          purpose: "enrollment_flow",
          ttlSeconds: 1800,
        });
        if (issued) {
          enrollmentToken = { token: issued.token, expires_at: issued.expires_at };
        }
      }

      return res.status(200).json({
        success: true,
        data: {
          user_id,
          device_id,
          display_name: dev.display_name,
          layers: {
            layer1: true,
            layer2: "browser_local", // Stored in client IndexedDB; verified client-side
            layer3: phoneCount > 0,
            layer3_phone_count: phoneCount,
            layer4: layer4Enrolled,
            layer4_method: layer4Method,
            layer5: layer5Complete,
            layer5_components: layer5Components,
            layer5_experimental_rgb_disabled: true,
          },
          enrollment_completed: Boolean(dev.enrollment_completed_at) && nextServerLayer === "complete",
          enrollment_completed_at: dev.enrollment_completed_at,
          next_server_layer: nextServerLayer,
          enrollment_token: enrollmentToken,
        },
      });
    } catch (error) {
      console.error("[ENROLLMENT STATUS]", error);
      return res.status(500).json({
        success: false,
        message: "Unable to check enrollment status.",
      });
    }
  }

  /**
   * Marks signup enrollment complete ONLY after server verifies
   * L1 + L3 + L4 + all 5 L5 components are enrolled.
   * NEVER issues a Vault session.
   */
  static async completeSignup(req: Request, res: Response) {
    try {
      const flow = res.locals.flowAuth;
      if (!flow || flow.purpose !== "enrollment_flow") {
        return res.status(401).json({
          success: false,
          message: "Valid enrollment flow token required.",
        });
      }

      const { userId, deviceId, tokenId } = flow;

      const phoneRes = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM devices
         WHERE user_id = $1 AND id != $2
           AND device_status = 'active' AND key_algorithm = 'ECDSA-P256'`,
        [userId, deviceId]
      );
      if ((phoneRes.rows[0]?.cnt ?? 0) === 0) {
        return res.status(409).json({
          success: false,
          message: "Layer 3 trusted phone pairing is not complete.",
        });
      }

      if (isTotpLayer4()) {
        const totpRes = await db.query(
          `SELECT user_id FROM totp_credentials WHERE user_id = $1 AND status = 'active' LIMIT 1`,
          [userId]
        );
        if (totpRes.rows.length === 0) {
          return res.status(409).json({
            success: false,
            message: "Layer 4 TOTP authenticator enrollment is not complete.",
          });
        }
      } else {
        const voiceRes = await db.query(
          `SELECT user_id FROM voice_credentials WHERE user_id = $1 AND status = 'active' LIMIT 1`,
          [userId]
        );
        if (voiceRes.rows.length === 0) {
          return res.status(409).json({
            success: false,
            message: "Layer 4 voice enrollment is not complete.",
          });
        }
      }

      const l5Res = await db.query<{ cnt: number }>(
        `SELECT COUNT(DISTINCT component)::int AS cnt
         FROM layer5_credentials
         WHERE user_id = $1
           AND status = 'active'
           AND is_legacy = FALSE
           AND is_authoritative = TRUE
           AND component = ANY($2::varchar[])`,
        [userId, [...LAYER5_COMPONENTS]]
      );
      if ((l5Res.rows[0]?.cnt ?? 0) < LAYER5_COMPONENTS.length) {
        return res.status(409).json({
          success: false,
          message: `Layer 5 requires all ${LAYER5_COMPONENTS.length} biometric factors enrolled (left_eye, right_eye, left_palm, right_palm, signature).`,
        });
      }

      await db.query(
        `UPDATE users SET enrollment_completed_at = COALESCE(enrollment_completed_at, NOW()), updated_at = NOW()
         WHERE id = $1`,
        [userId]
      );

      await EnrollmentTokenModel.consume(tokenId);

      await AuthEventModel.create({
        user_id: userId,
        device_id: deviceId,
        event_type: "device_registered",
        result: "success",
        details: { stage: "five_layer_enrollment_complete" },
      });

      return res.status(200).json({
        success: true,
        message: "All five authentication layers enrolled. Please proceed to login.",
        data: { enrollment_completed: true, redirect_to: "login" },
      });
    } catch (error) {
      console.error("[ENROLLMENT COMPLETE]", error);
      return res.status(500).json({
        success: false,
        message: "Unable to complete enrollment.",
      });
    }
  }

  /**
   * Binds Layer 2 client-side face/liveness check to the active login challenge
   * using the laptop's Ed25519 signature.
   */
  static async confirmLayer2(req: Request, res: Response) {
    try {
      const { user_id, device_id, challenge_id, challenge, signature } = req.body ?? {};
      if (
        !isValidUUID(user_id) ||
        !isValidUUID(device_id) ||
        !isValidUUID(challenge_id) ||
        typeof challenge !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid Layer 2 confirmation payload.",
        });
      }

      const q = await db.query(
        `SELECT c.id, c.user_id, c.device_id, d.device_public_key, d.key_algorithm
         FROM auth_challenges c
         INNER JOIN devices d ON d.id = c.device_id AND d.user_id = c.user_id
         INNER JOIN users u ON u.id = c.user_id
         WHERE c.id = $1 AND c.user_id = $2 AND c.device_id = $3
           AND c.purpose = 'login'
           AND c.device_verified_at IS NOT NULL
           AND c.consumed_at IS NULL
           AND c.expires_at > NOW()
           AND d.device_status = 'active'
           AND u.status = 'active'
         LIMIT 1`,
        [challenge_id, user_id, device_id]
      );

      const row = q.rows[0];
      if (!row || row.key_algorithm !== "Ed25519") {
        return res.status(404).json({
          success: false,
          message: "Active login challenge not found.",
        });
      }

      const message = JSON.stringify([
        "ZEROKey-LAYER2-CONFIRM-v1",
        challenge_id,
        user_id,
        device_id,
        challenge,
        "layer2_passed",
      ]);

      if (!verifyEd25519Signature(row.device_public_key, message, signature)) {
        return res.status(401).json({
          success: false,
          message: "Device signature verification failed.",
        });
      }

      await db.query(
        `UPDATE auth_challenges
         SET layer2_verified_at = NOW()
         WHERE id = $1 AND consumed_at IS NULL AND expires_at > NOW()`,
        [challenge_id]
      );

      await AuthEventModel.create({
        user_id,
        device_id,
        event_type: "login_attempt",
        result: "success",
        details: { stage: "layer2_client_face_liveness_reported", challenge_id },
      });

      return res.status(200).json({
        success: true,
        message: "Layer 2 face verification recorded for this login challenge.",
        data: { layer2_verified: true, note: "Client-side RGB webcam verification." },
      });
    } catch (error) {
      console.error("[LAYER2 CONFIRM]", error);
      return res.status(500).json({
        success: false,
        message: "Unable to confirm Layer 2 verification.",
      });
    }
  }

  /**
   * Issues a short-lived login_flow token once Layer 3 trusted phone approves,
   * requiring laptop Ed25519 proof of device ownership.
   */
  static async issueLoginFlowToken(req: Request, res: Response) {
    try {
      const approvalId = String(req.params.approvalId ?? "");
      const { user_id, device_id, nonce, timestamp, signature } = req.body ?? {};

      if (
        !isValidUUID(approvalId) ||
        !isValidUUID(user_id) ||
        !isValidUUID(device_id) ||
        typeof nonce !== "string" ||
        !/^[A-Za-z0-9_-]{22,86}$/.test(nonce) ||
        !isFreshTimestamp(timestamp)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid login flow token request.",
        });
      }

      const r = await db.query(
        `SELECT a.id AS approval_id, c.id AS challenge_id, c.user_id,
                c.device_id AS requesting_device_id,
                target.device_public_key, target.key_algorithm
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
           AND target.device_status = 'active'
           AND phone.device_status = 'active'
           AND target.key_algorithm = 'Ed25519'
           AND phone.key_algorithm = 'ECDSA-P256'
           AND u.status = 'active'
         LIMIT 1`,
        [approvalId, user_id, device_id]
      );

      const row = r.rows[0];
      if (!row) {
        return res.status(403).json({
          success: false,
          message: "Approved login challenge (Layers 1–3) not found or expired.",
        });
      }

      const message = JSON.stringify([
        "ZEROKey-LOGIN-FLOW-TOKEN-v1",
        approvalId,
        row.challenge_id,
        user_id,
        device_id,
        nonce,
        String(timestamp),
      ]);

      if (!verifyEd25519Signature(row.device_public_key, message, signature)) {
        return res.status(401).json({
          success: false,
          message: "Laptop signature verification failed.",
        });
      }

      // Extend challenge expiration briefly to allow Layer 4 + 5 human interaction (5 min)
      await db.query(
        `UPDATE auth_challenges
         SET expires_at = GREATEST(expires_at, NOW() + INTERVAL '5 minutes')
         WHERE id = $1 AND consumed_at IS NULL`,
        [row.challenge_id]
      );

      const issued = await EnrollmentTokenModel.issue({
        userId: user_id,
        deviceId: device_id,
        purpose: "login_flow",
        challengeId: row.challenge_id,
        approvalId,
        ttlSeconds: 600,
      });

      if (!issued) {
        return res.status(500).json({
          success: false,
          message: "Unable to issue login flow token.",
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          approval_id: approvalId,
          challenge_id: row.challenge_id,
          flow_token: issued.token,
          expires_at: issued.expires_at,
          layer4_method: getLayer4Method(),
        },
      });
    } catch (error) {
      console.error("[LOGIN FLOW TOKEN]", error);
      return res.status(500).json({
        success: false,
        message: "Unable to issue login flow token.",
      });
    }
  }

  /**
   * Session logout / revocation
   */
  static async logout(req: Request, res: Response) {
    try {
      const auth = res.locals.auth;
      const revoked = await SessionModel.revoke(auth.sessionId, auth.userId);
      await AuthEventModel.create({
        user_id: auth.userId,
        device_id: auth.deviceId,
        event_type: "vault_lock",
        result: "success",
        details: { session_id: auth.sessionId, revoked },
      });
      return res.status(200).json({
        success: true,
        message: revoked ? "Session revoked and vault locked." : "Session already revoked.",
      });
    } catch (error) {
      console.error("[LOGOUT]", error);
      return res.status(500).json({ success: false, message: "Unable to revoke session." });
    }
  }

  /**
   * List active sessions for the authenticated user (never exposes token hashes).
   */
  static async listSessions(req: Request, res: Response) {
    try {
      const auth = res.locals.auth;
      const result = await db.query(
        `SELECT s.id, s.device_id, d.device_name, d.key_algorithm,
                s.created_at, s.last_used_at, s.expires_at,
                (s.id = $2) AS is_current
         FROM auth_sessions s
         INNER JOIN devices d ON d.id = s.device_id
         WHERE s.user_id = $1
           AND s.revoked_at IS NULL
           AND s.expires_at > NOW()
         ORDER BY s.created_at DESC`,
        [auth.userId, auth.sessionId]
      );
      return res.status(200).json({ success: true, data: result.rows });
    } catch (error) {
      console.error("[LIST SESSIONS]", error);
      return res.status(500).json({ success: false, message: "Unable to list active sessions." });
    }
  }

  static async revokeSession(req: Request, res: Response) {
    try {
      const auth = res.locals.auth;
      const sessionId = String(req.params.id ?? "");
      if (!isValidUUID(sessionId)) {
        return res.status(400).json({ success: false, message: "Invalid session ID." });
      }
      const revoked = await SessionModel.revoke(sessionId, auth.userId);
      if (!revoked) {
        return res.status(404).json({ success: false, message: "Session not found or already revoked." });
      }
      return res.status(200).json({ success: true, message: "Session revoked." });
    } catch (error) {
      console.error("[REVOKE SESSION]", error);
      return res.status(500).json({ success: false, message: "Unable to revoke session." });
    }
  }

  static async revokeOtherSessions(req: Request, res: Response) {
    try {
      const auth = res.locals.auth;
      const result = await db.query(
        `UPDATE auth_sessions
         SET revoked_at = NOW()
         WHERE user_id = $1 AND id != $2 AND revoked_at IS NULL
         RETURNING id`,
        [auth.userId, auth.sessionId]
      );
      return res.status(200).json({
        success: true,
        message: `Revoked ${result.rowCount ?? 0} other session(s).`,
        revoked_count: result.rowCount ?? 0,
      });
    } catch (error) {
      console.error("[REVOKE OTHERS]", error);
      return res.status(500).json({ success: false, message: "Unable to revoke other sessions." });
    }
  }
}
