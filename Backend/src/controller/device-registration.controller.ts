import { Request, Response } from "express";
import { db } from "../database/connection";
import { verify, createPublicKey } from "crypto";
import { EnrollmentTokenModel } from "../utils/enrollment-token";
import { getLayer4Method } from "../utils/layer4-config";

function isValidText(value: unknown, min: number, max: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length >= min &&
    value.trim().length <= max
  );
}

function decodeBase64Url(value: string): Buffer | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;

    const result = Buffer.from(value, "base64url");

    if (result.toString("base64url") !== value) return null;

    return result;
  } catch {
    return null;
  }
}

export class DeviceRegistrationController {
  static async register(req: Request, res: Response) {
    const client = await db.connect();

    try {
      const {
        display_name,
        device_name,
        device_public_key,
        nonce,
        signature,
      } = req.body;

      if (
        !isValidText(display_name, 2, 100) ||
        !isValidText(device_name, 2, 100) ||
        !isValidText(device_public_key, 1, 2000) ||
        typeof nonce !== "string" ||
        typeof signature !== "string"
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid registration details.",
        });
      }

      const nonceBuffer = decodeBase64Url(nonce);
      const signatureBuffer = decodeBase64Url(signature);

      if (
        !nonceBuffer ||
        nonceBuffer.length !== 32 ||
        !signatureBuffer ||
        signatureBuffer.length !== 64
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid cryptographic proof.",
        });
      }

      const publicKey = createPublicKey(device_public_key);

      if (publicKey.asymmetricKeyType !== "ed25519") {
        return res.status(400).json({
          success: false,
          message: "Only Ed25519 keys are supported.",
        });
      }

      const signedMessage = [
        "ZEROKey-DEVICE-REGISTRATION-v1",
        display_name.trim(),
        device_name.trim(),
        device_public_key,
        nonce,
      ].join(":");

      const valid = verify(
        null,
        Buffer.from(signedMessage, "utf8"),
        publicKey,
        signatureBuffer
      );

      if (!valid) {
        return res.status(401).json({
          success: false,
          message: "Device ownership verification failed.",
        });
      }

      await client.query("BEGIN");

      const existing = await client.query(
        `SELECT id FROM devices
         WHERE device_public_key = $1`,
        [device_public_key]
      );

      if (existing.rows.length > 0) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          success: false,
          message: "This device is already registered.",
        });
      }

      const userResult = await client.query(
        `INSERT INTO users (display_name)
         VALUES ($1)
         RETURNING id, display_name`,
        [display_name.trim()]
      );

      const user = userResult.rows[0];

      const deviceResult = await client.query(
        `INSERT INTO devices (
           user_id,
           device_name,
           device_public_key,
           key_algorithm,
           device_status
         )
         VALUES ($1, $2, $3, 'Ed25519', 'active')
         RETURNING id, device_name, device_status`,
        [
          user.id,
          device_name.trim(),
          device_public_key,
        ]
      );

      const device = deviceResult.rows[0];

      await client.query(
        `INSERT INTO auth_events (
           user_id, device_id, event_type, result, details
         )
         VALUES ($1, $2, 'device_registered', 'success', $3)`,
        [
          user.id,
          device.id,
          JSON.stringify({ layer: 1, method: "Ed25519" }),
        ]
      );

      await client.query("COMMIT");

      const flowToken = await EnrollmentTokenModel.issue({
        userId: user.id,
        deviceId: device.id,
        purpose: "enrollment_flow",
        ttlSeconds: 1800,
      });

      return res.status(201).json({
        success: true,
        message: "Device identity registered.",
        data: {
          user_id: user.id,
          display_name: user.display_name,
          device_id: device.id,
          device_name: device.device_name,
          device_status: device.device_status,
          layer4_method: getLayer4Method(),
          enrollment_token: flowToken
            ? { token: flowToken.token, expires_at: flowToken.expires_at }
            : null,
        },
      });
    } catch (error) {
      await client.query("ROLLBACK");

      console.error("[DEVICE REGISTRATION]", error);

      return res.status(500).json({
        success: false,
        message: "Device registration failed.",
      });
    } finally {
      client.release();
    }
  }
}