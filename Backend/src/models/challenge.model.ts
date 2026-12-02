
import { db } from "../database/connection";
import {
  randomBytes,
  createHash,
} from "crypto";

// ==========================================
// TYPES
// ==========================================

export type ChallengePurpose =
  | "login"
  | "device_registration"
  | "vault_unlock";

export interface AuthChallenge {
  id: string;
  user_id: string;
  device_id: string;
  challenge_hash: Buffer;
  purpose: ChallengePurpose;
  expires_at: Date;
  consumed_at: Date | null;
  device_verified_at: Date | null;
  created_at: Date;
}

export interface CreateChallengeInput {
  user_id: string;
  device_id: string;
  purpose: ChallengePurpose;
  expires_in_seconds?: number;
}

export interface CreatedChallenge {
  id: string;
  challenge: string;
  expires_at: Date;
}

// ==========================================
// CHALLENGE MODEL
// ==========================================

export class ChallengeModel {

  // Generate and store a fresh challenge
  static async create(
    input: CreateChallengeInput
  ): Promise<CreatedChallenge | null> {

    const challengeBuffer = randomBytes(32);

    const challenge = challengeBuffer.toString("base64url");

    const challengeHash = createHash("sha256")
      .update(challengeBuffer)
      .digest();

    const expiresIn = Math.min(
      Math.max(input.expires_in_seconds ?? 120, 30),
      300
    );

    const query = `
      INSERT INTO auth_challenges (
        user_id,
        device_id,
        challenge_hash,
        purpose,
        expires_at
      )
      SELECT
        d.user_id,
        d.id,
        $3,
        $4,
        NOW() + ($5 * INTERVAL '1 second')
      FROM devices d
      INNER JOIN users u ON u.id = d.user_id
      WHERE d.id = $1
        AND d.user_id = $2
        AND d.device_status = 'active'
        AND u.status = 'active'
      RETURNING id, expires_at;
    `;

    const result = await db.query(query, [
      input.device_id,
      input.user_id,
      challengeHash,
      input.purpose,
      expiresIn,
    ]);

    if (result.rows.length === 0) {
      return null;
    }

    return {
      id: result.rows[0].id,
      challenge,
      expires_at: result.rows[0].expires_at,
    };
  }

  // Mark laptop device as cryptographically verified
  static async markDeviceVerified(
    id: string,
    userId: string,
    deviceId: string,
    challenge: string
  ): Promise<boolean> {

    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return false;
    }

    const challengeBuffer = Buffer.from(challenge, "base64url");

    if (
      challengeBuffer.length !== 32 ||
      challengeBuffer.toString("base64url") !== challenge
    ) {
      return false;
    }

    const challengeHash = createHash("sha256")
      .update(challengeBuffer)
      .digest();

    const query = `
    UPDATE auth_challenges
    SET device_verified_at = NOW()
    WHERE id = $1
      AND user_id = $2
      AND device_id = $3
      AND purpose = 'login'
      AND challenge_hash = $4
      AND device_verified_at IS NULL
      AND consumed_at IS NULL
      AND expires_at > NOW()
    RETURNING id;
  `;

    const result = await db.query(query, [
      id,
      userId,
      deviceId,
      challengeHash
    ]);

    return result.rowCount === 1;
  }

  // Atomically consume a verified challenge
  static async consumeVerified(
    id: string,
    userId: string,
    deviceId: string,
    challenge: string,
    purpose: ChallengePurpose
  ): Promise<boolean> {

    let challengeBuffer: Buffer;

    try {
      if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
        return false;
      }

      challengeBuffer = Buffer.from(challenge, "base64url");

      if (
        challengeBuffer.length !== 32 ||
        challengeBuffer.toString("base64url") !== challenge
      ) {
        return false;
      }

    } catch {
      return false;
    }

    const challengeHash = createHash("sha256")
      .update(challengeBuffer)
      .digest();

    const query = `
      UPDATE auth_challenges
      SET consumed_at = NOW()
      WHERE id = $1
        AND user_id = $2
        AND device_id = $3
        AND purpose = $4
        AND challenge_hash = $5
        AND consumed_at IS NULL
        AND expires_at > NOW()
      RETURNING id;
    `;

    const result = await db.query(query, [
      id,
      userId,
      deviceId,
      purpose,
      challengeHash,
    ]);

    return result.rowCount !== null && result.rowCount === 1;
  }

  // Remove expired challenges
  static async deleteExpired(): Promise<number> {

    const query = `
      DELETE FROM auth_challenges
      WHERE expires_at < NOW()
      RETURNING id;
    `;

    const result = await db.query(query);

    return result.rowCount ?? 0;
  }

  // Count outstanding challenges for a device
  static async countActive(
    deviceId: string
  ): Promise<number> {

    const query = `
      SELECT COUNT(*)::int AS total
      FROM auth_challenges
      WHERE device_id = $1
        AND consumed_at IS NULL
        AND expires_at > NOW();
    `;

    const result = await db.query(query, [deviceId]);

    return result.rows[0].total;
  }
}
