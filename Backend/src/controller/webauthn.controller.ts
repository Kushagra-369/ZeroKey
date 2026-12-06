
import { Request, Response } from "express";
import { db } from "../database/connection";
import { verify as verifySignature } from "crypto";

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";

import type {
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
  WebAuthnCredential,
} from "@simplewebauthn/server";

const rpName = process.env.WEBAUTHN_RP_NAME || "ZeroKey";
const rpID = process.env.WEBAUTHN_RP_ID || "localhost";
const origin = process.env.WEBAUTHN_ORIGIN || "http://localhost:5173";

function decodeSignature(value: unknown): Buffer | null {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) return null;

  try {
    const decoded = Buffer.from(value, "base64url");

    if (
      decoded.length !== 64 ||
      decoded.toString("base64url") !== value
    ) return null;

    return decoded;
  } catch {
    return null;
  }
}

function verifyDeviceProof(
  publicKey: string,
  signature: unknown,
  purpose: string,
  userId: string,
  deviceId: string,
  challenge: string
): boolean {
  const decoded = decodeSignature(signature);
  if (!decoded) return false;

  const message = JSON.stringify([
    "ZEROKey-WEBAUTHN-v1",
    purpose,
    userId,
    deviceId,
    challenge,
  ]);

  try {
    return verifySignature(
      null,
      Buffer.from(message, "utf8"),
      publicKey,
      decoded
    );
  } catch {
    return false;
  }
}

async function getActiveDevice(userId: string, deviceId: string) {
  const result = await db.query(
    `SELECT d.id, d.user_id, d.device_public_key,
            d.device_status, u.status AS user_status,
            u.display_name
     FROM devices d
     JOIN users u ON u.id = d.user_id
     WHERE d.id = $1 AND d.user_id = $2
     LIMIT 1`,
    [deviceId, userId]
  );

  const device = result.rows[0];

  if (
    !device ||
    device.device_status !== "active" ||
    device.user_status !== "active"
  ) return null;

  return device;
}

async function saveChallenge(
  userId: string,
  deviceId: string,
  challenge: string,
  purpose: "registration" | "authentication"
) {
  await db.query(
    `UPDATE webauthn_challenges
     SET consumed_at = NOW()
     WHERE user_id = $1
       AND device_id = $2
       AND purpose = $3
       AND consumed_at IS NULL`,
    [userId, deviceId, purpose]
  );

  await db.query(
    `INSERT INTO webauthn_challenges
     (user_id, device_id, challenge, purpose, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + INTERVAL '3 minutes')`,
    [userId, deviceId, challenge, purpose]
  );
}

async function getValidChallenge(
  userId: string,
  deviceId: string,
  purpose: "registration" | "authentication"
) {
  const result = await db.query(
    `SELECT id, challenge
     FROM webauthn_challenges
     WHERE user_id = $1
       AND device_id = $2
       AND purpose = $3
       AND consumed_at IS NULL
       AND expires_at > NOW()
     ORDER BY created_at DESC
     LIMIT 1`,
    [userId, deviceId, purpose]
  );

  return result.rows[0] ?? null;
}

async function consumeChallenge(id: string): Promise<boolean> {
  const result = await db.query(
    `UPDATE webauthn_challenges
     SET consumed_at = NOW()
     WHERE id = $1
       AND consumed_at IS NULL
       AND expires_at > NOW()
     RETURNING id`,
    [id]
  );

  return result.rowCount === 1;
}

export class WebAuthnController {

  // ==========================================
  // REGISTRATION OPTIONS
  // ==========================================

  static async registrationOptions(req: Request, res: Response) {
    try {
      const { user_id, device_id } = req.body;

      if (
        typeof user_id !== "string" ||
        typeof device_id !== "string"
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid identity.",
        });
      }

      const device = await getActiveDevice(user_id, device_id);

      if (!device) {
        return res.status(403).json({
          success: false,
          message: "Device is not authorized.",
        });
      }

      const existing = await db.query(
        `SELECT credential_id, transports
         FROM webauthn_credentials
         WHERE user_id = $1`,
        [user_id]
      );

