
import { db } from "../database/connection";
import { getLayer4Method, isTotpLayer4 } from "../utils/layer4-config";
import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify,
} from "crypto";

// ==========================================
// TYPES
// ==========================================

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired";

export interface DeviceApproval {
  id: string;
  challenge_id: string;
  approver_device_id: string;
  approval_signature: Buffer | null;
  approval_status: ApprovalStatus;
  approved_at: Date | null;
  created_at: Date;
}

export interface CreateApprovalInput {
  challenge_id: string;
  approver_device_id: string;
}

export interface FinalChallenge {
  approval_id: string;
  challenge: string;
  expires_at: Date;
}

export interface CreatedSession {
  id: string;
  token: string;
  expires_at: Date;
}

// ==========================================
// HELPERS
// ==========================================

function sha256(value: string | Buffer): Buffer {
  return createHash("sha256").update(value).digest();
}

function getEd25519PublicKey(value: string) {
  if (value.includes("BEGIN PUBLIC KEY")) {
    return createPublicKey(value);
  }

  const raw = Buffer.from(value, "base64");

  if (
    raw.length !== 32 ||
    raw.toString("base64") !== value
  ) {
    throw new Error("Unsupported Ed25519 public key format");
  }

  // Ed25519 SubjectPublicKeyInfo DER prefix
  const prefix = Buffer.from(
    "302a300506032b6570032100",
    "hex"
  );

  return createPublicKey({
    key: Buffer.concat([prefix, raw]),
    format: "der",
    type: "spki",
  });
}

// ==========================================
// APPROVAL MODEL
// ==========================================

export class ApprovalModel {

  // ========================================
  // CREATE APPROVAL REQUEST
  // ========================================

  static async create(
    input: CreateApprovalInput
  ): Promise<DeviceApproval | null> {

    const query = `
      INSERT INTO device_approvals (
        challenge_id,
        approver_device_id
      )
      SELECT c.id, d.id
      FROM auth_challenges c
      INNER JOIN devices target ON target.id = c.device_id
      INNER JOIN devices d ON d.user_id = c.user_id
      INNER JOIN users u ON u.id = c.user_id
      WHERE c.id = $1
        AND d.id = $2
        AND d.id != c.device_id
        AND d.device_status = 'active'
        AND d.key_algorithm = 'ECDSA-P256'
        AND target.device_status = 'active'
        AND u.status = 'active'
        AND c.purpose = 'login'
        AND c.device_verified_at IS NOT NULL
        AND c.consumed_at IS NULL
        AND c.expires_at > NOW()
      ON CONFLICT (challenge_id, approver_device_id)
      DO NOTHING
      RETURNING *;
    `;

    const result = await db.query<DeviceApproval>(
      query,
      [input.challenge_id, input.approver_device_id]
    );

    return result.rows[0] ?? null;
  }

  // ========================================
  // FIND APPROVAL BY ID
  // ========================================

  static async findById(
    id: string
  ): Promise<DeviceApproval | null> {

    const result = await db.query<DeviceApproval>(
      `SELECT * FROM device_approvals WHERE id = $1 LIMIT 1`,
      [id]
    );

    return result.rows[0] ?? null;
  }

  // ========================================
  // FIND APPROVALS FOR CHALLENGE
  // ========================================

  static async findByChallenge(
    challengeId: string
  ): Promise<DeviceApproval[]> {

    const result = await db.query<DeviceApproval>(
      `SELECT * FROM device_approvals WHERE challenge_id = $1 ORDER BY created_at DESC`,
      [challengeId]
    );

    return result.rows;
  }

  // ========================================
  // APPROVE AFTER PHONE SIGNATURE
  // ========================================

