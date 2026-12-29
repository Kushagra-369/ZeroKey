import { createHash, randomBytes } from "crypto";
import { db } from "../database/connection";

export type FlowTokenPurpose =
  | "enrollment_flow"
  | "login_flow"
  | "voice_enroll"
  | "layer5_enroll";

export interface EnrollmentTokenRecord {
  id: string;
  user_id: string;
  device_id: string;
  purpose: FlowTokenPurpose;
  challenge_id: string | null;
  approval_id: string | null;
  expires_at: Date;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export class EnrollmentTokenModel {
  /**
   * Issues a short-lived, device-bound, SHA-256-hashed flow token.
   * Never grants a full Vault session.
   */
  static async issue(params: {
    userId: string;
    deviceId: string;
    purpose: FlowTokenPurpose;
    challengeId?: string | null;
    approvalId?: string | null;
    ttlSeconds?: number;
  }): Promise<{ id: string; token: string; expires_at: Date } | null> {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = sha256(token);
    const ttl = Math.min(Math.max(Math.floor(params.ttlSeconds ?? 900), 60), 1800);

    const res = await db.query(
      `INSERT INTO enrollment_tokens (
         user_id, device_id, token_hash, purpose, challenge_id, approval_id, expires_at
       )
       SELECT d.user_id, d.id, $3, $4, $5, $6, NOW() + ($7 * INTERVAL '1 second')
       FROM devices d
       INNER JOIN users u ON u.id = d.user_id
       WHERE d.user_id = $1
         AND d.id = $2
         AND d.device_status = 'active'
         AND d.key_algorithm = 'Ed25519'
         AND u.status = 'active'
       RETURNING id, expires_at`,
      [
        params.userId,
        params.deviceId,
        tokenHash,
        params.purpose,
        params.challengeId ?? null,
        params.approvalId ?? null,
        ttl,
      ]
    );

    if (!res.rows[0]) return null;
    return {
      id: res.rows[0].id,
      token,
      expires_at: res.rows[0].expires_at,
    };
  }

  static async validate(
    token: string,
    allowedPurposes: FlowTokenPurpose[]
  ): Promise<EnrollmentTokenRecord | null> {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return null;
    }

    const tokenHash = sha256(token);
    const res = await db.query<EnrollmentTokenRecord>(
      `UPDATE enrollment_tokens t
       SET last_used_at = NOW()
       FROM users u, devices d
       WHERE t.token_hash = $1
         AND t.purpose = ANY($2::varchar[])
         AND t.user_id = u.id
         AND t.device_id = d.id
         AND d.user_id = u.id
         AND t.revoked_at IS NULL
         AND t.consumed_at IS NULL
         AND t.expires_at > NOW()
         AND u.status = 'active'
         AND d.device_status = 'active'
       RETURNING
         t.id, t.user_id, t.device_id, t.purpose,
         t.challenge_id, t.approval_id, t.expires_at`,
      [tokenHash, allowedPurposes]
    );

    return res.rows[0] ?? null;
  }

  static async consume(id: string): Promise<boolean> {
    const res = await db.query(
      `UPDATE enrollment_tokens
       SET consumed_at = NOW()
       WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL
       RETURNING id`,
      [id]
    );
    return res.rowCount === 1;
  }

  static async revokeForUser(userId: string, purpose?: FlowTokenPurpose): Promise<void> {
    if (purpose) {
      await db.query(
        `UPDATE enrollment_tokens
         SET revoked_at = NOW()
         WHERE user_id = $1 AND purpose = $2 AND revoked_at IS NULL`,
        [userId, purpose]
      );
    } else {
      await db.query(
        `UPDATE enrollment_tokens
         SET revoked_at = NOW()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId]
      );
    }
  }
}
