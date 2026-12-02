
import { db } from "../database/connection";

// ==========================================
// DEVICE TYPES
// ==========================================

export type DeviceStatus = "pending" | "active" | "revoked";

export type KeyAlgorithm = "Ed25519" | "ECDSA-P256";

export interface Device {
  id: string;
  user_id: string;
  device_name: string;
  device_public_key: string;
  key_algorithm: KeyAlgorithm;
  device_status: DeviceStatus;
  registered_at: Date;
  last_seen_at: Date | null;
}

export interface RegisterDeviceInput {
  user_id: string;
  device_name: string;
  device_public_key: string;
  key_algorithm: KeyAlgorithm;
}

// ==========================================
// DEVICE MODEL
// ==========================================

export class DeviceModel {

  // Register a new device
  static async create(
    input: RegisterDeviceInput
  ): Promise<Device | null> {

    const query = `
      INSERT INTO devices (
        user_id,
        device_name,
        device_public_key,
        key_algorithm
      )
      SELECT $1, $2, $3, $4
      WHERE EXISTS (
        SELECT 1
        FROM users
        WHERE id = $1
        AND status = 'active'
      )
      RETURNING *;
    `;

    const result = await db.query<Device>(query, [
      input.user_id,
      input.device_name.trim(),
      input.device_public_key,
      input.key_algorithm,
    ]);

    return result.rows[0] ?? null;
  }

  // Find device by ID
  static async findById(id: string): Promise<Device | null> {

    const query = `
      SELECT *
      FROM devices
      WHERE id = $1
      LIMIT 1;
    `;

    const result = await db.query<Device>(query, [id]);

    return result.rows[0] ?? null;
  }

  // Find all devices belonging to a user
  static async findByUser(userId: string): Promise<Device[]> {

    const query = `
      SELECT *
      FROM devices
      WHERE user_id = $1
      ORDER BY registered_at DESC;
    `;

    const result = await db.query<Device>(query, [userId]);

    return result.rows;
  }

  // Find an active device
  static async findActive(id: string): Promise<Device | null> {

    const query = `
      SELECT *
      FROM devices
      WHERE id = $1
      AND device_status = 'active'
      LIMIT 1;
    `;

    const result = await db.query<Device>(query, [id]);

    return result.rows[0] ?? null;
  }

  // Activate a pending device
  static async activate(id: string): Promise<Device | null> {

    const query = `
      UPDATE devices
      SET device_status = 'active'
      WHERE id = $1
      AND device_status = 'pending'
      RETURNING *;
    `;

    const result = await db.query<Device>(query, [id]);

    return result.rows[0] ?? null;
  }

  // Revoke a device
  static async revoke(id: string): Promise<Device | null> {

    const query = `
      UPDATE devices
      SET device_status = 'revoked'
      WHERE id = $1
      AND device_status != 'revoked'
      RETURNING *;
    `;

    const result = await db.query<Device>(query, [id]);

    return result.rows[0] ?? null;
  }

  // Update device last activity
  static async updateLastSeen(id: string): Promise<boolean> {

    const query = `
      UPDATE devices
      SET last_seen_at = NOW()
      WHERE id = $1
      AND device_status = 'active'
      RETURNING id;
    `;

    const result = await db.query(query, [id]);

    return result.rowCount !== null && result.rowCount > 0;
  }

  // Check whether a public key is already registered
  static async publicKeyExists(
    publicKey: string
  ): Promise<boolean> {

    const query = `
      SELECT EXISTS (
        SELECT 1
        FROM devices
        WHERE device_public_key = $1
        AND device_status != 'revoked'
      ) AS exists;
    `;

    const result = await db.query(query, [publicKey]);

    return result.rows[0].exists;
  }
}
