import { createHash } from "crypto";
import type { PoolClient } from "pg";
import { db } from "../database/connection";

export const LAYER5_COMPONENTS = [
  "left_eye",
  "right_eye",
  "left_palm",
  "right_palm",
  "signature",
] as const;

export const LEGACY_LAYER5_COMPONENTS = [
  "both_eyes_iris",
  "normal_signature",
  "custom_dynamic_pattern",
] as const;

export type Layer5Component = (typeof LAYER5_COMPONENTS)[number];

export const LAYER5_MAX_ATTEMPTS = 5;
export const LAYER5_CHALLENGE_TTL_SECONDS = 180; // 3 minutes
export const LAYER5_AAD_VERSION = "v2-aad-user-factor";

export const LAYER5_ALGORITHMS: Record<Layer5Component, string> = {
  left_eye: "daugman-loggabor-periocular-v2",
  right_eye: "daugman-loggabor-periocular-v2",
  left_palm: "compcode-ordinal-gabor-v1",
  right_palm: "compcode-ordinal-gabor-v1",
  signature: "multivariate-dtw-kinematic-v1",
};

export function isLayer5Component(value: unknown): value is Layer5Component {
  return (
    typeof value === "string" &&
    (LAYER5_COMPONENTS as readonly string[]).includes(value)
  );
}

export function isLegacyLayer5Component(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (LEGACY_LAYER5_COMPONENTS as readonly string[]).includes(value)
  );
}

export function buildLayer5Aad(
  userId: string,
  component: Layer5Component,
  algorithmVersion: string
): Buffer {
  return Buffer.from(
    `ZEROKey-LAYER5-TPL-AAD-v2:${userId}:${component}:${algorithmVersion}`,
    "utf8"
  );
}

export function hashLayer5LoginChallenge(params: {
  approvalId: string;
  challengeId: string;
  userId: string;
  deviceId: string;
  component: Layer5Component;
  challenge: string;
}): Buffer {
  return createHash("sha256")
    .update(
      `ZEROKey-LAYER5-CHALLENGE-v2:${params.approvalId}:${params.challengeId}:${params.userId}:${params.deviceId}:${params.component}:${params.challenge}`,
      "utf8"
    )
    .digest();
}

export interface Layer5CredentialRow {
  id: string;
  user_id: string;
  component: Layer5Component;
  encrypted_template: Buffer;
  encryption_nonce: Buffer;
  encryption_tag: Buffer;
  encryption_key_version: string;
  modality_type: string;
  is_experimental: boolean;
  is_legacy: boolean;
  is_authoritative: boolean;
  validation_status: string;
  feature_version: string;
  algorithm_version: string | null;
  aad_version: string | null;
  quality_score: number | null;
  has_real_pressure: boolean;
  sample_count: number;
  status: string;
}

export interface Layer5LoginVerificationRow {
  id: string;
  user_id: string;
  device_id: string;
  approval_id: string;
  challenge_id: string | null;
  component: string;
  challenge_hash: Buffer | null;
  challenge_prompt: string | null;
  attempt_count: number;
  max_attempts: number;
  verification_method: string | null;
  is_authoritative: boolean;
  liveness_status: string | null;
  quality_score: number | null;
  status: "pending" | "verified" | "failed" | "expired" | "locked";
  expires_at: Date;
  verified_at: Date | null;
  consumed_at: Date | null;
  locked_at: Date | null;
}

