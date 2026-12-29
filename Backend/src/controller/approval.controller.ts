
import { Request, Response } from "express";
import {
  createPublicKey,
  verify,
} from "crypto";

import { db } from "../database/connection";
import { ApprovalModel } from "../models/approval.model";
import { AuthEventModel } from "../models/auth-event.model";
import { parseEd25519PublicKey } from "../utils/crypto-helpers";

// ==========================================
// VALIDATION
// ==========================================

function isValidUUID(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

function decodeSignature(value: unknown): Buffer | null {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    return null;
  }

  const signature = Buffer.from(value, "base64url");

  // ECDSA DER signatures have variable length.
  if (
    signature.length < 8 ||
    signature.length > 128 ||
    signature.toString("base64url") !== value
  ) {
    return null;
  }

  return signature;
}

// Supports PEM and raw Base64 Ed25519 public keys.
function getPhonePublicKey(value: string) {
  if (typeof value !== "string") {
    throw new Error("Invalid phone public key");
  }

  const der = Buffer.from(value, "base64url");

  if (
    der.length < 64 ||
    der.length > 2000 ||
    der.toString("base64url") !== value
  ) {
    throw new Error("Invalid phone public key encoding");
  }

  const publicKey = createPublicKey({
    key: der,
    format: "der",
    type: "spki",
  });

  if (
    publicKey.asymmetricKeyType !== "ec" ||
    publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  ) {
    throw new Error("Phone must use ECDSA-P256");
  }

  return publicKey;
}

// ==========================================
// APPROVAL CONTROLLER
// ==========================================

export class ApprovalController {

  // ========================================
  // GET PENDING APPROVALS
  // ========================================

