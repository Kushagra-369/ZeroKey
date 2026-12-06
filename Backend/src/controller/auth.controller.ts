
import { Request, Response } from "express";
import { db } from "../database/connection";
import { ChallengeModel } from "../models/challenge.model";
import { AuthEventModel } from "../models/auth-event.model";
import { ApprovalModel } from "../models/approval.model";
import { verify } from "crypto";

// ==========================================
// VALIDATION
// ==========================================

function isValidUUID(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function decodeSignature(value: string): Buffer | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) {
      return null;
    }

    const signature = Buffer.from(value, "base64url");

    if (
      signature.length !== 64 ||
      signature.toString("base64url") !== value
    ) {
      return null;
    }

    return signature;
  } catch {
    return null;
  }
}

// ==========================================
// AUTH CONTROLLER
// ==========================================

export class AuthController {

  // ========================================
  // INITIATE LOGIN
  // ========================================

  static async initiateLogin(req: Request, res: Response) {
    try {
      const { user_id, device_id } = req.body;

      if (
        typeof user_id !== "string" ||
        typeof device_id !== "string" ||
        !isValidUUID(user_id) ||
        !isValidUUID(device_id)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid user or device ID.",
        });
      }

      const activeChallenges =
        await ChallengeModel.countActive(device_id);

      if (activeChallenges >= 5) {
        return res.status(429).json({
          success: false,
          message: "Too many pending authentication challenges.",
        });
      }

      const challenge = await ChallengeModel.create({
        user_id,
        device_id,
        purpose: "login",
        expires_in_seconds: 120,
      });

      if (!challenge) {
        return res.status(403).json({
          success: false,
          message: "Device is not authorized for login.",
        });
      }

      await AuthEventModel.create({
        user_id,
        device_id,
        event_type: "login_attempt",
        result: "success",
        details: {
          stage: "challenge_issued",
          challenge_id: challenge.id,
        },
      });

      return res.status(201).json({
        success: true,
        message: "Authentication challenge generated.",
        data: {
          challenge_id: challenge.id,
          challenge: challenge.challenge,
          expires_at: challenge.expires_at,
          purpose: "login",
        },
      });

    } catch (error) {
      console.error("[AUTH] Login initiation failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to initiate authentication.",
      });
    }
  }

  // ========================================
  // VERIFY DEVICE SIGNATURE
  // ========================================

  static async verifyDevice(req: Request, res: Response) {
    try {
      const {
        user_id,
        device_id,
        challenge_id,
        challenge,
        signature,
      } = req.body;

      if (
        typeof user_id !== "string" ||
        typeof device_id !== "string" ||
        typeof challenge_id !== "string" ||
        typeof challenge !== "string" ||
        typeof signature !== "string" ||
        !isValidUUID(user_id) ||
        !isValidUUID(device_id) ||
        !isValidUUID(challenge_id)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid authentication payload.",
        });
      }

      const decodedSignature = decodeSignature(signature);

      if (!decodedSignature) {
        return res.status(400).json({
          success: false,
          message: "Invalid signature encoding.",
        });
      }

      // Retrieve challenge and registered public key
      const query = `
        SELECT
          c.id,
          c.user_id,
          c.device_id,
          c.expires_at,
          c.consumed_at,
          d.device_public_key,
          d.key_algorithm,
          d.device_status,
          u.status AS user_status

        FROM auth_challenges c

        INNER JOIN devices d
          ON d.id = c.device_id
          AND d.user_id = c.user_id

        INNER JOIN users u
          ON u.id = c.user_id

        WHERE c.id = $1
          AND c.user_id = $2
          AND c.device_id = $3
          AND c.purpose = 'login'
          AND c.consumed_at IS NULL
          AND c.expires_at > NOW()
          AND d.device_status = 'active'
          AND u.status = 'active'

        LIMIT 1;
      `;

      const result = await db.query(query, [
        challenge_id,
        user_id,
        device_id,
      ]);

      if (result.rows.length === 0) {
        return res.status(401).json({
          success: false,
          message: "Challenge expired, consumed or unauthorized.",
        });
      }

      const device = result.rows[0];

      // Current implementation supports Ed25519 only
      if (device.key_algorithm !== "Ed25519") {
        return res.status(400).json({
          success: false,
          message: "Unsupported device key algorithm.",
        });
      }

      // Bind signature to the exact authentication context
      const signedMessage = [
        challenge_id,
        user_id,
        device_id,
        "login",
        challenge,
      ].join(":");

      let signatureValid = false;

      try {
        signatureValid = verify(
          null,
          Buffer.from(signedMessage, "utf8"),
          device.device_public_key,
          decodedSignature
        );
      } catch {
        signatureValid = false;
      }

      if (!signatureValid) {
        await AuthEventModel.create({
          user_id,
          device_id,
          event_type: "login_failure",
          result: "failure",
          details: {
            reason: "invalid_device_signature",
          },
        });

        return res.status(401).json({
          success: false,
          message: "Device signature verification failed.",
        });
      }

      // Consume only after successful signature verification
      const verified = await ChallengeModel.markDeviceVerified(
        challenge_id,
        user_id,
        device_id,
        challenge
      );

      if (!verified) {
        return res.status(401).json({
          success: false,
          message: "Challenge verification failed or already processed.",
        });
      }

      // Find every active trusted phone belonging to this user.
      const trustedPhones = await db.query(
        `SELECT id
         FROM devices
         WHERE user_id = $1
           AND id != $2
           AND device_status = 'active'
           AND key_algorithm = 'ECDSA-P256'`,
        [user_id, device_id]
      );

      if (trustedPhones.rows.length === 0) {
        return res.status(409).json({
          success: false,
          message: "No active trusted phone is registered.",
        });
      }

      // Create one approval request per trusted phone.
      const approvalRequests = [];

      for (const phone of trustedPhones.rows) {
        const approval = await ApprovalModel.create({
          challenge_id,
          approver_device_id: phone.id,
        });

        if (approval) {
          approvalRequests.push({
            approval_id: approval.id,
            approver_device_id: phone.id,
          });
        }
      }

      if (approvalRequests.length === 0) {
        return res.status(409).json({
          success: false,
          message: "Could not create trusted-phone approval requests.",
        });
      }

      await AuthEventModel.create({
        user_id,
        device_id,
        event_type: "login_attempt",
        result: "success",
        details: {
          stage: "device_signature_verified",
        },
      });

      return res.status(200).json({
        success: true,
        message: "Device cryptographic verification successful.",
        data: {
          device_verified: true,
          challenge_consumed: false,
          next_step: "trusted_device_approval",
          approval_requests: approvalRequests,
        },
      });

    } catch (error) {
      console.error("[AUTH] Device verification failed:", error);

      return res.status(500).json({
        success: false,
        message: "Authentication verification failed.",
      });
    }
  }
}
