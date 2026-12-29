import type { Request, Response } from "express";
import multer from "multer";
import { randomBytes } from "crypto";
import { db } from "../database/connection";
import { isValidUUID } from "../utils/crypto-helpers";
import { encryptJson, decryptJson, encryptBuffer, decryptBuffer } from "../utils/aead-crypto";
import { getActiveKeyVersion } from "../utils/key-registry";
import { VaultStorageService } from "../services/vault-storage.service";
import { AuthEventModel } from "../models/auth-event.model";

const chunkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 }, // 10 MB per chunk
});

const SECRET_TYPES = ["password", "secure_note", "key_secret"] as const;
type SecretType = (typeof SECRET_TYPES)[number];

function isSecretType(v: unknown): v is SecretType {
  return typeof v === "string" && (SECRET_TYPES as readonly string[]).includes(v);
}

async function ensureUserVaultId(userId: string): Promise<string> {
  const existing = await db.query<{ id: string }>(
    `SELECT id FROM vaults WHERE user_id = $1 LIMIT 1`,
    [userId]
  );
  if (existing.rows[0]) return existing.rows[0].id;

  // Create vault anchor row with encrypted empty header (never overwrites existing vaults!)
  const header = encryptBuffer("vault", Buffer.from(JSON.stringify({ v: 1 }), "utf8"));
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO vaults (user_id, ciphertext, nonce, encryption_algorithm, key_version)
     VALUES ($1, $2, $3, 'AES-256-GCM', 1)
     ON CONFLICT (user_id) DO UPDATE SET updated_at = vaults.updated_at
     RETURNING id`,
    [userId, Buffer.concat([header.ciphertext, header.tag]), header.nonce]
  );
  return inserted.rows[0].id;
}

export class VaultController {
  static uploadChunkMiddleware = chunkUpload.single("chunk");

  static async listItems(req: Request, res: Response) {
    try {
      const userId = res.locals.auth.userId;
      const typeFilter = typeof req.query.type === "string" ? req.query.type : null;

      const params: unknown[] = [userId];
      let typeClause = "";
      if (typeFilter && ["password", "secure_note", "key_secret", "file"].includes(typeFilter)) {
        params.push(typeFilter);
        typeClause = `AND item_type = $2`;
      }

      const result = await db.query(
        `SELECT id, item_type, encrypted_metadata, metadata_nonce, metadata_tag,
                encryption_key_version, storage_state, integrity_status,
                total_size, chunk_count, created_at, updated_at
         FROM vault_items
         WHERE user_id = $1
           AND storage_state NOT IN ('deleted')
           ${typeClause}
         ORDER BY updated_at DESC`,
        params
      );

      const items = result.rows.map((row) => {
        let metadata: Record<string, unknown> = { title: "[Unreadable metadata]" };
        try {
          metadata = decryptJson<Record<string, unknown>>(
            "vault",
            row.encrypted_metadata,
            row.metadata_nonce,
            row.metadata_tag,
            row.encryption_key_version
          );
        } catch {
          row.integrity_status = "corrupted";
        }
        return {
          id: row.id,
          item_type: row.item_type,
          metadata,
          storage_state: row.storage_state,
          integrity_status: row.integrity_status,
          total_size: Number(row.total_size),
          chunk_count: row.chunk_count,
          encryption_key_version: row.encryption_key_version,
          created_at: row.created_at,
          updated_at: row.updated_at,
        };
      });

      return res.json({ success: true, data: items });
    } catch (error) {
      console.error("[VAULT LIST]", error);
      return res.status(500).json({ success: false, message: "Unable to list vault items." });
    }
  }

  static async createSecret(req: Request, res: Response) {
    try {
      const userId = res.locals.auth.userId;
      const deviceId = res.locals.auth.deviceId;
      const { item_type, metadata, payload } = req.body ?? {};

      if (!isSecretType(item_type) || !metadata || typeof metadata !== "object" || !payload || typeof payload !== "object") {
        return res.status(400).json({ success: false, message: "Invalid secret item payload." });
      }
      const title = String((metadata as any).title ?? "").trim();
      if (!title || title.length > 200) {
        return res.status(400).json({ success: false, message: "A valid title (1–200 chars) is required." });
      }

      const vaultId = await ensureUserVaultId(userId);
      const keyVersion = getActiveKeyVersion("vault");
      const encMeta = encryptJson("vault", metadata, keyVersion);
      const encPayload = encryptJson("vault", payload, keyVersion);

      const inserted = await db.query(
        `INSERT INTO vault_items (
           vault_id, user_id, item_type,
           encrypted_metadata, metadata_nonce, metadata_tag,
           encrypted_payload, payload_nonce, payload_tag,
           encryption_key_version, storage_state, integrity_status, total_size
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'committed','ok',$11)
         RETURNING id, item_type, storage_state, integrity_status, created_at, updated_at`,
        [
          vaultId,
          userId,
          item_type,
          encMeta.ciphertext,
          encMeta.nonce,
          encMeta.tag,
          encPayload.ciphertext,
          encPayload.nonce,
          encPayload.tag,
          keyVersion,
          encPayload.ciphertext.length,
        ]
      );

      await AuthEventModel.create({
        user_id: userId,
        device_id: deviceId,
        event_type: "vault_update",
        result: "success",
        details: { action: "create_secret", item_type, item_id: inserted.rows[0].id },
      });

      return res.status(201).json({
        success: true,
        data: { ...inserted.rows[0], metadata },
      });
    } catch (error) {
      console.error("[VAULT CREATE SECRET]", error);
      return res.status(500).json({ success: false, message: "Unable to create vault item." });
    }
  }

  static async getSecret(req: Request, res: Response) {
    try {
      const userId = res.locals.auth.userId;
      const itemId = String(req.params.id ?? "");
      if (!isValidUUID(itemId)) {
        return res.status(400).json({ success: false, message: "Invalid item ID." });
      }

      const result = await db.query(
        `SELECT id, item_type, encrypted_metadata, metadata_nonce, metadata_tag,
                encrypted_payload, payload_nonce, payload_tag,
                encryption_key_version, storage_state, integrity_status,
                created_at, updated_at
         FROM vault_items
         WHERE id = $1 AND user_id = $2 AND storage_state = 'committed'
         LIMIT 1`,
        [itemId, userId]
      );

      const row = result.rows[0];
      if (!row) return res.status(404).json({ success: false, message: "Vault item not found." });
      if (row.item_type === "file") {
        return res.status(400).json({ success: false, message: "Use file download endpoint for files." });
      }

      const metadata = decryptJson(
        "vault",
        row.encrypted_metadata,
        row.metadata_nonce,
        row.metadata_tag,
        row.encryption_key_version
      );
      const payload = decryptJson(
        "vault",
        row.encrypted_payload,
        row.payload_nonce,
        row.payload_tag,
        row.encryption_key_version
      );

      return res.json({
        success: true,
        data: {
          id: row.id,
          item_type: row.item_type,
          metadata,
          payload,
          integrity_status: row.integrity_status,
          encryption_key_version: row.encryption_key_version,
          created_at: row.created_at,
          updated_at: row.updated_at,
        },
      });
    } catch (error) {
      console.error("[VAULT GET SECRET]", error);
      return res.status(500).json({
        success: false,
        message: "Integrity error: unable to decrypt vault item.",
      });
    }
  }

  static async updateSecret(req: Request, res: Response) {
    try {
      const userId = res.locals.auth.userId;
      const itemId = String(req.params.id ?? "");
      const { metadata, payload } = req.body ?? {};
      if (!isValidUUID(itemId) || !metadata || !payload) {
        return res.status(400).json({ success: false, message: "Invalid update payload." });
      }

      const keyVersion = getActiveKeyVersion("vault");
      const encMeta = encryptJson("vault", metadata, keyVersion);
      const encPayload = encryptJson("vault", payload, keyVersion);

      const result = await db.query(
        `UPDATE vault_items
         SET encrypted_metadata = $3, metadata_nonce = $4, metadata_tag = $5,
             encrypted_payload = $6, payload_nonce = $7, payload_tag = $8,
             encryption_key_version = $9, total_size = $10, updated_at = NOW()
         WHERE id = $1 AND user_id = $2
           AND item_type != 'file' AND storage_state = 'committed'
         RETURNING id, updated_at`,
        [
          itemId,
          userId,
          encMeta.ciphertext,
          encMeta.nonce,
          encMeta.tag,
          encPayload.ciphertext,
          encPayload.nonce,
          encPayload.tag,
          keyVersion,
          encPayload.ciphertext.length,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ success: false, message: "Vault item not found." });
      }

      return res.json({ success: true, data: result.rows[0] });
    } catch (error) {
      console.error("[VAULT UPDATE SECRET]", error);
      return res.status(500).json({ success: false, message: "Unable to update vault item." });
    }
  }

  static async initiateFileUpload(req: Request, res: Response) {
    try {
      const userId = res.locals.auth.userId;
      const { filename, mime_type, total_size, chunk_count } = req.body ?? {};

      if (
        typeof filename !== "string" ||
        !filename.trim() ||
        filename.length > 255 ||
        !Number.isInteger(chunk_count) ||
        chunk_count < 1 ||
        chunk_count > 1000
      ) {
        return res.status(400).json({ success: false, message: "Invalid file upload parameters." });
      }

      const vaultId = await ensureUserVaultId(userId);
      const keyVersion = getActiveKeyVersion("vault");
      const safeMeta = {
        title: filename.trim().slice(0, 200),
        filename: filename.trim().slice(0, 255),
        mime_type: typeof mime_type === "string" ? mime_type.slice(0, 120) : "application/octet-stream",
        original_size: Number.isFinite(total_size) && total_size >= 0 ? total_size : 0,
      };
      const encMeta = encryptJson("vault", safeMeta, keyVersion);

      const inserted = await db.query(
        `INSERT INTO vault_items (
           vault_id, user_id, item_type,
           encrypted_metadata, metadata_nonce, metadata_tag,
           encryption_key_version, storage_state, integrity_status, total_size, chunk_count
         ) VALUES ($1,$2,'file',$3,$4,$5,$6,'staging','unverified',0,$7)
         RETURNING id, storage_state, chunk_count`,
        [
          vaultId,
          userId,
          encMeta.ciphertext,
          encMeta.nonce,
          encMeta.tag,
          keyVersion,
          chunk_count,
        ]
      );

      return res.status(201).json({
        success: true,
        data: { item_id: inserted.rows[0].id, chunk_count, storage_state: "staging" },
      });
    } catch (error) {
      console.error("[VAULT FILE INIT]", error);
      return res.status(500).json({ success: false, message: "Unable to initiate file upload." });
    }
  }

  static async uploadFileChunk(req: Request, res: Response) {
    try {
      const userId = res.locals.auth.userId;
      const itemId = String(req.params.id ?? "");
      const chunkIndex = Number(req.params.index);
      const file = req.file;

      if (!isValidUUID(itemId) || !Number.isInteger(chunkIndex) || chunkIndex < 0 || !file) {
        return res.status(400).json({ success: false, message: "Invalid chunk upload request." });
      }

      const itemRes = await db.query(
        `SELECT id, encryption_key_version, chunk_count, storage_state
         FROM vault_items
         WHERE id = $1 AND user_id = $2 AND item_type = 'file'
         LIMIT 1`,
        [itemId, userId]
      );
      const item = itemRes.rows[0];
      if (!item || item.storage_state !== "staging") {
        return res.status(404).json({ success: false, message: "Staged file upload not found." });
      }
      if (chunkIndex >= item.chunk_count) {
        return res.status(400).json({ success: false, message: "Chunk index exceeds expected count." });
      }

      const staged = await VaultStorageService.stageChunk({
        itemId,
        chunkIndex,
        plaintext: file.buffer,
        keyVersion: item.encryption_key_version,
      });

      return res.status(200).json({ success: true, data: staged });
    } catch (err: any) {
      if (err?.code === "ENOSPC") {
        return res.status(507).json({
          success: false,
          message: "Insufficient disk space. Uncommitted chunk was rolled back safely.",
        });
      }
      console.error("[VAULT FILE CHUNK]", err);
      return res.status(500).json({ success: false, message: "Chunk upload failed." });
    }
  }

  static async commitFileUpload(req: Request, res: Response) {
    try {
      const userId = res.locals.auth.userId;
      const itemId = String(req.params.id ?? "");
      if (!isValidUUID(itemId)) {
        return res.status(400).json({ success: false, message: "Invalid item ID." });
      }

      const itemRes = await db.query(
        `SELECT id, chunk_count, storage_state FROM vault_items
         WHERE id = $1 AND user_id = $2 AND item_type = 'file' LIMIT 1`,
        [itemId, userId]
      );
      const item = itemRes.rows[0];
      if (!item || item.storage_state !== "staging") {
        return res.status(404).json({ success: false, message: "Staged file upload not found." });
      }

      const committed = await VaultStorageService.commitItemChunks(itemId, userId, item.chunk_count);
      await AuthEventModel.create({
        user_id: userId,
        device_id: res.locals.auth.deviceId,
        event_type: "vault_update",
        result: "success",
        details: { action: "commit_file", item_id: itemId, chunk_count: item.chunk_count },
      });

      return res.json({ success: true, data: committed });
    } catch (err) {
      console.error("[VAULT FILE COMMIT]", err);
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : "File commit failed.",
      });
    }
  }

  static async downloadFile(req: Request, res: Response) {
    try {
      const userId = res.locals.auth.userId;
      const itemId = String(req.params.id ?? "");
      if (!isValidUUID(itemId)) {
        return res.status(400).json({ success: false, message: "Invalid item ID." });
      }

      const itemRes = await db.query(
        `SELECT id, encrypted_metadata, metadata_nonce, metadata_tag,
                encryption_key_version, storage_state
         FROM vault_items
         WHERE id = $1 AND user_id = $2 AND item_type = 'file' AND storage_state = 'committed'
         LIMIT 1`,
        [itemId, userId]
      );
      const item = itemRes.rows[0];
      if (!item) return res.status(404).json({ success: false, message: "File not found." });

      const metadata = decryptJson<{ filename?: string; mime_type?: string }>(
        "vault",
        item.encrypted_metadata,
        item.metadata_nonce,
        item.metadata_tag,
        item.encryption_key_version
      );
      const plaintext = await VaultStorageService.readAndVerifyItem(itemId, item.encryption_key_version);

      const safeName = (metadata.filename || "download.bin").replace(/[^a-zA-Z0-9._-]/g, "_");
      res.setHeader("Content-Type", metadata.mime_type || "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.send(plaintext);
    } catch (err) {
      console.error("[VAULT FILE DOWNLOAD]", err);
      return res.status(409).json({
        success: false,
        message: err instanceof Error ? err.message : "File integrity verification failed.",
      });
    }
  }

  static async deleteItem(req: Request, res: Response) {
    try {
      const userId = res.locals.auth.userId;
      const itemId = String(req.params.id ?? "");
      if (!isValidUUID(itemId)) {
        return res.status(400).json({ success: false, message: "Invalid item ID." });
      }

      const deleted = await VaultStorageService.twoPhaseDeleteItem(itemId, userId);
      if (!deleted) return res.status(404).json({ success: false, message: "Vault item not found." });

      return res.json({ success: true, message: "Vault item deleted safely (two-phase)." });
    } catch (error) {
      console.error("[VAULT DELETE]", error);
      return res.status(500).json({ success: false, message: "Unable to delete vault item." });
    }
  }

  static async reconcile(req: Request, res: Response) {
    try {
      // Strictly REPORT_ONLY by default — never silently deletes valid files
      const report = await VaultStorageService.reconcile("REPORT_ONLY");
      return res.json({ success: true, data: report });
    } catch (error) {
      console.error("[VAULT RECONCILE]", error);
      return res.status(500).json({ success: false, message: "Reconciliation failed." });
    }
  }
}
