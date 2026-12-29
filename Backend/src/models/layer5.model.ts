import { db } from "../database/connection";

export const LAYER5_COMPONENTS = [
  "left_palm",
  "right_palm",
  "both_eyes_iris",
  "normal_signature",
] as const;

export type Layer5Component = (typeof LAYER5_COMPONENTS)[number];

export function isLayer5Component(value: unknown): value is Layer5Component {
  return (
    typeof value === "string" &&
    (LAYER5_COMPONENTS as readonly string[]).includes(value)
  );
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
    sampleCount: number;
    featureVersion?: string;
  }) {
    await db.query(
      `INSERT INTO layer5_credentials (
         user_id, component, encrypted_template, encryption_nonce, encryption_tag,
         encryption_key_version, modality_type, is_experimental, validation_status,
         feature_version, sample_count, status
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,'unvalidated',$8,$9,'active')
       ON CONFLICT (user_id, component) DO UPDATE SET
         encrypted_template = EXCLUDED.encrypted_template,
         encryption_nonce = EXCLUDED.encryption_nonce,
         encryption_tag = EXCLUDED.encryption_tag,
         encryption_key_version = EXCLUDED.encryption_key_version,
         modality_type = EXCLUDED.modality_type,
         is_experimental = TRUE,
         validation_status = 'unvalidated',
         feature_version = EXCLUDED.feature_version,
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
        params.featureVersion ?? "v1",
        params.sampleCount,
      ]
    );
  }

  static async getCredential(userId: string, component: Layer5Component) {
    const res = await db.query(
      `SELECT id, component, encrypted_template, encryption_nonce, encryption_tag,
              encryption_key_version, modality_type, is_experimental, validation_status,
              feature_version, sample_count, status
       FROM layer5_credentials
       WHERE user_id = $1 AND component = $2 AND status = 'active'
       LIMIT 1`,
      [userId, component]
    );
    return res.rows[0] ?? null;
  }

  static async getEnrollmentMap(userId: string): Promise<Record<Layer5Component, boolean>> {
    const res = await db.query<{ component: string }>(
      `SELECT component FROM layer5_credentials WHERE user_id = $1 AND status = 'active'`,
      [userId]
    );
    const enrolled = new Set(res.rows.map((r) => r.component));
    return {
      left_palm: enrolled.has("left_palm"),
      right_palm: enrolled.has("right_palm"),
      both_eyes_iris: enrolled.has("both_eyes_iris"),
      normal_signature: enrolled.has("normal_signature"),
    };
  }

  static async createOrRefreshChallenge(params: {
    userId: string;
    deviceId: string;
    approvalId: string;
    component: Layer5Component;
    challengeHash: Buffer;
    challengePrompt: string;
  }) {
    const res = await db.query(
      `INSERT INTO layer5_login_verifications (
         user_id, device_id, approval_id, component, challenge_hash,
         challenge_prompt, attempt_count, status, expires_at
       )
       VALUES ($1,$2,$3,$4,$5,$6,1,'pending',NOW() + INTERVAL '3 minutes')
       ON CONFLICT (approval_id, component) DO UPDATE SET
         challenge_hash = EXCLUDED.challenge_hash,
         challenge_prompt = EXCLUDED.challenge_prompt,
         attempt_count = layer5_login_verifications.attempt_count + 1,
         verification_score = NULL,
         status = 'pending',
         verified_at = NULL,
         consumed_at = NULL,
         expires_at = NOW() + INTERVAL '3 minutes',
         updated_at = NOW()
       WHERE layer5_login_verifications.status != 'verified'
       RETURNING id, component, challenge_prompt, expires_at, attempt_count`,
      [
        params.userId,
        params.deviceId,
        params.approvalId,
        params.component,
        params.challengeHash,
        params.challengePrompt,
      ]
    );
    return res.rows[0] ?? null;
  }

  static async getPendingChallenge(approvalId: string, component: Layer5Component) {
    const res = await db.query(
      `SELECT * FROM layer5_login_verifications
       WHERE approval_id = $1 AND component = $2
         AND status = 'pending'
         AND consumed_at IS NULL
         AND expires_at > NOW()
       LIMIT 1`,
      [approvalId, component]
    );
    return res.rows[0] ?? null;
  }

  static async finishChallenge(
    id: string,
    status: "verified" | "failed",
    score: number,
    threshold: number
  ): Promise<boolean> {
    const res = await db.query(
      `UPDATE layer5_login_verifications
       SET status = $2::varchar,
           verification_score = $3,
           threshold_used = $4,
           verified_at = CASE WHEN $2::text = 'verified' THEN NOW() ELSE NULL END,
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND consumed_at IS NULL
       RETURNING id`,
      [id, status, Math.max(-1, Math.min(1, score)), threshold]
    );
    return res.rowCount === 1;
  }

  static async getLoginVerificationMap(approvalId: string): Promise<Record<Layer5Component, string>> {
    const res = await db.query<{ component: string; status: string }>(
      `SELECT component, status FROM layer5_login_verifications WHERE approval_id = $1`,
      [approvalId]
    );
    const map: Record<Layer5Component, string> = {
      left_palm: "pending",
      right_palm: "pending",
      both_eyes_iris: "pending",
      normal_signature: "pending",
    };
    for (const row of res.rows) {
      if (isLayer5Component(row.component)) {
        map[row.component] = row.status;
      }
    }
    return map;
  }
}
