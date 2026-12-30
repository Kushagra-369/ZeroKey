import { createHash, randomBytes } from "crypto";
import type { PoolClient } from "pg";
import { db } from "../database/connection";
import type { EncryptedBlob } from "../utils/aead-crypto";

export const TOTP_MAX_ATTEMPTS = 5;
export const TOTP_ENROLLMENT_TTL_SECONDS = 300; // 5 minutes

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export interface TotpEnrollmentRow {
  id: string;
  user_id: string;
  device_id: string;
  encrypted_secret: Buffer;
  encryption_nonce: Buffer;
  encryption_tag: Buffer;
  encryption_key_version: string;
  digits: number;
  period_seconds: number;
  algorithm: string;
  issuer: string;
  account_label: string;
  attempt_count: number;
  max_attempts: number;
  status: "pending" | "confirmed" | "expired" | "failed";
  expires_at: Date;
  confirmed_at: Date | null;
  consumed_at: Date | null;
}

export interface TotpCredentialRow {
  user_id: string;
  encrypted_secret: Buffer;
  encryption_nonce: Buffer;
  encryption_tag: Buffer;
  encryption_key_version: string;
  digits: number;
  period_seconds: number;
  algorithm: string;
  issuer: string;
  account_label: string;
  last_used_step: string | null;
  status: "active" | "revoked";
  enrolled_at: Date;
  last_verified_at: Date | null;
}

export interface TotpLoginVerificationRow {
  id: string;
  user_id: string;
  device_id: string;
  approval_id: string;
  attempt_count: number;
  max_attempts: number;
  matched_step: string | null;
  status: "pending" | "verified" | "locked" | "expired";
  verified_at: Date | null;
  consumed_at: Date | null;
  last_attempt_at: Date | null;
}