  static async getPending(req: Request, res: Response) {
    try {
      const auth = res.locals.auth;

      const query = `
        SELECT
          a.id AS approval_id,
          a.challenge_id,
          a.created_at,
          target.id AS requesting_device_id,
          target.device_name AS requesting_device_name,
          c.expires_at
        FROM device_approvals a
        INNER JOIN auth_challenges c
          ON c.id = a.challenge_id
        INNER JOIN devices target
          ON target.id = c.device_id
        INNER JOIN devices phone
          ON phone.id = a.approver_device_id
        INNER JOIN users u
          ON u.id = c.user_id
        WHERE a.approver_device_id = $1
          AND c.user_id = $2
          AND phone.user_id = u.id
          AND phone.device_status = 'active'
          AND target.device_status = 'active'
          AND u.status = 'active'
          AND a.approval_status = 'pending'
          AND c.device_verified_at IS NOT NULL
          AND c.consumed_at IS NULL
          AND c.expires_at > NOW()
        ORDER BY a.created_at DESC;
      `;

      const result = await db.query(query, [
        auth.deviceId,
        auth.userId,
      ]);

      return res.status(200).json({
        success: true,
        data: result.rows,
      });

    } catch (error) {
      console.error("[APPROVAL] Fetch failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to fetch approval requests.",
      });
    }
  }

  // ========================================
  // GET LOGIN APPROVAL STATUS (LAPTOP)
  // ========================================

  static async getStatus(req: Request, res: Response) {
    try {
      const id = req.params.id;
      const deviceId = req.query.device_id;

      if (!isValidUUID(id) || !isValidUUID(deviceId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid approval or device ID.",
        });
      }

      const query = `
        SELECT
          a.id AS approval_id,
          CASE
            WHEN a.approval_status = 'rejected'
              THEN 'rejected'
            WHEN c.consumed_at IS NOT NULL
              OR c.expires_at <= NOW()
              OR target.device_status != 'active'
              OR u.status != 'active'
              THEN 'expired'
            ELSE a.approval_status
          END AS status
        FROM device_approvals a
        INNER JOIN auth_challenges c
          ON c.id = a.challenge_id
        INNER JOIN devices target
          ON target.id = c.device_id
        INNER JOIN users u
          ON u.id = c.user_id
        WHERE a.id = $1
          AND c.device_id = $2
          AND c.purpose = 'login'
          AND c.device_verified_at IS NOT NULL
        LIMIT 1;
      `;

      const result = await db.query(query, [id, deviceId]);

      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Approval request not found.",
        });
      }

      return res.status(200).json({
        success: true,
        data: result.rows[0],
      });

    } catch (error) {
      console.error("[APPROVAL] Status check failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to check approval status.",
      });
    }
  }

  // ========================================
  // APPROVE LOGIN REQUEST
  // ========================================

  static async approve(req: Request, res: Response) {
    try {
      const id = req.params.id;
      const approverDeviceId = req.body?.approver_device_id;
      const signature = decodeSignature(req.body?.signature);

      if (
        !isValidUUID(id) ||
        !isValidUUID(approverDeviceId) ||
        !signature
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid approval payload.",
        });
      }

      const query = `
        SELECT
          a.id,
          a.challenge_id,
          a.approver_device_id,
          a.approval_status,
          c.user_id,
          c.device_id AS requesting_device_id,
          c.purpose,
          c.device_verified_at,
          c.expires_at,
          d.device_public_key,
          d.key_algorithm
        FROM device_approvals a
        INNER JOIN auth_challenges c
          ON c.id = a.challenge_id
        INNER JOIN devices d
          ON d.id = a.approver_device_id
        INNER JOIN devices target
          ON target.id = c.device_id
        INNER JOIN users u
          ON u.id = c.user_id
        WHERE a.id = $1
          AND a.approver_device_id = $2
          AND c.user_id = d.user_id
          AND d.device_status = 'active'
          AND target.device_status = 'active'
          AND u.status = 'active'
          AND d.key_algorithm = 'ECDSA-P256'
          AND a.approval_status = 'pending'
          AND c.purpose = 'login'
          AND c.device_verified_at IS NOT NULL
          AND c.consumed_at IS NULL
          AND c.expires_at > NOW()
        LIMIT 1;
      `;

      const result = await db.query(query, [id, approverDeviceId]);

      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Approval request unavailable or unauthorized.",
        });
      }

      const approval = result.rows[0];

      const signedMessage = JSON.stringify([
        "ZEROKey-APPROVAL-v1",
        approval.id,
        approval.challenge_id,
        approval.user_id,
        approval.requesting_device_id,
        approverDeviceId,
        "login",
        "approve",
      ]);

      let signatureValid = false;

      try {
        const publicKey = getPhonePublicKey(approval.device_public_key);

        signatureValid = verify(
          "sha256",
          Buffer.from(signedMessage, "utf8"),
          {
            key: publicKey,
            dsaEncoding: "der",
          },
          signature
        );
      } catch {
        signatureValid = false;
      }

      if (!signatureValid) {
        await AuthEventModel.create({
          user_id: approval.user_id,
          device_id: approverDeviceId,
          event_type: "device_approval",
          result: "failure",
          details: {
            approval_id: id,
            reason: "invalid_phone_signature",
          },
        });

        return res.status(401).json({
          success: false,
          message: "Phone signature verification failed.",
        });
      }

      const updated = await ApprovalModel.approveVerified(
        id,
        approverDeviceId,
        signature
      );

      if (!updated) {
        return res.status(409).json({
          success: false,
          message: "Approval already processed or expired.",
        });
      }

      await AuthEventModel.create({
        user_id: approval.user_id,
        device_id: approverDeviceId,
        event_type: "device_approval",
        result: "success",
        details: {
          approval_id: id,
          requesting_device_id: approval.requesting_device_id,
        },
      });

      return res.status(200).json({
        success: true,
        message: "Trusted device approval successful.",
        data: {
          approval_id: updated.id,
          approval_status: updated.approval_status,
          next_step: "laptop_final_confirmation",
        },
      });

    } catch (error) {
      console.error("[APPROVAL] Approval failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to process approval.",
      });
    }
  }

  // ========================================
  // REQUEST FINAL LAPTOP CHALLENGE
  // ========================================

  static async getFinalChallenge(req: Request, res: Response) {
    try {
      const id = req.params.id;
      const { device_id, nonce, signature: encodedSignature } = req.body;

      if (!isValidUUID(id) || !isValidUUID(device_id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid approval or device ID.",
        });
      }

      if (
        typeof nonce !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(nonce) ||
        Buffer.from(nonce, "base64url").length !== 32 ||
        Buffer.from(nonce, "base64url").toString("base64url") !== nonce
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid nonce.",
        });
      }

      if (
        typeof encodedSignature !== "string" ||
        !/^[A-Za-z0-9_-]{86}$/.test(encodedSignature)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid Ed25519 signature.",
        });
      }

      const signature = Buffer.from(encodedSignature, "base64url");

      if (
        signature.length !== 64 ||
        signature.toString("base64url") !== encodedSignature
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid Ed25519 signature encoding.",
        });
      }

      const result = await db.query(
        `
        SELECT
          a.id AS approval_id,
          a.challenge_id,
          a.approval_status,
          c.user_id,
          c.device_id AS requesting_device_id,
          target.device_public_key
        FROM device_approvals a
        INNER JOIN auth_challenges c ON c.id = a.challenge_id
        INNER JOIN devices target ON target.id = c.device_id
        INNER JOIN devices phone ON phone.id = a.approver_device_id
        INNER JOIN users u ON u.id = c.user_id
        WHERE a.id = $1
          AND c.device_id = $2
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
        `,
        [id, device_id]
      );

      const approval = result.rows[0];

      if (!approval) {
        return res.status(404).json({
          success: false,
          message: "Approved login request unavailable or expired.",
        });
      }

      const message = JSON.stringify([
        "ZEROKey-FINAL-CHALLENGE-REQUEST-v1",
        approval.approval_id,
        approval.challenge_id,
        approval.user_id,
        approval.requesting_device_id,
        nonce,
        "login",
        "request_final_challenge",
      ]);

      const valid = verify(
        null,
        Buffer.from(message, "utf8"),
        parseEd25519PublicKey(approval.device_public_key),
        signature
      );

      if (!valid) {
        return res.status(401).json({
          success: false,
          message: "Laptop signature verification failed.",
        });
      }

      const finalChallenge = await ApprovalModel.issueFinalChallenge(id);

      if (!finalChallenge) {
        return res.status(409).json({
          success: false,
          message: "Final challenge already issued, unavailable, or expired.",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Final laptop challenge issued.",
        data: finalChallenge,
      });
    } catch (error) {
      console.error("[APPROVAL] Final challenge request failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to issue final challenge.",
      });
    }
  }

  // ========================================
  // REJECT LOGIN REQUEST
  // ========================================

  static async reject(req: Request, res: Response) {
    try {
      const auth = res.locals.auth;
      const id = req.params.id;

      if (!isValidUUID(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid approval ID.",
        });
      }

      const rejected = await ApprovalModel.reject(
        id,
        auth.deviceId
      );

      if (!rejected) {
        return res.status(404).json({
          success: false,
          message: "Approval request unavailable or already processed.",
        });
      }

      await AuthEventModel.create({
        user_id: auth.userId,
        device_id: auth.deviceId,
        event_type: "device_rejection",
        result: "success",
        details: {
          approval_id: id,
        },
      });

      return res.status(200).json({
        success: true,
        message: "Login request rejected.",
        data: {
          approval_status: rejected.approval_status,
        },
      });

    } catch (error) {
      console.error("[APPROVAL] Rejection failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to reject approval.",
      });
    }
  }
}
