
import { db } from "../database/connection";
import { randomUUID } from "crypto";

export interface User {
  id: string;
  display_name: string;
  status: "active" | "suspended" | "disabled";
  created_at: Date;
  updated_at: Date;
}

export interface CreateUserInput {
  display_name: string;
}

export class UserModel {

  // Create a new user
  static async create(input: CreateUserInput): Promise<User> {
    const id = randomUUID();

    const query = `
      INSERT INTO users (id, display_name)
      VALUES ($1, $2)
      RETURNING *;
    `;

    const result = await db.query<User>(query, [
      id,
      input.display_name.trim(),
    ]);

    return result.rows[0];
  }

  // Find user by ID
  static async findById(id: string): Promise<User | null> {
    const query = `
      SELECT *
      FROM users
      WHERE id = $1
      LIMIT 1;
    `;

    const result = await db.query<User>(query, [id]);

    return result.rows[0] ?? null;
  }

  // Get all active users
  static async findAll(): Promise<User[]> {
    const query = `
      SELECT *
      FROM users
      WHERE status = 'active'
      ORDER BY created_at DESC;
    `;

    const result = await db.query<User>(query);

    return result.rows;
  }

  // Update user display name
  static async update(
    id: string,
    displayName: string
  ): Promise<User | null> {
    const query = `
      UPDATE users
      SET display_name = $2,
          updated_at = NOW()
      WHERE id = $1
      RETURNING *;
    `;

    const result = await db.query<User>(query, [
      id,
      displayName.trim(),
    ]);

    return result.rows[0] ?? null;
  }

  // Change user status
  static async updateStatus(
    id: string,
    status: User["status"]
  ): Promise<User | null> {
    const query = `
      UPDATE users
      SET status = $2,
          updated_at = NOW()
      WHERE id = $1
      RETURNING *;
    `;

    const result = await db.query<User>(query, [id, status]);

    return result.rows[0] ?? null;
  }
}