  static async approveVerified(
    id: string,
    approverDeviceId: string,
    signature: Buffer
  ): Promise<DeviceApproval | null> {

    if (
      !Buffer.isBuffer(signature) ||
      signature.length < 8 ||
      signature.length > 128
    ) {
      throw new Error("Invalid ECDSA approval signature");
    }

    const query = `
      UPDATE device_approvals a
      SET
        approval_signature = $3,
        approval_status = 'approved',
        approved_at = NOW()
      FROM auth_challenges c, devices d, users u
      WHERE a.id = $1
        AND a.challenge_id = c.id
        AND a.approver_device_id = d.id
        AND d.user_id = c.user_id
        AND c.user_id = u.id
        AND d.id = $2
        AND d.device_status = 'active'
        AND d.key_algorithm = 'ECDSA-P256'
        AND u.status = 'active'
        AND a.approval_status = 'pending'
        AND c.purpose = 'login'
        AND c.device_verified_at IS NOT NULL
        AND c.consumed_at IS NULL
        AND c.expires_at > NOW()
      RETURNING a.*;
    `;

    const result = await db.query<DeviceApproval>(
      query,
      [id, approverDeviceId, signature]
    );

    return result.rows[0] ?? null;
  }

  // ========================================
  // ISSUE FINAL LAPTOP CHALLENGE
  // ========================================

  static async issueFinalChallenge(
    approvalId: string
  ): Promise<FinalChallenge | null> {

    const challenge = randomBytes(32).toString("base64url");
    const challengeHash = sha256(challenge);
    const layer4Table = isTotpLayer4()
      ? "totp_login_verifications"
      : "voice_login_challenges";

    const query = `
      UPDATE device_approvals a
      SET
        final_challenge_hash = $2,
        final_challenge_expires_at = NOW() + INTERVAL '2 minutes'
      FROM auth_challenges c,
           devices target,
           devices phone,
           users u
      WHERE a.id = $1
        AND a.challenge_id = c.id
        AND target.id = c.device_id
        AND phone.id = a.approver_device_id
        AND u.id = c.user_id
        AND target.user_id = u.id
        AND phone.user_id = u.id
        AND target.device_status = 'active'
        AND phone.device_status = 'active'
        AND target.key_algorithm = 'Ed25519'
        AND phone.key_algorithm = 'ECDSA-P256'
        AND u.status = 'active'
        AND a.approval_status = 'approved'
        AND (
          a.final_challenge_hash IS NULL
          OR a.final_challenge_expires_at <= NOW()
        )
        AND c.purpose = 'login'
        AND c.device_verified_at IS NOT NULL
        AND c.layer2_verified_at IS NOT NULL
        AND c.consumed_at IS NULL
        AND c.expires_at > NOW()
        AND EXISTS (
          SELECT 1
          FROM ${layer4Table} v
          WHERE v.approval_id = a.id
            AND v.user_id = c.user_id
            AND v.device_id = c.device_id
            AND v.status = 'verified'
            AND v.verified_at IS NOT NULL
            AND v.consumed_at IS NOT NULL
        )
        AND (
          SELECT COUNT(DISTINCT lc.component)
          FROM layer5_credentials lc
          WHERE lc.user_id = c.user_id
            AND lc.status = 'active'
            AND lc.is_legacy = FALSE
            AND lc.is_authoritative = TRUE
            AND lc.component IN ('left_eye', 'right_eye', 'left_palm', 'right_palm', 'signature')
        ) = 5
        AND (
          SELECT COUNT(DISTINCT l.component)
          FROM layer5_login_verifications l
          WHERE l.approval_id = a.id
            AND l.challenge_id = c.id
            AND l.user_id = c.user_id
            AND l.device_id = c.device_id
            AND l.is_authoritative = TRUE
            AND l.status = 'verified'
            AND l.verified_at IS NOT NULL
            AND l.consumed_at IS NULL
            AND l.expires_at > NOW()
            AND l.component IN ('left_eye', 'right_eye', 'left_palm', 'right_palm', 'signature')
        ) = 5
      RETURNING a.id, a.final_challenge_expires_at;
    `;

    const result = await db.query(query, [
      approvalId,
      challengeHash,
    ]);

    if (result.rows.length === 0) {
      return null;
    }

    return {
      approval_id: result.rows[0].id,
      challenge,
      expires_at: result.rows[0].final_challenge_expires_at,
    };
  }

  // ========================================
  // FINAL LAPTOP CONFIRMATION + SESSION
  // ========================================

