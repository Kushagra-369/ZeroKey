import { db } from "../database/connection";
import type { EncryptedVoiceEmbedding } from "../utils/voice-crypto";

export class VoiceModel {
  static async saveCredential(
    userId: string,
    encrypted: EncryptedVoiceEmbedding,
    modelVersion: string,
    keyVersion = "v1"
  ) {
    await db.query(
      `INSERT INTO voice_credentials
       (user_id, encrypted_embedding, encryption_nonce, encryption_tag,
        encryption_key_version, model_version, sample_count, status)
       VALUES ($1,$2,$3,$4,$5,$6,3,'active')
       ON CONFLICT (user_id) DO UPDATE SET
         encrypted_embedding = EXCLUDED.encrypted_embedding,
         encryption_nonce = EXCLUDED.encryption_nonce,
         encryption_tag = EXCLUDED.encryption_tag,
         encryption_key_version = EXCLUDED.encryption_key_version,
         model_version = EXCLUDED.model_version,
         sample_count = 3,
         status = 'active',
         updated_at = NOW()`,
      [
        userId,
        encrypted.encryptedEmbedding,
        encrypted.nonce,
        encrypted.tag,
        keyVersion,
        modelVersion,
      ]
    );
  }

  static async getCredential(userId: string) {
    const result = await db.query(
      `SELECT encrypted_embedding, encryption_nonce, encryption_tag,
              encryption_key_version, model_version, status
       FROM voice_credentials WHERE user_id = $1`,
      [userId]
    );
    return result.rows[0] ?? null;
  }

  /**
   * Creates or safely refreshes a voice challenge for retries (when prior
   * attempt was failed/expired). Never overwrites an already-verified challenge.
   */
  static async createOrRefreshChallenge(
    userId: string,
    deviceId: string,
    approvalId: string,
    challengeText: string,
    challengeHash: Buffer
  ) {
    const result = await db.query(
      `INSERT INTO voice_login_challenges
       (user_id, device_id, approval_id, challenge_text, challenge_hash,
        expires_at, status, attempt_count)
       VALUES ($1,$2,$3,$4,$5,NOW() + INTERVAL '3 minutes','pending',1)
       ON CONFLICT (approval_id) DO UPDATE SET
         challenge_text = EXCLUDED.challenge_text,
         challenge_hash = EXCLUDED.challenge_hash,
         expires_at = NOW() + INTERVAL '3 minutes',
         consumed_at = NULL,
         verified_at = NULL,
         verification_score = NULL,
         asr_status = 'not_configured',
         antispoof_status = 'not_configured',
         transcript_preview = NULL,
         status = 'pending',
         attempt_count = voice_login_challenges.attempt_count + 1,
         updated_at = NOW()
       WHERE voice_login_challenges.status != 'verified'
       RETURNING id, challenge_text, expires_at, attempt_count`,
      [userId, deviceId, approvalId, challengeText, challengeHash]
    );
    return result.rows[0] ?? null;
  }

  static async getChallenge(approvalId: string) {
    const result = await db.query(
      `SELECT * FROM voice_login_challenges
       WHERE approval_id = $1 AND status = 'pending'
       AND consumed_at IS NULL AND expires_at > NOW()
       LIMIT 1`,
      [approvalId]
    );
    return result.rows[0] ?? null;
  }

  static async getVerifiedChallenge(approvalId: string) {
    const result = await db.query(
      `SELECT id, status, verified_at, verification_score
       FROM voice_login_challenges
       WHERE approval_id = $1 AND status = 'verified' AND verified_at IS NOT NULL
       LIMIT 1`,
      [approvalId]
    );
    return result.rows[0] ?? null;
  }

  /**
   * Atomically finishes a pending voice challenge. Returns true ONLY if this
   * call actually transitioned the row (prevents concurrent race conditions).
   */
  static async finishChallenge(
    id: string,
    status: "verified" | "failed",
    score: number | null,
    meta?: {
      asrStatus?: string;
      antispoofStatus?: string;
      transcriptPreview?: string | null;
    }
  ): Promise<boolean> {
    const res = await db.query(
      `UPDATE voice_login_challenges
       SET status = $2,
           verification_score = $3,
           asr_status = COALESCE($4, asr_status),
           antispoof_status = COALESCE($5, antispoof_status),
           transcript_preview = $6,
           verified_at = CASE WHEN $2::varchar = 'verified' THEN NOW() ELSE NULL END,
           consumed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND consumed_at IS NULL
       RETURNING id`,
      [
        id,
        status,
        score,
        meta?.asrStatus ?? "not_configured",
        meta?.antispoofStatus ?? "not_configured",
        meta?.transcriptPreview ?? null,
      ]
    );
    return res.rowCount === 1;
  }
}