export class Layer5Model {
  static async saveCredential(params: {
    userId: string;
    component: Layer5Component;
    encryptedTemplate: Buffer;
    nonce: Buffer;
    tag: Buffer;
    keyVersion: string;
    modalityType: string;
    algorithmVersion: string;
    validationStatus: string;
    qualityScore: number;
    hasRealPressure?: boolean;
    sampleCount: number;
    sampleHashes: string[];
  }): Promise<void> {
    const client = await db.connect();
    try {
      await client.query("BEGIN");

      await client.query(
        `INSERT INTO layer5_credentials (
           user_id, component, encrypted_template, encryption_nonce, encryption_tag,
           encryption_key_version, modality_type, is_experimental, is_legacy,
           is_authoritative, validation_status, feature_version, algorithm_version,
           aad_version, quality_score, has_real_pressure, sample_count, status
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,FALSE,TRUE,$8,'v2',$9,$10,$11,$12,$13,'active')
         ON CONFLICT (user_id, component) DO UPDATE SET
           encrypted_template = EXCLUDED.encrypted_template,
           encryption_nonce = EXCLUDED.encryption_nonce,
           encryption_tag = EXCLUDED.encryption_tag,
           encryption_key_version = EXCLUDED.encryption_key_version,
           modality_type = EXCLUDED.modality_type,
           is_experimental = TRUE,
           is_legacy = FALSE,
           is_authoritative = TRUE,
           validation_status = EXCLUDED.validation_status,
           feature_version = EXCLUDED.feature_version,
           algorithm_version = EXCLUDED.algorithm_version,
           aad_version = EXCLUDED.aad_version,
           quality_score = EXCLUDED.quality_score,
           has_real_pressure = EXCLUDED.has_real_pressure,
           sample_count = EXCLUDED.sample_count,
           status = 'active',
           updated_at = NOW()`,
        [
          params.userId,
          params.component,
          params.encryptedTemplate,
          params.nonce,
          params.tag,
          params.keyVersion,
          params.modalityType,
          params.validationStatus,
          params.algorithmVersion,
          LAYER5_AAD_VERSION,
          params.qualityScore,
          Boolean(params.hasRealPressure),
          params.sampleCount,
        ]
      );

      for (const hash of params.sampleHashes) {
        await client.query(
          `INSERT INTO layer5_used_sample_hashes (user_id, component, sample_sha256, purpose)
           VALUES ($1, $2, $3, 'enroll')
           ON CONFLICT (user_id, component, sample_sha256) DO NOTHING`,
          [params.userId, params.component, hash]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  static async getActiveCredential(
    userId: string,
    component: Layer5Component
  ): Promise<Layer5CredentialRow | null> {
    const res = await db.query<Layer5CredentialRow>(
      `SELECT id, user_id, component, encrypted_template, encryption_nonce, encryption_tag,
              encryption_key_version, modality_type, is_experimental, is_legacy,
              is_authoritative, validation_status, feature_version, algorithm_version,
              aad_version, quality_score, has_real_pressure, sample_count, status
       FROM layer5_credentials
       WHERE user_id = $1
         AND component = $2
         AND status = 'active'
         AND is_legacy = FALSE
         AND is_authoritative = TRUE
         AND algorithm_version = $3
       LIMIT 1`,
      [userId, component, LAYER5_ALGORITHMS[component]]
    );
    return res.rows[0] ?? null;
  }

  static async getUsedSampleHashes(
    userId: string,
    component: Layer5Component,
    limit = 200
  ): Promise<string[]> {
    const res = await db.query<{ sample_sha256: string }>(
      `SELECT sample_sha256
       FROM layer5_used_sample_hashes
       WHERE user_id = $1 AND component = $2
       ORDER BY created_at DESC
       LIMIT $3`,
      [userId, component, limit]
    );
    return res.rows.map((r) => r.sample_sha256.trim());
  }

  static async recordUsedSampleHashes(
    client: PoolClient,
    userId: string,
    component: Layer5Component,
    hashes: string[],
    purpose: "enroll" | "login"
  ): Promise<void> {
    for (const hash of hashes) {
      await client.query(
        `INSERT INTO layer5_used_sample_hashes (user_id, component, sample_sha256, purpose)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, component, sample_sha256) DO NOTHING`,
        [userId, component, hash, purpose]
      );
    }
  }

  static async getEnrollmentMap(
    userId: string
  ): Promise<Record<Layer5Component, boolean>> {
    const res = await db.query<{
      component: string;
      algorithm_version: string | null;
      is_legacy: boolean;
      is_authoritative: boolean;
    }>(
      `SELECT component, algorithm_version, is_legacy, is_authoritative
       FROM layer5_credentials
       WHERE user_id = $1
         AND status = 'active'
         AND is_legacy = FALSE
         AND is_authoritative = TRUE`,
      [userId]
    );
    const valid = new Set<string>();
    for (const r of res.rows) {
      if (
        isLayer5Component(r.component) &&
        r.algorithm_version === LAYER5_ALGORITHMS[r.component]
      ) {
        valid.add(r.component);
      }
    }
    return {
      left_eye: valid.has("left_eye"),
      right_eye: valid.has("right_eye"),
      left_palm: valid.has("left_palm"),
      right_palm: valid.has("right_palm"),
      signature: valid.has("signature"),
    };
  }

  static async createOrRefreshChallenge(params: {
    userId: string;
    deviceId: string;
    approvalId: string;
    challengeId: string;
    component: Layer5Component;
    challengeHash: Buffer;
    challengePrompt: string;
    ttlSeconds?: number;
  }): Promise<
    | {
        state: "created";
        row: {
          id: string;
          component: Layer5Component;
          challenge_prompt: string;
          expires_at: Date;
          attempt_count: number;
          max_attempts: number;
        };
      }
    | { state: "already_verified" }
    | { state: "locked"; attemptCount: number; maxAttempts: number }
    | { state: "expired" }
    | { state: "binding_mismatch" }
  > {
    const ttl = Math.min(
      Math.max(Math.floor(params.ttlSeconds ?? LAYER5_CHALLENGE_TTL_SECONDS), 60),
      300
    );

    const client = await db.connect();
    try {
      await client.query("BEGIN");

      const existingRes = await client.query<Layer5LoginVerificationRow>(
        `SELECT id, user_id, device_id, approval_id, challenge_id, component,
                attempt_count, max_attempts, status, expires_at, consumed_at
         FROM layer5_login_verifications
         WHERE approval_id = $1 AND component = $2
         LIMIT 1
         FOR UPDATE`,
        [params.approvalId, params.component]
      );

      const existing = existingRes.rows[0];
      if (existing) {
        if (
          existing.user_id !== params.userId ||
          existing.device_id !== params.deviceId ||
          (existing.challenge_id !== null && existing.challenge_id !== params.challengeId)
        ) {
          await client.query("ROLLBACK");
          return { state: "binding_mismatch" };
        }

        if (existing.status === "verified" && existing.consumed_at === null) {
          if (new Date(existing.expires_at).getTime() <= Date.now()) {
            await client.query(
              `UPDATE layer5_login_verifications
               SET status = 'expired', updated_at = NOW()
               WHERE id = $1`,
              [existing.id]
            );
            await client.query("COMMIT");
            return { state: "expired" };
          }
          await client.query("COMMIT");
          return { state: "already_verified" };
        }

        if (
          existing.status === "locked" ||
          existing.consumed_at !== null ||
          existing.attempt_count >= existing.max_attempts
        ) {
          await client.query("ROLLBACK");
          return {
            state: "locked",
            attemptCount: existing.attempt_count,
            maxAttempts: existing.max_attempts,
          };
        }

        const updatedRes = await client.query<{
          id: string;
          component: Layer5Component;
          challenge_prompt: string;
          expires_at: Date;
          attempt_count: number;
          max_attempts: number;
        }>(
          `UPDATE layer5_login_verifications
           SET challenge_hash = $2,
               challenge_prompt = $3,
               challenge_id = $4,
               verification_method = $5,
               is_authoritative = TRUE,
               status = 'pending',
               verified_at = NULL,
               expires_at = NOW() + ($6 * INTERVAL '1 second'),
               updated_at = NOW()
           WHERE id = $1
             AND status IN ('pending', 'failed', 'expired')
             AND consumed_at IS NULL
             AND attempt_count < max_attempts
           RETURNING id, component, challenge_prompt, expires_at, attempt_count, max_attempts`,
          [
            existing.id,
            params.challengeHash,
            params.challengePrompt,
            params.challengeId,
            LAYER5_ALGORITHMS[params.component],
            ttl,
          ]
        );
        await client.query("COMMIT");
        if (!updatedRes.rows[0]) {
          return {
            state: "locked",
            attemptCount: existing.attempt_count,
            maxAttempts: existing.max_attempts,
          };
        }
        return { state: "created", row: updatedRes.rows[0] };
      }

      const insertedRes = await client.query<{
        id: string;
        component: Layer5Component;
        challenge_prompt: string;
        expires_at: Date;
        attempt_count: number;
        max_attempts: number;
      }>(
        `INSERT INTO layer5_login_verifications (
           user_id, device_id, approval_id, challenge_id, component,
           challenge_hash, challenge_prompt, attempt_count, max_attempts,
           verification_method, is_authoritative, status, expires_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,TRUE,'pending',NOW() + ($10 * INTERVAL '1 second'))
         RETURNING id, component, challenge_prompt, expires_at, attempt_count, max_attempts`,
        [
          params.userId,
          params.deviceId,
          params.approvalId,
          params.challengeId,
          params.component,
          params.challengeHash,
          params.challengePrompt,
          LAYER5_MAX_ATTEMPTS,
          LAYER5_ALGORITHMS[params.component],
          ttl,
        ]
      );
      await client.query("COMMIT");
      return { state: "created", row: insertedRes.rows[0] };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  static async lockVerificationForUpdate(
    client: PoolClient,
    approvalId: string,
    component: Layer5Component
  ): Promise<Layer5LoginVerificationRow | null> {
    const res = await client.query<Layer5LoginVerificationRow>(
      `SELECT id, user_id, device_id, approval_id, challenge_id, component,
              challenge_hash, challenge_prompt, attempt_count, max_attempts,
              verification_method, is_authoritative, liveness_status, quality_score,
              status, expires_at, verified_at, consumed_at, locked_at
       FROM layer5_login_verifications
       WHERE approval_id = $1 AND component = $2
       LIMIT 1
       FOR UPDATE`,
      [approvalId, component]
    );
    return res.rows[0] ?? null;
  }

  static async recordFailure(
    client: PoolClient,
    id: string
  ): Promise<{ attemptCount: number; maxAttempts: number; locked: boolean }> {
    const res = await client.query<{
      attempt_count: number;
      max_attempts: number;
      status: string;
    }>(
      `UPDATE layer5_login_verifications
       SET attempt_count = attempt_count + 1,
           status = CASE WHEN attempt_count + 1 >= max_attempts THEN 'locked' ELSE 'pending' END,
           locked_at = CASE WHEN attempt_count + 1 >= max_attempts THEN NOW() ELSE locked_at END,
           last_attempt_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
         AND status != 'verified'
         AND consumed_at IS NULL
       RETURNING attempt_count, max_attempts, status`,
      [id]
    );
    const row = res.rows[0];
    if (!row) {
      return {
        attemptCount: LAYER5_MAX_ATTEMPTS,
        maxAttempts: LAYER5_MAX_ATTEMPTS,
        locked: true,
      };
    }
    return {
      attemptCount: row.attempt_count,
      maxAttempts: row.max_attempts,
      locked: row.status === "locked",
    };
  }

  static async markExpired(client: PoolClient, id: string): Promise<void> {
    await client.query(
      `UPDATE layer5_login_verifications
       SET status = 'expired', updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND consumed_at IS NULL`,
      [id]
    );
  }

  static async markVerified(
    client: PoolClient,
    params: {
      id: string;
      verificationMethod: string;
      livenessStatus: string;
      qualityScore: number;
    }
  ): Promise<boolean> {
    const res = await client.query(
      `UPDATE layer5_login_verifications
       SET status = 'verified',
           attempt_count = attempt_count + 1,
           verification_method = $2,
           is_authoritative = TRUE,
           liveness_status = $3,
           quality_score = $4,
           verified_at = NOW(),
           last_attempt_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
         AND status = 'pending'
         AND consumed_at IS NULL
         AND expires_at > NOW()
         AND attempt_count < max_attempts
       RETURNING id`,
      [params.id, params.verificationMethod, params.livenessStatus, params.qualityScore]
    );
    return res.rowCount === 1;
  }

  static async getLoginVerificationMap(
    approvalId: string
  ): Promise<Record<Layer5Component, string>> {
    const res = await db.query<{
      component: string;
      status: string;
      is_authoritative: boolean;
      is_expired: boolean;
    }>(
      `SELECT component, status, is_authoritative, (expires_at <= NOW()) AS is_expired
       FROM layer5_login_verifications
       WHERE approval_id = $1 AND consumed_at IS NULL`,
      [approvalId]
    );
    const map: Record<Layer5Component, string> = {
      left_eye: "pending",
      right_eye: "pending",
      left_palm: "pending",
      right_palm: "pending",
      signature: "pending",
    };
    for (const row of res.rows) {
      if (isLayer5Component(row.component)) {
        if (row.status === "verified" && (!row.is_authoritative || row.is_expired)) {
          map[row.component] = row.is_expired ? "expired" : "pending";
        } else if (row.status === "pending" && row.is_expired) {
          map[row.component] = "expired";
        } else {
          map[row.component] = row.status;
        }
      }
    }
    return map;
  }
}