  static async completeFinalLogin(
    approvalId: string,
    challenge: string,
    signature: Buffer
  ): Promise<CreatedSession | null> {

    if (
      typeof challenge !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      !Buffer.isBuffer(signature) ||
      signature.length !== 64
    ) {
      return null;
    }

    const layer4Method = getLayer4Method();
    const layer4Table =
      layer4Method === "totp"
        ? "totp_login_verifications"
        : "voice_login_challenges";

    const client = await db.connect();

    try {
      await client.query("BEGIN");

      const query = `
        SELECT
          a.id AS approval_id,
          a.approval_status,
          a.final_challenge_hash,
          a.final_challenge_expires_at,
          c.id AS challenge_id,
          c.user_id,
          c.device_id AS requesting_device_id,
          c.purpose,
          c.consumed_at,
          c.expires_at,
          target.device_public_key,
          target.key_algorithm,
          target.device_status,
          phone.device_status AS phone_status,
          u.status AS user_status
        FROM device_approvals a
        INNER JOIN auth_challenges c ON c.id = a.challenge_id
        INNER JOIN devices target ON target.id = c.device_id
        INNER JOIN devices phone ON phone.id = a.approver_device_id
        INNER JOIN users u ON u.id = c.user_id
        WHERE a.id = $1
          AND a.approval_status = 'approved'
          AND c.purpose = 'login'
          AND c.device_verified_at IS NOT NULL
          AND c.layer2_verified_at IS NOT NULL
          AND c.consumed_at IS NULL
          AND c.expires_at > NOW()
          AND a.final_challenge_hash IS NOT NULL
          AND a.final_challenge_expires_at > NOW()
          AND EXISTS (
            SELECT 1
            FROM ${layer4Table} v
            WHERE v.approval_id = a.id
              AND v.user_id = c.user_id
              AND v.device_id = c.device_id
              AND v.status = 'verified'
              AND v.verified_at IS NOT NULL
              AND v.consumed_at IS NOT NULL
          )
          AND (
            SELECT COUNT(DISTINCT lc.component)
            FROM layer5_credentials lc
            WHERE lc.user_id = c.user_id
              AND lc.status = 'active'
              AND lc.is_legacy = FALSE
              AND lc.is_authoritative = TRUE
              AND lc.component IN ('left_eye', 'right_eye', 'left_palm', 'right_palm', 'signature')
          ) = 5
          AND (
            SELECT COUNT(DISTINCT l.component)
            FROM layer5_login_verifications l
            WHERE l.approval_id = a.id
              AND l.challenge_id = c.id
              AND l.user_id = c.user_id
              AND l.device_id = c.device_id
              AND l.is_authoritative = TRUE
              AND l.status = 'verified'
              AND l.verified_at IS NOT NULL
              AND l.consumed_at IS NULL
              AND l.expires_at > NOW()
              AND l.component IN ('left_eye', 'right_eye', 'left_palm', 'right_palm', 'signature')
          ) = 5
          AND target.device_status = 'active'
          AND phone.device_status = 'active'
          AND target.key_algorithm = 'Ed25519'
          AND u.status = 'active'
          AND target.user_id = u.id
          AND phone.user_id = u.id
        FOR UPDATE OF a, c;
      `;

      const result = await client.query(query, [approvalId]);

      if (result.rows.length === 0) {
        await client.query("ROLLBACK");
        return null;
      }

      const row = result.rows[0];

      const suppliedHash = sha256(challenge);
      const storedHash: Buffer = row.final_challenge_hash;

      if (
        storedHash.length !== suppliedHash.length ||
        !timingSafeEqual(storedHash, suppliedHash)
      ) {
        await client.query("ROLLBACK");
        return null;
      }

      // Laptop signs this exact JSON array.
      const signedMessage = JSON.stringify([
        "ZEROKey-FINAL-LOGIN-v1",
        row.approval_id,
        row.challenge_id,
        row.user_id,
        row.requesting_device_id,
        challenge,
        "login",
        "confirm",
      ]);

      let signatureValid = false;

      try {
        const publicKey = getEd25519PublicKey(
          row.device_public_key
        );

        signatureValid =
          publicKey.asymmetricKeyType === "ed25519" &&
          verify(
            null,
            Buffer.from(signedMessage, "utf8"),
            publicKey,
            signature
          );
      } catch {
        signatureValid = false;
      }

      if (!signatureValid) {
        await client.query("ROLLBACK");
        return null;
      }

      // Consume original login challenge exactly once.
      const consumed = await client.query(
        `
          UPDATE auth_challenges
          SET consumed_at = NOW()
          WHERE id = $1
            AND consumed_at IS NULL
            AND expires_at > NOW()
          RETURNING id;
        `,
        [row.challenge_id]
      );

      if (consumed.rowCount !== 1) {
        await client.query("ROLLBACK");
        return null;
      }

      // Generate session token. Only its hash is stored.
      const token = randomBytes(32).toString("base64url");
      const tokenHash = sha256(token);

      const sessionResult = await client.query(
        `
          INSERT INTO auth_sessions (
            user_id,
            device_id,
            token_hash,
            expires_at
          )
          VALUES (
            $1,
            $2,
            $3,
            NOW() + INTERVAL '12 hours'
          )
          RETURNING id, expires_at;
        `,
        [
          row.user_id,
          row.requesting_device_id,
          tokenHash,
        ]
      );

      // Consume Layer 5 verifications and any active login_flow tokens atomically.
      await client.query(
        `
          UPDATE layer5_login_verifications
          SET consumed_at = NOW(), updated_at = NOW()
          WHERE approval_id = $1 AND consumed_at IS NULL;
        `,
        [approvalId]
      );

      await client.query(
        `
          UPDATE enrollment_tokens
          SET consumed_at = NOW()
          WHERE approval_id = $1 AND purpose = 'login_flow' AND consumed_at IS NULL;
        `,
        [approvalId]
      );

      // Invalidate final challenge after successful use.
      await client.query(
        `
          UPDATE device_approvals
          SET
            final_challenge_hash = NULL,
            final_challenge_expires_at = NULL
          WHERE id = $1;
        `,
        [approvalId]
      );

      await client.query(
        `
          INSERT INTO auth_events (user_id, device_id, event_type, result, details)
          VALUES ($1, $2, 'login_success', 'success', $3::jsonb);
        `,
        [
          row.user_id,
          row.requesting_device_id,
          JSON.stringify({
            approval_id: approvalId,
            layer4_method: layer4Method,
            layer5_method: "five_factor_biometric_v2",
            layers_verified: [1, 2, 3, 4, 5],
          }),
        ]
      );

      await client.query("COMMIT");

      return {
        id: sessionResult.rows[0].id,
        token,
        expires_at: sessionResult.rows[0].expires_at,
      };

    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  // ========================================
  // REJECT APPROVAL
  // ========================================

  static async reject(
    id: string,
    approverDeviceId: string
  ): Promise<DeviceApproval | null> {

    const query = `
      UPDATE device_approvals a
      SET approval_status = 'rejected'
      FROM auth_challenges c, devices d, users u
      WHERE a.id = $1
        AND a.challenge_id = c.id
        AND a.approver_device_id = d.id
        AND d.user_id = c.user_id
        AND c.user_id = u.id
        AND d.id = $2
        AND d.device_status = 'active'
        AND u.status = 'active'
        AND a.approval_status = 'pending'
        AND c.purpose = 'login'
        AND c.device_verified_at IS NOT NULL
        AND c.consumed_at IS NULL
        AND c.expires_at > NOW()
      RETURNING a.*;
    `;

    const result = await db.query<DeviceApproval>(
      query,
      [id, approverDeviceId]
    );

    return result.rows[0] ?? null;
  }

  // ========================================
  // EXPIRE OLD APPROVALS
  // ========================================

  static async expireOld(): Promise<number> {

    const query = `
      UPDATE device_approvals a
      SET approval_status = 'expired'
      FROM auth_challenges c
      WHERE a.challenge_id = c.id
        AND a.approval_status = 'pending'
        AND (
          c.expires_at <= NOW()
          OR c.consumed_at IS NOT NULL
        )
      RETURNING a.id;
    `;

    const result = await db.query(query);

    return result.rowCount ?? 0;
  }
}
