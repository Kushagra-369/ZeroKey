import { db } from "../database/connection";
import type { EncryptedVoiceEmbedding } from "../utils/voice-crypto";

export class VoiceModel {
  static async saveCredential(
    userId: string,
    encrypted: EncryptedVoiceEmbedding,
    modelVersion: string
  ) {
    await db.query(
      `INSERT INTO voice_credentials
       (user_id, encrypted_embedding, encryption_nonce, encryption_tag,
        encryption_key_version, model_version, sample_count, status)
       VALUES ($1,$2,$3,$4,'v1',$5,3,'active')
       ON CONFLICT (user_id) DO UPDATE SET
         encrypted_embedding = EXCLUDED.encrypted_embedding,
         encryption_nonce = EXCLUDED.encryption_nonce,
         encryption_tag = EXCLUDED.encryption_tag,
         encryption_key_version = EXCLUDED.encryption_key_version,
         model_version = EXCLUDED.model_version,
         sample_count = 3,
         status = 'active',
         updated_at = NOW()`,
      [userId, encrypted.encryptedEmbedding, encrypted.nonce,
       encrypted.tag, modelVersion]
    );
  }

  static async getCredential(userId: string) {
    const result = await db.query(
      `SELECT encrypted_embedding, encryption_nonce, encryption_tag,
              model_version, status
       FROM voice_credentials WHERE user_id = $1`,
      [userId]
    );
    return result.rows[0] ?? null;
  }

  static async createChallenge(
    userId: string,
    deviceId: string,
    approvalId: string,
    challengeText: string,
    challengeHash: Buffer
  ) {
    const result = await db.query(
      `INSERT INTO voice_login_challenges
       (user_id, device_id, approval_id, challenge_text, challenge_hash,
        expires_at)
       VALUES ($1,$2,$3,$4,$5,NOW() + INTERVAL '2 minutes')
       RETURNING id, challenge_text, expires_at`,
      [userId, deviceId, approvalId, challengeText, challengeHash]
    );
    return result.rows[0];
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

  static async finishChallenge(
    id: string,
    status: "verified" | "failed",
    score: number | null
  ) {
    await db.query(
      `UPDATE voice_login_challenges
       SET status = $2, verification_score = $3,
           verified_at = CASE WHEN $2 = 'verified' THEN NOW() ELSE NULL END,
           consumed_at = NOW()
       WHERE id = $1 AND status = 'pending' AND consumed_at IS NULL`,
      [id, status, score]
    );
  }
}
