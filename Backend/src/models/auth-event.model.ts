
import { db } from "../database/connection";

// ==========================================
// TYPES
// ==========================================

export type AuthEventResult =
  | "success"
  | "failure"
  | "blocked";

export type AuthEventType =
  | "login_attempt"
  | "login_success"
  | "login_failure"
  | "device_registered"
  | "device_revoked"
  | "device_approval"
  | "device_rejection"
  | "totp_enrollment"
  | "totp_verification"
  | "layer5_enrollment"
  | "layer5_verification"
  | "vault_created"
  | "vault_access"
  | "vault_update"
  | "vault_lock"
  | "suspicious_activity";

export interface AuthEvent {
  id: string;
  user_id: string | null;
  device_id: string | null;
  event_type: string;
  result: AuthEventResult;
  details: Record<string, unknown>;
  created_at: Date;
}

export interface CreateAuthEventInput {
  user_id?: string | null;
  device_id?: string | null;
  event_type: AuthEventType;
  result: AuthEventResult;
  details?: Record<string, unknown>;
}

// ==========================================
// AUTH EVENT MODEL
// ==========================================

export class AuthEventModel {

  // ========================================
  // CREATE SECURITY EVENT
  // ========================================

  static async create(
    input: CreateAuthEventInput
  ): Promise<AuthEvent> {

    const query = `
      INSERT INTO auth_events (
        user_id,
        device_id,
        event_type,
        result,
        details
      )
      VALUES ($1, $2, $3, $4, $5::jsonb)
      RETURNING *;
    `;

    const result = await db.query<AuthEvent>(
      query,
      [
        input.user_id ?? null,
        input.device_id ?? null,
        input.event_type,
        input.result,
        JSON.stringify(input.details ?? {}),
      ]
    );

    return result.rows[0];
  }

  // ========================================
  // FIND EVENT BY ID
  // ========================================

  static async findById(
    id: string
  ): Promise<AuthEvent | null> {

    const query = `
      SELECT *
      FROM auth_events
      WHERE id = $1
      LIMIT 1;
    `;

    const result = await db.query<AuthEvent>(
      query,
      [id]
    );

    return result.rows[0] ?? null;
  }

  // ========================================
  // GET USER SECURITY HISTORY
  // ========================================

  static async findByUser(
    userId: string,
    limit = 50,
    offset = 0
  ): Promise<AuthEvent[]> {

    const safeLimit = Math.min(
      Math.max(Math.floor(limit), 1),
      100
    );

    const safeOffset = Math.max(
      Math.floor(offset),
      0
    );

    const query = `
      SELECT *
      FROM auth_events
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT $2 OFFSET $3;
    `;

    const result = await db.query<AuthEvent>(
      query,
      [userId, safeLimit, safeOffset]
    );

    return result.rows;
  }

  // ========================================
  // GET DEVICE SECURITY HISTORY
  // ========================================

  static async findByDevice(
    deviceId: string,
    limit = 50
  ): Promise<AuthEvent[]> {

    const safeLimit = Math.min(
      Math.max(Math.floor(limit), 1),
      100
    );

    const query = `
      SELECT *
      FROM auth_events
      WHERE device_id = $1
      ORDER BY created_at DESC
      LIMIT $2;
    `;

    const result = await db.query<AuthEvent>(
      query,
      [deviceId, safeLimit]
    );

    return result.rows;
  }

  // ========================================
  // GET FAILED AUTHENTICATION ATTEMPTS
  // ========================================

  static async findFailures(
    userId: string,
    limit = 20
  ): Promise<AuthEvent[]> {

    const safeLimit = Math.min(
      Math.max(Math.floor(limit), 1),
      100
    );

    const query = `
      SELECT *
      FROM auth_events
      WHERE user_id = $1
        AND result IN ('failure', 'blocked')
      ORDER BY created_at DESC
      LIMIT $2;
    `;

    const result = await db.query<AuthEvent>(
      query,
      [userId, safeLimit]
    );

    return result.rows;
  }

  // ========================================
  // COUNT RECENT FAILED ATTEMPTS
  // ========================================

  static async countRecentFailures(
    userId: string,
    minutes = 15
  ): Promise<number> {

    const safeMinutes = Math.min(
      Math.max(Math.floor(minutes), 1),
      1440
    );

    const query = `
      SELECT COUNT(*)::int AS total
      FROM auth_events
      WHERE user_id = $1
        AND result IN ('failure', 'blocked')
        AND created_at >= NOW() - ($2 * INTERVAL '1 minute');
    `;

    const result = await db.query(
      query,
      [userId, safeMinutes]
    );

    return result.rows[0].total;
  }
}