export class TotpModel {
  static async createEnrollment(params: {
    userId: string;
    deviceId: string;
    encrypted: EncryptedBlob;
    issuer: string;
    accountLabel: string;
    ttlSeconds?: number;
  }): Promise<{
    id: string;
    setupToken: string;
    expiresAt: Date;
  }> {
    const setupToken = randomBytes(32).toString("base64url");
    const tokenHash = sha256(setupToken);
    const ttl = Math.min(
      Math.max(Math.floor(params.ttlSeconds ?? TOTP_ENROLLMENT_TTL_SECONDS), 60),
      600
    );

    const client = await db.connect();
    try {
      await client.query("BEGIN");

      // Expire any previous pending enrollment QR for this user/device
      await client.query(
        `UPDATE totp_enrollments
         SET status = 'expired', consumed_at = NOW(), updated_at = NOW()
         WHERE user_id = $1
           AND device_id = $2
           AND status = 'pending'
           AND consumed_at IS NULL`,
        [params.userId, params.deviceId]
      );

      const res = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO totp_enrollments (
           user_id, device_id, setup_token_hash,
           encrypted_secret, encryption_nonce, encryption_tag, encryption_key_version,
           digits, period_seconds, algorithm,
           issuer, account_label,
           attempt_count, max_attempts, status, expires_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,6,30,'SHA1',$8,$9,0,$10,'pending',
                 NOW() + ($11 * INTERVAL '1 second'))
         RETURNING id, expires_at`,
        [
          params.userId,
          params.deviceId,
          tokenHash,
          params.encrypted.ciphertext,
          params.encrypted.nonce,
          params.encrypted.tag,
          params.encrypted.keyVersion,
          params.issuer,
          params.accountLabel,
          TOTP_MAX_ATTEMPTS,
          ttl,
        ]
      );

      await client.query("COMMIT");
      return {
        id: res.rows[0].id,
        setupToken,
        expiresAt: res.rows[0].expires_at,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  static async getEnrollmentStatus(
    enrollmentId: string,
    userId: string,
    deviceId: string
  ) {
    const res = await db.query<{
      id: string;
      status: string;
      confirmed_at: Date | null;
      expires_at: Date;
      is_expired: boolean;
    }>(
      `SELECT id, status, confirmed_at, expires_at, (expires_at <= NOW()) AS is_expired
       FROM totp_enrollments
       WHERE id = $1 AND user_id = $2 AND device_id = $3
       LIMIT 1`,
      [enrollmentId, userId, deviceId]
    );

    const row = res.rows[0];
    if (!row) return null;
    return {
      enrollment_id: row.id,
      status: row.status === "pending" && row.is_expired ? "expired" : row.status,
      confirmed_at: row.confirmed_at,
      expires_at: row.expires_at,
    };
  }

  static async lockEnrollmentForConfirm(
    client: PoolClient,
    enrollmentId: string,
    setupToken: string
  ): Promise<TotpEnrollmentRow | null> {
    const tokenHash = sha256(setupToken);
    const res = await client.query<TotpEnrollmentRow>(
      `SELECT id, user_id, device_id,
              encrypted_secret, encryption_nonce, encryption_tag, encryption_key_version,
              digits, period_seconds, algorithm,
              issuer, account_label,
              attempt_count, max_attempts, status, expires_at, confirmed_at, consumed_at
       FROM totp_enrollments
       WHERE id = $1 AND setup_token_hash = $2
       LIMIT 1
       FOR UPDATE`,
      [enrollmentId, tokenHash]
    );
    return res.rows[0] ?? null;
  }

  static async recordEnrollmentFailure(
    client: PoolClient,
    enrollmentId: string
  ): Promise<{ attemptCount: number; maxAttempts: number; failed: boolean }> {
    const res = await client.query<{
      attempt_count: number;
      max_attempts: number;
      status: string;
    }>(
      `UPDATE totp_enrollments
       SET attempt_count = attempt_count + 1,
           status = CASE WHEN attempt_count + 1 >= max_attempts THEN 'failed' ELSE status END,
           consumed_at = CASE WHEN attempt_count + 1 >= max_attempts THEN NOW() ELSE consumed_at END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING attempt_count, max_attempts, status`,
      [enrollmentId]
    );
    const row = res.rows[0];
    return {
      attemptCount: row.attempt_count,
      maxAttempts: row.max_attempts,
      failed: row.status === "failed",
    };
  }

  static async activateEnrollment(
    client: PoolClient,
    enrollment: TotpEnrollmentRow,
    matchedStep: bigint
  ): Promise<void> {
    await client.query(
      `UPDATE totp_enrollments
       SET status = 'confirmed',
           attempt_count = attempt_count + 1,
           confirmed_at = NOW(),
           consumed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [enrollment.id]
    );

    // Activate credential and record matchedStep so the enrollment code cannot be replayed at login
    await client.query(
      `INSERT INTO totp_credentials (
         user_id, encrypted_secret, encryption_nonce, encryption_tag, encryption_key_version,
         digits, period_seconds, algorithm,
         issuer, account_label,
         last_used_step, status, enrolled_at, last_verified_at, updated_at
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'active',NOW(),NOW(),NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         encrypted_secret = EXCLUDED.encrypted_secret,
         encryption_nonce = EXCLUDED.encryption_nonce,
         encryption_tag = EXCLUDED.encryption_tag,
         encryption_key_version = EXCLUDED.encryption_key_version,
         digits = EXCLUDED.digits,
         period_seconds = EXCLUDED.period_seconds,
         algorithm = EXCLUDED.algorithm,
         issuer = EXCLUDED.issuer,
         account_label = EXCLUDED.account_label,
         last_used_step = EXCLUDED.last_used_step,
         status = 'active',
         enrolled_at = NOW(),
         last_verified_at = NOW(),
         updated_at = NOW()`,
      [
        enrollment.user_id,
        enrollment.encrypted_secret,
        enrollment.encryption_nonce,
        enrollment.encryption_tag,
        enrollment.encryption_key_version,
        enrollment.digits,
        enrollment.period_seconds,
        enrollment.algorithm,
        enrollment.issuer,
        enrollment.account_label,
        matchedStep.toString(),
      ]
    );
  }

  static async hasActiveCredential(userId: string): Promise<boolean> {
    const res = await db.query(
      `SELECT 1 FROM totp_credentials WHERE user_id = $1 AND status = 'active' LIMIT 1`,
      [userId]
    );
    return res.rows.length > 0;
  }

