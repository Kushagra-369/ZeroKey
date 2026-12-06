import { db } from "../database/connection";
import {
  createHash,
  randomBytes,
} from "crypto";

export interface LoginQR {
  id: string;
  approval_id: string;
  token: string;
  expires_at: Date;
}

export class LoginQRModel {
  private static hash(token: string): Buffer {
    return createHash("sha256").update(token).digest();
  }

  static async create(
    approvalId: string
  ): Promise<LoginQR | null> {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = this.hash(token);

    const query = `
      INSERT INTO device_login_qr_requests (
        approval_id,
        token_hash,
        expires_at
      )
      SELECT
        a.id,
        $2,
        NOW() + INTERVAL '60 seconds'
      FROM device_approvals a
      INNER JOIN auth_challenges c ON c.id = a.challenge_id
      WHERE a.id = $1
        AND a.approval_status = 'pending'
        AND c.purpose = 'login'
        AND c.device_verified_at IS NOT NULL
        AND c.consumed_at IS NULL
        AND c.expires_at > NOW()
      ON CONFLICT (approval_id)
      DO UPDATE SET
        token_hash = EXCLUDED.token_hash,
        expires_at = EXCLUDED.expires_at,
        consumed_at = NULL
      RETURNING id, approval_id, expires_at;
    `;

    const result = await db.query(query, [
      approvalId,
      tokenHash,
    ]);

    if (!result.rows.length) return null;

    return {
      id: result.rows[0].id,
      approval_id: result.rows[0].approval_id,
      token,
      expires_at: result.rows[0].expires_at,
    };
  }

  static async findActive(
    token: string
  ) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;

    const buffer = Buffer.from(token, "base64url");

    if (
      buffer.length !== 32 ||
      buffer.toString("base64url") !== token
    ) return null;

    const result = await db.query(
      `
      SELECT
        q.id AS qr_id,
        a.id AS approval_id,
        a.challenge_id,
        a.approver_device_id,
        c.user_id,
        c.device_id AS requesting_device_id,
        q.expires_at
      FROM device_login_qr_requests q
      INNER JOIN device_approvals a ON a.id = q.approval_id
      INNER JOIN auth_challenges c ON c.id = a.challenge_id
      WHERE q.token_hash = $1
        AND q.consumed_at IS NULL
        AND q.expires_at > NOW()
        AND a.approval_status = 'pending'
        AND c.device_verified_at IS NOT NULL
        AND c.consumed_at IS NULL
        AND c.expires_at > NOW()
      LIMIT 1;
      `,
      [this.hash(token)]
    );

    return result.rows[0] ?? null;
  }

  static async consume(token: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;

    const buffer = Buffer.from(token, "base64url");

    if (
      buffer.length !== 32 ||
      buffer.toString("base64url") !== token
    ) return false;

    const result = await db.query(
      `
      UPDATE device_login_qr_requests
      SET consumed_at = NOW()
      WHERE token_hash = $1
        AND consumed_at IS NULL
        AND expires_at > NOW()
      RETURNING id;
      `,
      [this.hash(token)]
    );

    return result.rowCount === 1;
  }
}
