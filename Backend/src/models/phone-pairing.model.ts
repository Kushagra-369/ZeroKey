import { db } from "../database/connection";
import {
  createHash,
  randomBytes,
} from "crypto";

function sha256(value: string | Buffer): Buffer {
  return createHash("sha256").update(value).digest();
}

export class PhonePairingModel {
  static async initiate(
    userId: string,
    laptopDeviceId: string
  ) {
    const challenge = randomBytes(32).toString("base64url");

    const result = await db.query(
      `
      INSERT INTO device_pairing_requests (
        user_id,
        laptop_device_id,
        challenge_hash,
        expires_at
      )
      SELECT
        d.user_id,
        d.id,
        $3,
        NOW() + INTERVAL '3 minutes'
      FROM devices d
      INNER JOIN users u ON u.id = d.user_id
      WHERE d.id = $1
        AND d.user_id = $2
        AND d.device_status = 'active'
        AND d.key_algorithm = 'Ed25519'
        AND u.status = 'active'
      RETURNING id, expires_at;
      `,
      [laptopDeviceId, userId, sha256(challenge)]
    );

    if (!result.rows.length) return null;

    return {
      pairing_id: result.rows[0].id,
      challenge,
      expires_at: result.rows[0].expires_at,
    };
  }

  static async getForVerification(pairingId: string) {
    const result = await db.query(
      `
      SELECT
        p.id,
        p.user_id,
        p.laptop_device_id,
        p.challenge_hash,
        p.pairing_status,
        p.expires_at,
        d.device_public_key
      FROM device_pairing_requests p
      INNER JOIN devices d ON d.id = p.laptop_device_id
      INNER JOIN users u ON u.id = p.user_id
      WHERE p.id = $1
        AND p.pairing_status = 'challenge_issued'
        AND p.expires_at > NOW()
        AND d.device_status = 'active'
        AND d.key_algorithm = 'Ed25519'
        AND u.status = 'active'
      LIMIT 1;
      `,
      [pairingId]
    );

    return result.rows[0] ?? null;
  }

  static async issueQR(pairingId: string, challenge: string) {
    const token = randomBytes(32).toString("base64url");

    const result = await db.query(
      `
      UPDATE device_pairing_requests
      SET
        pairing_token_hash = $3,
        pairing_status = 'qr_ready',
        updated_at = NOW()
      WHERE id = $1
        AND challenge_hash = $2
        AND pairing_status = 'challenge_issued'
        AND expires_at > NOW()
      RETURNING id, expires_at;
      `,
      [pairingId, sha256(challenge), sha256(token)]
    );

    if (!result.rows.length) return null;

    return {
      pairing_id: result.rows[0].id,
      token,
      expires_at: result.rows[0].expires_at,
    };
  }

  static async findByToken(token: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;

    const result = await db.query(
      `
      SELECT
        id,
        user_id,
        laptop_device_id,
        pairing_status,
        expires_at
      FROM device_pairing_requests
      WHERE pairing_token_hash = $1
        AND pairing_status = 'qr_ready'
        AND expires_at > NOW()
      LIMIT 1;
      `,
      [sha256(token)]
    );

    return result.rows[0] ?? null;
  }

  static async getPairingStatus(
    pairingId: string,
    userId: string,
    laptopDeviceId: string
  ) {
    const result = await db.query(
      `
      SELECT
        pairing_status,
        (expires_at <= NOW()) AS is_expired
      FROM device_pairing_requests
      WHERE id = $1
        AND user_id = $2
        AND laptop_device_id = $3
      LIMIT 1;
      `,
      [pairingId, userId, laptopDeviceId]
    );

    if (!result.rows.length) return null;

    const row = result.rows[0];
    return {
      status: row.is_expired && row.pairing_status !== "completed"
        ? "expired"
        : row.pairing_status,
    };
  }

}
