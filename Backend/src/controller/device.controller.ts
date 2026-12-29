
import { Request, Response } from "express";
import { db } from "../database/connection";

// ==========================================
// VALIDATION
// ==========================================

function isValidUUID(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

// ==========================================
// AUTHENTICATED DEVICE CONTROLLER
// ==========================================

// Requires authentication middleware to set:
// res.locals.auth = { userId: "..." }

export class DeviceController {

  // ========================================
  // GET USER DEVICES
  // ========================================

  static async getDevices(req: Request, res: Response) {
    try {
      const userId = res.locals.auth?.userId;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Authentication required.",
        });
      }

      const query = `
        SELECT
          id,
          device_name,
          key_algorithm,
          device_status,
          registered_at,
          last_seen_at
        FROM devices
        WHERE user_id = $1
        ORDER BY registered_at DESC;
      `;

      const result = await db.query(query, [userId]);

      return res.status(200).json({
        success: true,
        count: result.rows.length,
        devices: result.rows,
      });

    } catch (error) {
      console.error("[DEVICE] Retrieval failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to retrieve devices.",
      });
    }
  }

  // ========================================
  // GET SINGLE DEVICE
  // ========================================

  static async getDevice(req: Request, res: Response) {
    try {
      const userId = res.locals.auth?.userId;
      const id = req.params.id;

      if (typeof id !== "string") {
        return res.status(400).json({
          success: false,
          message: "Invalid device ID"
        });
      }

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Authentication required.",
        });
      }

      if (!isValidUUID(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid device ID.",
        });
      }

      const query = `
        SELECT
          id,
          device_name,
          key_algorithm,
          device_status,
          registered_at,
          last_seen_at
        FROM devices
        WHERE id = $1
          AND user_id = $2
        LIMIT 1;
      `;

      const result = await db.query(query, [id, userId]);

      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Device not found.",
        });
      }

      return res.status(200).json({
        success: true,
        device: result.rows[0],
      });

    } catch (error) {
      console.error("[DEVICE] Device lookup failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to retrieve device.",
      });
    }
  }

  // ========================================
  // REVOKE DEVICE
  // ========================================

  static async revokeDevice(req: Request, res: Response) {
    const client = await db.connect();

    try {
      const userId = res.locals.auth?.userId;
      const id = req.params.id;

      if (typeof id !== "string") {
        return res.status(400).json({
          success: false,
          message: "Invalid device ID"
        });
      }

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Authentication required.",
        });
      }

      if (!isValidUUID(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid device ID.",
        });
      }

      await client.query("BEGIN");

      // Revoke only a device owned by this user
      const revokeQuery = `
        UPDATE devices
        SET device_status = 'revoked'
        WHERE id = $1
          AND user_id = $2
          AND device_status != 'revoked'
        RETURNING id, device_name, device_status;
      `;

      const result = await client.query(
        revokeQuery,
        [id, userId]
      );

      if (result.rows.length === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          success: false,
          message: "Device not found or already revoked.",
        });
      }

      // Invalidate outstanding challenges for this device
      await client.query(
        `
        UPDATE auth_challenges
        SET consumed_at = NOW()
        WHERE device_id = $1
          AND consumed_at IS NULL;
        `,
        [id]
      );

      // Expire pending approvals involving this device
      await client.query(
        `
        UPDATE device_approvals a
        SET approval_status = 'expired'
        WHERE a.approval_status = 'pending'
          AND (
            a.approver_device_id = $1
            OR a.challenge_id IN (
              SELECT id
              FROM auth_challenges
              WHERE device_id = $1
            )
          );
        `,
        [id]
      );

      // Revoke active sessions for this device
      await client.query(
        `
        UPDATE auth_sessions
        SET revoked_at = NOW()
        WHERE device_id = $1
          AND revoked_at IS NULL;
        `,
        [id]
      );

      // Record security event
      await client.query(
        `
        INSERT INTO auth_events (
          user_id,
          device_id,
          event_type,
          result,
          details
        )
        VALUES ($1, $2, 'device_revoked', 'success', $3);
        `,
        [
          userId,
          id,
          JSON.stringify({
            action: "device_revocation",
            source: "authenticated_user",
          }),
        ]
      );

      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        message: "Device revoked successfully.",
        device: result.rows[0],
      });

    } catch (error) {
      await client.query("ROLLBACK");

      console.error("[DEVICE] Revocation failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to revoke device.",
      });

    } finally {
      client.release();
    }
  }
}