      const options = await generateRegistrationOptions({
        rpName,
        rpID,
        userID: new TextEncoder().encode(user_id),
        userName: user_id,
        userDisplayName: device.display_name,
        attestationType: "none",
        timeout: 60000,
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          residentKey: "required",
          userVerification: "required",
        },
        excludeCredentials: existing.rows.map((row) => ({
          id: row.credential_id,
          transports: row.transports,
        })),
      });

      await saveChallenge(
        user_id,
        device_id,
        options.challenge,
        "registration"
      );

      return res.status(200).json({
        success: true,
        options,
      });

    } catch (error) {
      console.error("[WEBAUTHN] Registration options:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to generate registration options.",
      });
    }
  }

  // ==========================================
  // VERIFY REGISTRATION
  // ==========================================

  static async verifyRegistration(req: Request, res: Response) {
    try {
      const {
        user_id,
        device_id,
        response,
        device_signature,
      } = req.body;

      if (
        typeof user_id !== "string" ||
        typeof device_id !== "string" ||
        !response ||
        typeof response !== "object"
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid registration response.",
        });
      }

      const device = await getActiveDevice(user_id, device_id);

      if (!device) {
        return res.status(403).json({
          success: false,
          message: "Device is not authorized.",
        });
      }

      const pending = await getValidChallenge(
        user_id,
        device_id,
        "registration"
      );

      if (!pending) {
        return res.status(401).json({
          success: false,
          message: "Registration challenge expired.",
        });
      }

      if (!verifyDeviceProof(
        device.device_public_key,
        device_signature,
        "registration",
        user_id,
        device_id,
        pending.challenge
      )) {
        return res.status(401).json({
          success: false,
          message: "Layer 1 device proof failed.",
        });
      }

      const verification = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });

      if (!verification.verified) {
        return res.status(400).json({
          success: false,
          message: "Biometric registration could not be verified.",
        });
      }

      const info = verification.registrationInfo;
      const credential = info.credential;

      const consumed = await consumeChallenge(pending.id);

      if (!consumed) {
        return res.status(409).json({
          success: false,
          message: "Registration challenge already used.",
        });
      }

      await db.query(
        `INSERT INTO webauthn_credentials
         (user_id, device_id, credential_id, public_key, counter, transports)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          user_id,
          device_id,
          credential.id,
          Buffer.from(credential.publicKey),
          credential.counter,
          credential.transports ?? [],
        ]
      );

      return res.status(201).json({
        success: true,
        message: "Layer 2 authenticator registered.",
        data: {
          verified: true,
          user_verified: info.userVerified,
          next_layer: 3,
        },
      });

    } catch (error) {
      console.error("[WEBAUTHN] Registration verification:", error);

      return res.status(500).json({
        success: false,
        message: "Biometric registration failed.",
      });
    }
  }

  // ==========================================
  // AUTHENTICATION OPTIONS
  // ==========================================

  static async authenticationOptions(req: Request, res: Response) {
    try {
      const { user_id, device_id } = req.body;

      if (
        typeof user_id !== "string" ||
        typeof device_id !== "string"
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid identity.",
        });
      }

      const device = await getActiveDevice(user_id, device_id);

      if (!device) {
        return res.status(403).json({
          success: false,
          message: "Device is not authorized.",
        });
      }

      const credentials = await db.query(
        `SELECT credential_id, transports
         FROM webauthn_credentials
         WHERE user_id = $1 AND device_id = $2`,
        [user_id, device_id]
      );

      if (credentials.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "No authenticator registered for this device.",
        });
      }

      const options = await generateAuthenticationOptions({
        rpID,
        timeout: 60000,
        userVerification: "required",
        allowCredentials: credentials.rows.map((row) => ({
          id: row.credential_id,
          transports: row.transports,
        })),
      });

      await saveChallenge(
        user_id,
        device_id,
        options.challenge,
        "authentication"
      );

      return res.status(200).json({
        success: true,
        options,
      });

    } catch (error) {
      console.error("[WEBAUTHN] Authentication options:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to generate authentication options.",
      });
    }
  }

  // ==========================================
  // VERIFY AUTHENTICATION
  // ==========================================

  static async verifyAuthentication(req: Request, res: Response) {
    try {
      const {
        user_id,
        device_id,
        response,
        device_signature,
      } = req.body;

      if (
        typeof user_id !== "string" ||
        typeof device_id !== "string" ||
        !response ||
        typeof response !== "object"
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid authentication response.",
        });
      }

      const device = await getActiveDevice(user_id, device_id);

      if (!device) {
        return res.status(403).json({
          success: false,
          message: "Device is not authorized.",
        });
      }

      const pending = await getValidChallenge(
        user_id,
        device_id,
        "authentication"
      );

      if (!pending) {
        return res.status(401).json({
          success: false,
          message: "Authentication challenge expired.",
        });
      }

      if (!verifyDeviceProof(
        device.device_public_key,
        device_signature,
        "authentication",
        user_id,
        device_id,
        pending.challenge
      )) {
        return res.status(401).json({
          success: false,
          message: "Layer 1 device proof failed.",
        });
      }

      const credentialResult = await db.query(
        `SELECT credential_id, public_key, counter, transports
         FROM webauthn_credentials
         WHERE user_id = $1 AND device_id = $2
           AND credential_id = $3`,
        [user_id, device_id, response.id]
      );

      if (credentialResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Authenticator not registered.",
        });
      }

      const row = credentialResult.rows[0];

      const credential: WebAuthnCredential = {
        id: row.credential_id,
        publicKey: new Uint8Array(row.public_key),
        counter: Number(row.counter),
        transports: row.transports ?? [],
      };

      const verification = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential,
        requireUserVerification: true,
      });

      if (!verification.verified) {
        return res.status(401).json({
          success: false,
          message: "Biometric verification failed.",
        });
      }

      const consumed = await consumeChallenge(pending.id);

      if (!consumed) {
        return res.status(409).json({
          success: false,
          message: "Authentication challenge already used.",
        });
      }

      await db.query(
        `UPDATE webauthn_credentials
         SET counter = $1, last_used_at = NOW()
         WHERE credential_id = $2`,
        [
          verification.authenticationInfo.newCounter,
          row.credential_id,
        ]
      );

      return res.status(200).json({
        success: true,
        message: "Layer 2 biometric verification successful.",
        data: {
          verified: true,
          next_layer: 3,
        },
      });

    } catch (error) {
      console.error("[WEBAUTHN] Authentication verification:", error);

      return res.status(500).json({
        success: false,
        message: "Biometric authentication failed.",
      });
    }
  }
}
