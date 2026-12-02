
import { Request, Response } from "express";
import {
  createPublicKey,
  verify,
} from "crypto";

import { db } from "../database/connection";
import { ApprovalModel } from "../models/approval.model";
import { AuthEventModel } from "../models/auth-event.model";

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

  if (
    signature.length !== 64 ||
    signature.toString("base64url") !== value
  ) {
    return null;
  }

  return signature;
}

// Supports PEM and raw Base64 Ed25519 public keys.
function getEd25519PublicKey(value: string) {
  if (typeof value !== "string") {
    throw new Error("Invalid public key");
  }

  if (value.includes("BEGIN PUBLIC KEY")) {
    return createPublicKey(value);
  }

  const raw = Buffer.from(value, "base64");

  if (
    raw.length !== 32 ||
    raw.toString("base64") !== value
  ) {
    throw new Error("Unsupported public key format");
  }

  const prefix = Buffer.from(
    "302a300506032b6570032100",
    "hex"
  );

  return createPublicKey({
    key: Buffer.concat([prefix, raw]),
    format: "der",
    type: "spki",
  });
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
  // APPROVE LOGIN REQUEST
  // ========================================

  static async approve(req: Request, res: Response) {
    try {
      const auth = res.locals.auth;
      const id = req.params.id;
      const signature = decodeSignature(req.body?.signature);

      if (!isValidUUID(id) || !signature) {
        return res.status(400).json({
          success: false,
          message: "Invalid approval payload.",
        });
      }

      // Retrieve and validate trusted phone.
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
          AND c.user_id = $3
          AND d.user_id = u.id
          AND d.device_status = 'active'
          AND target.device_status = 'active'
          AND u.status = 'active'
          AND d.key_algorithm = 'Ed25519'
          AND a.approval_status = 'pending'
          AND c.purpose = 'login'
          AND c.device_verified_at IS NOT NULL
          AND c.consumed_at IS NULL
          AND c.expires_at > NOW()
        LIMIT 1;
      `;

      const result = await db.query(query, [
        id,
        auth.deviceId,
        auth.userId,
      ]);

      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Approval request unavailable or unauthorized.",
        });
      }

      const approval = result.rows[0];

      // Exact message signed by the trusted phone.
      const signedMessage = JSON.stringify([
        "ZEROKey-APPROVAL-v1",
        approval.id,
        approval.challenge_id,
        approval.user_id,
        approval.requesting_device_id,
        auth.deviceId,
        "login",
        "approve",
      ]);

      let signatureValid = false;

      try {
        const publicKey = getEd25519PublicKey(
          approval.device_public_key
        );

        signatureValid =
          publicKey.asymmetricKeyType === "ed25519" &&
          verify(
            null,
            Buffer.from(signedMessage, "utf8"),
            publicKey,
            signature
          );

      } catch {
        signatureValid = false;
      }

      if (!signatureValid) {
        await AuthEventModel.create({
          user_id: auth.userId,
          device_id: auth.deviceId,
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

      // Store approval only after signature verification.
      const updated = await ApprovalModel.approveVerified(
        id,
        auth.deviceId,
        signature
      );

      if (!updated) {
        return res.status(409).json({
          success: false,
          message: "Approval already processed or expired.",
        });
      }

      // Issue fresh challenge for final laptop confirmation.
      const finalChallenge =
        await ApprovalModel.issueFinalChallenge(id);

      if (!finalChallenge) {
        console.error(
          "[APPROVAL] Phone approved, but final challenge issuance failed:",
          id
        );

        return res.status(503).json({
          success: false,
          message: "Phone approval succeeded, but final challenge could not be issued. Retry final challenge issuance.",
          data: {
            approval_id: updated.id,
            approval_status: updated.approval_status,
          },
        });
      }

      await AuthEventModel.create({
        user_id: auth.userId,
        device_id: auth.deviceId,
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
          final_challenge: finalChallenge.challenge,
          final_challenge_expires_at: finalChallenge.expires_at,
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