  static async lockActiveCredential(
    client: PoolClient,
    userId: string
  ): Promise<TotpCredentialRow | null> {
    const res = await client.query<TotpCredentialRow>(
      `SELECT user_id, encrypted_secret, encryption_nonce, encryption_tag, encryption_key_version,
              digits, period_seconds, algorithm, issuer, account_label,
              last_used_step, status, enrolled_at, last_verified_at
       FROM totp_credentials
       WHERE user_id = $1 AND status = 'active'
       LIMIT 1
       FOR UPDATE`,
      [userId]
    );
    return res.rows[0] ?? null;
  }

  static async getOrCreateLoginVerificationForUpdate(
    client: PoolClient,
    userId: string,
    deviceId: string,
    approvalId: string
  ): Promise<TotpLoginVerificationRow> {
    await client.query(
      `INSERT INTO totp_login_verifications (
         user_id, device_id, approval_id, attempt_count, max_attempts, status
       )
       VALUES ($1,$2,$3,0,$4,'pending')
       ON CONFLICT (approval_id) DO NOTHING`,
      [userId, deviceId, approvalId, TOTP_MAX_ATTEMPTS]
    );

    const res = await client.query<TotpLoginVerificationRow>(
      `SELECT id, user_id, device_id, approval_id,
              attempt_count, max_attempts, matched_step, status,
              verified_at, consumed_at, last_attempt_at
       FROM totp_login_verifications
       WHERE approval_id = $1
       LIMIT 1
       FOR UPDATE`,
      [approvalId]
    );
    return res.rows[0];
  }

  static async getLoginVerificationStatus(approvalId: string, userId: string, deviceId: string) {
    const res = await db.query<TotpLoginVerificationRow>(
      `SELECT id, user_id, device_id, approval_id,
              attempt_count, max_attempts, matched_step, status,
              verified_at, consumed_at, last_attempt_at
       FROM totp_login_verifications
       WHERE approval_id = $1 AND user_id = $2 AND device_id = $3
       LIMIT 1`,
      [approvalId, userId, deviceId]
    );
    return res.rows[0] ?? null;
  }

  static async recordLoginFailure(
    client: PoolClient,
    verificationId: string
  ): Promise<{ attemptCount: number; maxAttempts: number; locked: boolean }> {
    const res = await client.query<{
      attempt_count: number;
      max_attempts: number;
      status: string;
    }>(
      `UPDATE totp_login_verifications
       SET attempt_count = attempt_count + 1,
           status = CASE WHEN attempt_count + 1 >= max_attempts THEN 'locked' ELSE status END,
           last_attempt_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
       RETURNING attempt_count, max_attempts, status`,
      [verificationId]
    );
    const row = res.rows[0];
    return {
      attemptCount: row.attempt_count,
      maxAttempts: row.max_attempts,
      locked: row.status === "locked",
    };
  }

  /**
   * Atomically advances last_used_step on totp_credentials and marks the approval's
   * Layer 4 verification as verified + consumed. Returns false if replay occurred.
   */
  static async markLoginVerified(
    client: PoolClient,
    params: {
      userId: string;
      verificationId: string;
      matchedStep: bigint;
    }
  ): Promise<boolean> {
    const credUpdate = await client.query(
      `UPDATE totp_credentials
       SET last_used_step = $2,
           last_verified_at = NOW(),
           updated_at = NOW()
       WHERE user_id = $1
         AND status = 'active'
         AND (last_used_step IS NULL OR last_used_step < $2)
       RETURNING user_id`,
      [params.userId, params.matchedStep.toString()]
    );
    if (credUpdate.rowCount !== 1) return false;

    const verifyUpdate = await client.query(
      `UPDATE totp_login_verifications
       SET status = 'verified',
           matched_step = $2,
           attempt_count = attempt_count + 1,
           verified_at = NOW(),
           consumed_at = NOW(),
           last_attempt_at = NOW(),
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND consumed_at IS NULL
       RETURNING id`,
      [params.verificationId, params.matchedStep.toString()]
    );
    return verifyUpdate.rowCount === 1;
  }
}
