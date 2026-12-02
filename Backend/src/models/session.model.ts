
import { db } from "../database/connection";
import {
  randomBytes,
  createHash,
} from "crypto";

// ==========================================
// TYPES
// ==========================================

export interface AuthSession {
  id: string;
  user_id: string;
  device_id: string;
  expires_at: Date;
  revoked_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
}

export interface CreatedSession {
  id: string;
  token: string;
  expires_at: Date;
}

export class SessionModel {

  // ========================================
  // CREATE SECURE SESSION
  // ========================================

  static async create(
    userId: string,
    deviceId: string,
    durationHours = 12
  ): Promise<CreatedSession | null> {

    const safeDuration = Math.min(
      Math.max(Math.floor(durationHours), 1),
      24
    );

    // Generate cryptographically secure token
    const token = randomBytes(32).toString("base64url");

    // Store only SHA-256 hash
    const tokenHash = createHash("sha256")
      .update(token)
      .digest();

    const query = `
      INSERT INTO auth_sessions (
        user_id,
        device_id,
        token_hash,
        expires_at
      )
      SELECT
        u.id,
        d.id,
        $3,
        NOW() + ($4 * INTERVAL '1 hour')
      FROM users u
      INNER JOIN devices d
        ON d.user_id = u.id
      WHERE u.id = $1
        AND d.id = $2
        AND u.status = 'active'
        AND d.device_status = 'active'
      RETURNING id, expires_at;
    `;

    const result = await db.query(
      query,
      [userId, deviceId, tokenHash, safeDuration]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return {
      id: result.rows[0].id,
      token,
      expires_at: result.rows[0].expires_at,
    };
  }

  // ========================================
  // VALIDATE SESSION
  // ========================================

  static async validate(
    token: string
  ): Promise<AuthSession | null> {

    if (
      typeof token !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(token)
    ) {
      return null;
    }

    const tokenHash = createHash("sha256")
      .update(token)
      .digest();

    const query = `
      UPDATE auth_sessions s
      SET last_used_at = NOW()

      FROM users u, devices d

      WHERE s.token_hash = $1
        AND s.user_id = u.id
        AND s.device_id = d.id
        AND d.user_id = u.id
        AND s.revoked_at IS NULL
        AND s.expires_at > NOW()
        AND u.status = 'active'
        AND d.device_status = 'active'

      RETURNING
        s.id,
        s.user_id,
        s.device_id,
        s.expires_at,
        s.revoked_at,
        s.last_used_at,
        s.created_at;
    `;

    const result = await db.query<AuthSession>(
      query,
      [tokenHash]
    );

    return result.rows[0] ?? null;
  }

  // ========================================
  // REVOKE SESSION
  // ========================================

  static async revoke(
    sessionId: string,
    userId: string
  ): Promise<boolean> {

    const query = `
      UPDATE auth_sessions
      SET revoked_at = NOW()
      WHERE id = $1
        AND user_id = $2
        AND revoked_at IS NULL
      RETURNING id;
    `;

    const result = await db.query(
      query,
      [sessionId, userId]
    );

    return result.rowCount === 1;
  }

  // ========================================
  // REVOKE ALL USER SESSIONS
  // ========================================

  static async revokeAll(
    userId: string
  ): Promise<number> {

    const query = `
      UPDATE auth_sessions
      SET revoked_at = NOW()
      WHERE user_id = $1
        AND revoked_at IS NULL
      RETURNING id;
    `;

    const result = await db.query(query, [userId]);

    return result.rowCount ?? 0;
  }

  // ========================================
  // REVOKE DEVICE SESSIONS
  // ========================================

  static async revokeDeviceSessions(
    deviceId: string
  ): Promise<number> {

    const query = `
      UPDATE auth_sessions
      SET revoked_at = NOW()
      WHERE device_id = $1
        AND revoked_at IS NULL
      RETURNING id;
    `;

    const result = await db.query(
      query,
      [deviceId]
    );

    return result.rowCount ?? 0;
  }
}
