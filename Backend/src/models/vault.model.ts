
import { db } from "../database/connection";
import { PoolClient } from "pg";

// ==========================================
// TYPES
// ==========================================

export interface Vault {
  id: string;
  user_id: string;
  ciphertext: Buffer;
  nonce: Buffer;
  encryption_algorithm: string;
  key_version: number;
  created_at: Date;
  updated_at: Date;
}

export interface VaultKeyEnvelope {
  id: string;
  vault_id: string;
  device_id: string;
  encrypted_vault_key: Buffer;
  wrapping_algorithm: string;
  key_version: number;
  created_at: Date;
}

export interface CreateVaultInput {
  user_id: string;
  device_id: string;
  ciphertext: Buffer;
  nonce: Buffer;
  encrypted_vault_key: Buffer;
  wrapping_algorithm: string;
}

// ==========================================
// VAULT MODEL
// ==========================================

export class VaultModel {

  // ========================================
  // CREATE VAULT
  // ========================================

  static async create(
    input: CreateVaultInput
  ): Promise<Vault | null> {

    if (
      !Buffer.isBuffer(input.ciphertext) ||
      input.ciphertext.length === 0 ||
      !Buffer.isBuffer(input.nonce) ||
      input.nonce.length !== 12 ||
      !Buffer.isBuffer(input.encrypted_vault_key) ||
      input.encrypted_vault_key.length === 0 ||
      !input.wrapping_algorithm.trim()
    ) {
      throw new Error("Invalid vault encryption data");
    }

    const client: PoolClient = await db.connect();

    try {
      await client.query("BEGIN");

      const vaultQuery = `
        INSERT INTO vaults (
          user_id,
          ciphertext,
          nonce
        )
        SELECT $1, $3, $4
        WHERE EXISTS (
          SELECT 1
          FROM devices
          WHERE id = $2
            AND user_id = $1
            AND device_status = 'active'
        )
        AND EXISTS (
          SELECT 1
          FROM users
          WHERE id = $1
            AND status = 'active'
        )
        RETURNING *;
      `;

      const vaultResult = await client.query<Vault>(
        vaultQuery,
        [
          input.user_id,
          input.device_id,
          input.ciphertext,
          input.nonce,
        ]
      );

      if (vaultResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return null;
      }

      const vault = vaultResult.rows[0];

      const envelopeQuery = `
        INSERT INTO vault_key_envelopes (
          vault_id,
          device_id,
          encrypted_vault_key,
          wrapping_algorithm,
          key_version
        )
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id;
      `;

      await client.query(envelopeQuery, [
        vault.id,
        input.device_id,
        input.encrypted_vault_key,
        input.wrapping_algorithm,
        vault.key_version,
      ]);

      await client.query("COMMIT");

      return vault;

    } catch (error) {
      await client.query("ROLLBACK");
      throw error;

    } finally {
      client.release();
    }
  }

  // ========================================
  // FIND VAULT BY USER
  // ========================================

  static async findByUser(
    userId: string
  ): Promise<Vault | null> {

    const query = `
      SELECT *
      FROM vaults
      WHERE user_id = $1
      LIMIT 1;
    `;

    const result = await db.query<Vault>(
      query,
      [userId]
    );

    return result.rows[0] ?? null;
  }

  // ========================================
  // GET VAULT FOR AUTHORIZED DEVICE
  // ========================================

  static async findForDevice(
    userId: string,
    deviceId: string
  ) {

    const query = `
      SELECT
        v.id,
        v.user_id,
        v.ciphertext,
        v.nonce,
        v.encryption_algorithm,
        v.key_version,
        v.created_at,
        v.updated_at,
        e.encrypted_vault_key,
        e.wrapping_algorithm

      FROM vaults v

      INNER JOIN vault_key_envelopes e
        ON e.vault_id = v.id
        AND e.key_version = v.key_version

      INNER JOIN devices d
        ON d.id = e.device_id
        AND d.user_id = v.user_id

      INNER JOIN users u
        ON u.id = v.user_id

      WHERE v.user_id = $1
        AND d.id = $2
        AND d.device_status = 'active'
        AND u.status = 'active'

      LIMIT 1;
    `;

    const result = await db.query(query, [
      userId,
      deviceId,
    ]);

    return result.rows[0] ?? null;
  }

  // ========================================
  // UPDATE ENCRYPTED VAULT
  // ========================================

  static async update(
    userId: string,
    ciphertext: Buffer,
    nonce: Buffer
  ): Promise<Vault | null> {

    if (
      !Buffer.isBuffer(ciphertext) ||
      ciphertext.length === 0 ||
      !Buffer.isBuffer(nonce) ||
      nonce.length !== 12
    ) {
      throw new Error("Invalid encrypted vault data");
    }

    const query = `
      UPDATE vaults
      SET
        ciphertext = $2,
        nonce = $3,
        updated_at = NOW()
      WHERE user_id = $1
      RETURNING *;
    `;

    const result = await db.query<Vault>(
      query,
      [userId, ciphertext, nonce]
    );

    return result.rows[0] ?? null;
  }

  // ========================================
  // ADD DEVICE KEY ENVELOPE
  // ========================================

  static async addKeyEnvelope(
    vaultId: string,
    userId: string,
    deviceId: string,
    encryptedVaultKey: Buffer,
    wrappingAlgorithm: string
  ): Promise<VaultKeyEnvelope | null> {

    if (
      !Buffer.isBuffer(encryptedVaultKey) ||
      encryptedVaultKey.length === 0 ||
      !wrappingAlgorithm.trim()
    ) {
      throw new Error("Invalid vault key envelope");
    }

    const query = `
      INSERT INTO vault_key_envelopes (
        vault_id,
        device_id,
        encrypted_vault_key,
        wrapping_algorithm,
        key_version
      )
      SELECT
        v.id,
        d.id,
        $4,
        $5,
        v.key_version

      FROM vaults v

      INNER JOIN devices d
        ON d.user_id = v.user_id

      INNER JOIN users u
        ON u.id = v.user_id

      WHERE v.id = $1
        AND v.user_id = $2
        AND d.id = $3
        AND d.device_status = 'active'
        AND u.status = 'active'

      ON CONFLICT (vault_id, device_id, key_version)
      DO NOTHING

      RETURNING *;
    `;

    const result = await db.query<VaultKeyEnvelope>(
      query,
      [
        vaultId,
        userId,
        deviceId,
        encryptedVaultKey,
        wrappingAlgorithm,
      ]
    );

    return result.rows[0] ?? null;
  }

  // ========================================
  // GET DEVICE KEY ENVELOPE
  // ========================================

  static async getKeyEnvelope(
    vaultId: string,
    deviceId: string
  ): Promise<VaultKeyEnvelope | null> {

    const query = `
      SELECT e.*
      FROM vault_key_envelopes e

      INNER JOIN vaults v
        ON v.id = e.vault_id
        AND v.key_version = e.key_version

      INNER JOIN devices d
        ON d.id = e.device_id
        AND d.user_id = v.user_id

      WHERE e.vault_id = $1
        AND e.device_id = $2
        AND d.device_status = 'active'

      LIMIT 1;
    `;

    const result = await db.query<VaultKeyEnvelope>(
      query,
      [vaultId, deviceId]
    );

    return result.rows[0] ?? null;
  }
}
