import { Request, Response } from "express";
import {
  createHash,
  createPublicKey,
  verify,
  KeyObject,
} from "crypto";
import { db } from "../database/connection";

function hash(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function decodeBase64Url(
  value: unknown,
  minLength: number,
  maxLength: number
): Buffer | null {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    return null;
  }

  const decoded = Buffer.from(value, "base64url");

  if (
    decoded.length < minLength ||
    decoded.length > maxLength ||
    decoded.toString("base64url") !== value
  ) {
    return null;
  }

  return decoded;
}

function parsePhonePublicKey(value: unknown): KeyObject | null {
  const der = decodeBase64Url(value, 64, 2000);

  if (!der) return null;

  try {
    const key = createPublicKey({
      key: der,
      format: "der",
      type: "spki",
    });

    if (
      key.asymmetricKeyType !== "ec" ||
      key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
    ) {
      return null;
    }

    return key;
  } catch {
    return null;
  }
}

export class PhonePairingCompletionController {
  static async complete(req: Request, res: Response) {
    const {
      token,
      phone_device_name,
      phone_public_key,
      signature,
    } = req.body;

    const tokenBuffer = decodeBase64Url(token, 32, 32);
    const publicKey = parsePhonePublicKey(phone_public_key);
    const decodedSignature = decodeBase64Url(signature, 8, 128);

    if (
      !tokenBuffer ||
      typeof phone_device_name !== "string" ||
      phone_device_name.trim().length < 2 ||
      phone_device_name.trim().length > 100 ||
      typeof phone_public_key !== "string" ||
      !publicKey ||
      !decodedSignature
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid phone pairing payload.",
      });
    }

    const client = await db.connect();
    let transactionStarted = false;

    try {
      await client.query("BEGIN");
      transactionStarted = true;

      const pairingResult = await client.query(
        `
        SELECT
          p.id,
          p.user_id,
          p.laptop_device_id,
          p.pairing_status,
          p.expires_at,
          u.status AS user_status,
          d.device_status AS laptop_status
        FROM device_pairing_requests p
        INNER JOIN users u ON u.id = p.user_id
        INNER JOIN devices d ON d.id = p.laptop_device_id
        WHERE p.pairing_token_hash = $1
          AND p.pairing_status = 'qr_ready'
          AND p.expires_at > NOW()
          AND u.status = 'active'
          AND d.device_status = 'active'
        FOR UPDATE OF p;
        `,
        [hash(token)]
      );

      if (!pairingResult.rows.length) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(401).json({
          success: false,
          message: "Pairing QR expired, consumed or invalid.",
        });
      }

      const pairing = pairingResult.rows[0];
      const deviceName = phone_device_name.trim();

      const signedMessage = JSON.stringify([
        "ZEROkey-PHONE-PAIRING-PROOF-v1",
        pairing.id,
        pairing.user_id,
        pairing.laptop_device_id,
        token,
        deviceName,
        phone_public_key,
      ]);

      // Android SHA256withECDSA produces DER signatures.
      // Do not interpret a 64-byte signature as P1363.
      const signatureValid = verify(
        "sha256",
        Buffer.from(signedMessage, "utf8"),
        {
          key: publicKey,
          dsaEncoding: "der",
        },
        decodedSignature
      );

      if (!signatureValid) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(401).json({
          success: false,
          message: "Phone ownership proof failed.",
        });
      }

      const deviceResult = await client.query(
        `
        INSERT INTO devices (
          user_id,
          device_name,
          device_public_key,
          key_algorithm,
          device_status
        )
        VALUES ($1, $2, $3, 'ECDSA-P256', 'active')
        RETURNING id, device_name, device_status;
        `,
        [
          pairing.user_id,
          deviceName,
          phone_public_key,
        ]
      );

      const phone = deviceResult.rows[0];

      const updateResult = await client.query(
        `
        UPDATE device_pairing_requests
        SET
          phone_device_id = $2,
          phone_device_name = $3,
          phone_public_key = $4,
          phone_key_algorithm = 'ECDSA-P256',
          phone_proof_signature = $5,
          pairing_status = 'completed',
          pairing_token_hash = NULL,
          completed_at = NOW(),
          updated_at = NOW()
        WHERE id = $1
          AND pairing_status = 'qr_ready';
        `,
        [
          pairing.id,
          phone.id,
          deviceName,
          phone_public_key,
          decodedSignature,
        ]
      );

      if (updateResult.rowCount !== 1) {
        throw new Error("Pairing request could not be completed.");
      }

      await client.query(
        `
        INSERT INTO auth_events (
          user_id, device_id, event_type, result, details
        )
        VALUES ($1, $2, 'device_registered', 'success', $3);
        `,
        [
          pairing.user_id,
          phone.id,
          JSON.stringify({
            layer: 3,
            method: "ECDSA-P256",
            pairing_id: pairing.id,
          }),
        ]
      );

      await client.query("COMMIT");
      transactionStarted = false;

      return res.status(201).json({
        success: true,
        message: "Trusted phone paired successfully.",
        data: {
          phone_device_id: phone.id,
          device_name: phone.device_name,
          device_status: phone.device_status,
          key_algorithm: "ECDSA-P256",
        },
      });

    } catch (error: any) {
      if (transactionStarted) {
        await client.query("ROLLBACK").catch(() => undefined);
      }

      if (error?.code === "23505") {
        return res.status(409).json({
          success: false,
          message: "This phone is already registered with ZeroKey.",
        });
      }

      console.error("[PHONE PAIRING] Completion failed:", error);

      return res.status(500).json({
        success: false,
        message: "Phone pairing failed.",
      });
    } finally {
      client.release();
    }
  }
}
