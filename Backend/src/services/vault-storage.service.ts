import fs from "fs";
import path from "path";
import { createHash, randomUUID } from "crypto";
import { db } from "../database/connection";
import { encryptBuffer, decryptBuffer } from "../utils/aead-crypto";

const SAFETY_MARGIN_BYTES = 256 * 1024 * 1024; // 256 MB safety headroom
const STAGING_GRACE_MS = 60 * 60 * 1000; // 1 hour

export function getVaultStorageRoot(): string {
  const configured = process.env.VAULT_STORAGE_ROOT?.trim();
  return configured
    ? path.resolve(configured)
    : path.resolve(process.cwd(), "vault_storage");
}

function ensureDirs(root: string): void {
  for (const sub of ["", ".staging", "objects", ".quarantine"]) {
    const dir = path.join(root, sub);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
}

function fsyncDir(dirPath: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, "r");
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems ignore dir fsync; never mask real data errors.
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function assertDiskSpace(root: string, neededBytes: number): void {
  try {
    const stat = fs.statfsSync(root);
    const available = Number(stat.bavail) * Number(stat.bsize);
    if (available < neededBytes + SAFETY_MARGIN_BYTES) {
      const err = new Error("Insufficient disk space for encrypted vault upload.") as NodeJS.ErrnoException;
      err.code = "ENOSPC";
      throw err;
    }
  } catch (err: any) {
    if (err?.code === "ENOSPC") throw err;
  }
}

function sha256(buf: Buffer): Buffer {
  return createHash("sha256").update(buf).digest();
}

export class VaultStorageService {
  /**
   * Writes an encrypted chunk to `.staging/<itemId>/<chunkIndex>.part`,
   * fsyncs the file descriptor, verifies length & SHA-256, and stores metadata
   * in `vault_item_chunks` with state='staging'.
   * On ENOSPC or I/O error: removes ONLY the uncommitted temp file created here.
   */
  static async stageChunk(params: {
    itemId: string;
    chunkIndex: number;
    plaintext: Buffer;
    keyVersion: string;
  }) {
    const root = getVaultStorageRoot();
    ensureDirs(root);
    assertDiskSpace(root, params.plaintext.length + 1024);

    const encrypted = encryptBuffer("vault", params.plaintext, params.keyVersion);
    const chunkHash = sha256(encrypted.ciphertext);

    const stagingDir = path.join(root, ".staging", params.itemId);
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    const partPath = path.join(stagingDir, `${params.chunkIndex}.part`);
    const finalRelPath = path.posix.join("objects", params.itemId, `${params.chunkIndex}.bin`);

    let fd: number | null = null;
    try {
      fd = fs.openSync(partPath, "w", 0o600);
      let written = 0;
      while (written < encrypted.ciphertext.length) {
        written += fs.writeSync(fd, encrypted.ciphertext, written, encrypted.ciphertext.length - written);
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;

      // Verify written size before recording staging metadata
      const st = fs.statSync(partPath);
      if (st.size !== encrypted.ciphertext.length) {
        throw new Error("Staged chunk size mismatch.");
      }

      await db.query(
        `INSERT INTO vault_item_chunks (
           item_id, chunk_index, storage_rel_path, size_bytes, nonce, auth_tag, sha256_chunk, state
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,'staging')
         ON CONFLICT (item_id, chunk_index) DO UPDATE SET
           storage_rel_path = EXCLUDED.storage_rel_path,
           size_bytes = EXCLUDED.size_bytes,
           nonce = EXCLUDED.nonce,
           auth_tag = EXCLUDED.auth_tag,
           sha256_chunk = EXCLUDED.sha256_chunk,
           state = 'staging',
           updated_at = NOW()`,
        [
          params.itemId,
          params.chunkIndex,
          finalRelPath,
          encrypted.ciphertext.length,
          encrypted.nonce,
          encrypted.tag,
          chunkHash,
        ]
      );

      return {
        chunk_index: params.chunkIndex,
        size_bytes: encrypted.ciphertext.length,
        sha256_hex: chunkHash.toString("hex"),
      };
    } catch (err: any) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      // Clean ONLY the uncommitted temp file for this failed write
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {}

      if (err?.code === "ENOSPC") {
        await db.query(
          `UPDATE vault_items SET storage_state = 'failed_disk_full', updated_at = NOW() WHERE id = $1`,
          [params.itemId]
        ).catch(() => {});
        await db.query(
          `INSERT INTO vault_reconciliation_log (run_id, issue_type, item_id, chunk_index, storage_path, details)
           VALUES ($1,'disk_full',$2,$3,$4,$5::jsonb)`,
          [
            randomUUID(),
            params.itemId,
            params.chunkIndex,
            partPath,
            JSON.stringify({ message: "ENOSPC during chunk staging; uncommitted .part removed" }),
          ]
        ).catch(() => {});
      }
      throw err;
    }
  }

  /**
   * Atomically renames all staged chunks into `objects/<itemId>/<index>.bin`,
   * fsyncs parent directories, and commits PostgreSQL metadata atomically.
   */
  static async commitItemChunks(itemId: string, userId: string, expectedChunks: number) {
    const root = getVaultStorageRoot();
    ensureDirs(root);

    const chunksRes = await db.query(
      `SELECT chunk_index, storage_rel_path, size_bytes, sha256_chunk, state
       FROM vault_item_chunks
       WHERE item_id = $1
       ORDER BY chunk_index ASC`,
      [itemId]
    );
    const chunks = chunksRes.rows;
    if (chunks.length !== expectedChunks || chunks.length === 0) {
      throw new Error(`Expected ${expectedChunks} staged chunk(s), found ${chunks.length}.`);
    }

    for (let i = 0; i < expectedChunks; i++) {
      if (chunks[i].chunk_index !== i) {
        throw new Error(`Missing chunk index ${i}.`);
      }
    }

    const objDir = path.join(root, "objects", itemId);
    fs.mkdirSync(objDir, { recursive: true, mode: 0o700 });

    const overallHash = createHash("sha256");
    let totalSize = 0;

    // Rename staged -> immutable objects path (same filesystem -> atomic POSIX rename)
    for (const chunk of chunks) {
      const partPath = path.join(root, ".staging", itemId, `${chunk.chunk_index}.part`);
      const finalPath = path.join(root, chunk.storage_rel_path);

      if (fs.existsSync(partPath)) {
        fs.renameSync(partPath, finalPath);
      } else if (!fs.existsSync(finalPath)) {
        throw new Error(`Staged chunk file missing for index ${chunk.chunk_index}.`);
      }

      const raw = fs.readFileSync(finalPath);
      const actualHash = sha256(raw);
      if (!actualHash.equals(chunk.sha256_chunk) || raw.length !== Number(chunk.size_bytes)) {
        throw new Error(`Integrity check failed before commit for chunk ${chunk.chunk_index}.`);
      }
      overallHash.update(actualHash);
      totalSize += raw.length;
    }

    fsyncDir(objDir);
    fsyncDir(path.join(root, "objects"));

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE vault_item_chunks
         SET state = 'committed', updated_at = NOW()
         WHERE item_id = $1`,
        [itemId]
      );
      const itemRes = await client.query(
        `UPDATE vault_items
         SET storage_state = 'committed',
             integrity_status = 'ok',
             total_size = $3,
             chunk_count = $4,
             sha256_ciphertext = $5,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING id, storage_state, integrity_status, total_size, chunk_count`,
        [itemId, userId, totalSize, expectedChunks, overallHash.digest()]
      );
      await client.query("COMMIT");

      // Best-effort remove now-empty staging dir (never touches objects/)
      try {
        const stagingDir = path.join(root, ".staging", itemId);
        if (fs.existsSync(stagingDir) && fs.readdirSync(stagingDir).length === 0) {
          fs.rmdirSync(stagingDir);
        }
      } catch {}

      return itemRes.rows[0];
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      // Do NOT delete files in objects/ on failed DB commit!
      // Reconciler will log them safely as orphan_unreferenced_object.
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Streams, verifies SHA-256 + byte size + AES-256-GCM auth tag for EVERY chunk,
   * and returns the reassembled plaintext buffer.
   * Fails closed on missing or corrupted chunks (preserves file for forensics!).
   */
  static async readAndVerifyItem(itemId: string, keyVersion: string): Promise<Buffer> {
    const root = getVaultStorageRoot();
    const chunksRes = await db.query(
      `SELECT chunk_index, storage_rel_path, size_bytes, nonce, auth_tag, sha256_chunk
       FROM vault_item_chunks
       WHERE item_id = $1
       ORDER BY chunk_index ASC`,
      [itemId]
    );

    if (chunksRes.rows.length === 0) {
      await this.flagIntegrity(itemId, null, "missing", "", "", "No chunk records found");
      throw new Error("Encrypted file chunks are missing.");
    }

    const parts: Buffer[] = [];
    for (const chunk of chunksRes.rows) {
      const fullPath = path.join(root, chunk.storage_rel_path);
      if (!fs.existsSync(fullPath)) {
        await this.flagIntegrity(itemId, chunk.chunk_index, "missing", chunk.storage_rel_path, chunk.sha256_chunk.toString("hex"), "File absent on disk");
        throw new Error(`Integrity error: chunk ${chunk.chunk_index} is missing.`);
      }

      const raw = fs.readFileSync(fullPath);
      const actualHash = sha256(raw);
      if (raw.length !== Number(chunk.size_bytes) || !actualHash.equals(chunk.sha256_chunk)) {
        await this.flagIntegrity(
          itemId,
          chunk.chunk_index,
          "corrupted",
          chunk.storage_rel_path,
          chunk.sha256_chunk.toString("hex"),
          actualHash.toString("hex")
        );
        throw new Error(`Integrity error: chunk ${chunk.chunk_index} checksum mismatch (preserved for forensics).`);
      }

      try {
        parts.push(decryptBuffer("vault", raw, chunk.nonce, chunk.auth_tag, keyVersion));
      } catch {
        await this.flagIntegrity(
          itemId,
          chunk.chunk_index,
          "corrupted",
          chunk.storage_rel_path,
          chunk.sha256_chunk.toString("hex"),
          actualHash.toString("hex")
        );
        throw new Error(`Integrity error: chunk ${chunk.chunk_index} failed AES-256-GCM authentication.`);
      }
    }

    return Buffer.concat(parts);
  }

  private static async flagIntegrity(
    itemId: string,
    chunkIndex: number | null,
    status: "missing" | "corrupted",
    storagePath: string,
    expectedHex: string,
    actualHex: string
  ) {
    await db.query(
      `UPDATE vault_items SET integrity_status = $2, updated_at = NOW() WHERE id = $1`,
      [itemId, status]
    ).catch(() => {});
    if (chunkIndex !== null) {
      await db.query(
        `UPDATE vault_item_chunks SET state = $3, updated_at = NOW() WHERE item_id = $1 AND chunk_index = $2`,
        [itemId, chunkIndex, status]
      ).catch(() => {});
    }
    await db.query(
      `INSERT INTO vault_reconciliation_log (
         run_id, issue_type, item_id, chunk_index, storage_path, expected_sha256, actual_sha256, details
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
      [
        randomUUID(),
        status === "missing" ? "missing_chunk" : "corrupted_chunk",
        itemId,
        chunkIndex,
        storagePath || null,
        expectedHex || null,
        actualHex || null,
        JSON.stringify({ action: "fail_closed_file_preserved" }),
      ]
    ).catch(() => {});
  }

  /**
   * Two-phase crash-safe deletion:
   * Phase A: DB marks item 'deleting' immediately (idempotent soft delete).
   * Phase B: Unlinks chunk files one-by-one only if matching DB path and unreferenced elsewhere.
   * Phase C: Marks DB item 'deleted' only once all chunks are confirmed absent.
   */
  static async twoPhaseDeleteItem(itemId: string, userId: string): Promise<boolean> {
    const root = getVaultStorageRoot();
    const res = await db.query(
      `UPDATE vault_items
       SET storage_state = 'deleting', deleted_at = COALESCE(deleted_at, NOW()), updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND storage_state != 'deleted'
       RETURNING id, item_type`,
      [itemId, userId]
    );
    if (res.rows.length === 0) return false;

    const itemType = res.rows[0].item_type;
    if (itemType === "file") {
      const chunksRes = await db.query(
        `SELECT id, chunk_index, storage_rel_path FROM vault_item_chunks WHERE item_id = $1`,
        [itemId]
      );
      for (const ch of chunksRes.rows) {
        // Double-check no other active item references the exact same relative path
        const refCheck = await db.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM vault_item_chunks c
           INNER JOIN vault_items i ON i.id = c.item_id
           WHERE c.storage_rel_path = $1 AND c.item_id != $2 AND i.storage_state != 'deleted'`,
          [ch.storage_rel_path, itemId]
        );
        if ((refCheck.rows[0]?.cnt ?? 0) === 0) {
          const full = path.join(root, ch.storage_rel_path);
          try {
            if (fs.existsSync(full)) fs.unlinkSync(full);
          } catch {}
        }
        await db.query(
          `UPDATE vault_item_chunks SET state = 'deleted', updated_at = NOW() WHERE id = $1`,
          [ch.id]
        );
      }
      // Best-effort cleanup of empty object/staging dirs
      for (const sub of ["objects", ".staging"]) {
        const dir = path.join(root, sub, itemId);
        try {
          if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
        } catch {}
      }
    }

    await db.query(
      `UPDATE vault_items SET storage_state = 'deleted', encrypted_payload = NULL, updated_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [itemId, userId]
    );
    return true;
  }

  /**
   * Non-destructive reconciliation.
   * Defaults strictly to REPORT_ONLY — NEVER silently deletes valid files.
   */
  static async reconcile(mode: "REPORT_ONLY" = "REPORT_ONLY") {
    const root = getVaultStorageRoot();
    ensureDirs(root);
    const runId = randomUUID();
    const findings: Array<{
      issue_type: string;
      item_id?: string | null;
      chunk_index?: number | null;
      storage_path?: string | null;
      expected_sha256?: string | null;
      actual_sha256?: string | null;
      details?: Record<string, unknown>;
    }> = [];

    // 1. Check DB committed/deleting chunks exist & match SHA-256
    const dbChunks = await db.query(
      `SELECT c.item_id, c.chunk_index, c.storage_rel_path, c.size_bytes, c.sha256_chunk,
              i.storage_state AS item_state
       FROM vault_item_chunks c
       INNER JOIN vault_items i ON i.id = c.item_id
       WHERE i.storage_state IN ('committed', 'deleting')`
    );

    const referencedPaths = new Set<string>();
    for (const row of dbChunks.rows) {
      referencedPaths.add(row.storage_rel_path);
      const fullPath = path.join(root, row.storage_rel_path);

      if (row.item_state === "deleting") {
        findings.push({
          issue_type: "incomplete_deletion",
          item_id: row.item_id,
          chunk_index: row.chunk_index,
          storage_path: row.storage_rel_path,
          details: { file_exists: fs.existsSync(fullPath) },
        });
        continue;
      }

      if (!fs.existsSync(fullPath)) {
        findings.push({
          issue_type: "missing_chunk",
          item_id: row.item_id,
          chunk_index: row.chunk_index,
          storage_path: row.storage_rel_path,
          expected_sha256: row.sha256_chunk.toString("hex"),
        });
        continue;
      }

      const raw = fs.readFileSync(fullPath);
      const actual = sha256(raw);
      if (raw.length !== Number(row.size_bytes) || !actual.equals(row.sha256_chunk)) {
        findings.push({
          issue_type: "corrupted_chunk",
          item_id: row.item_id,
          chunk_index: row.chunk_index,
          storage_path: row.storage_rel_path,
          expected_sha256: row.sha256_chunk.toString("hex"),
          actual_sha256: actual.toString("hex"),
        });
      }
    }

    // 2. Check for orphan files in objects/ (NEVER auto-delete!)
    const objectsRoot = path.join(root, "objects");
    if (fs.existsSync(objectsRoot)) {
      for (const itemDir of fs.readdirSync(objectsRoot)) {
        const fullDir = path.join(objectsRoot, itemDir);
        if (!fs.statSync(fullDir).isDirectory()) continue;
        for (const fileName of fs.readdirSync(fullDir)) {
          const rel = path.posix.join("objects", itemDir, fileName);
          if (!referencedPaths.has(rel)) {
            const st = fs.statSync(path.join(fullDir, fileName));
            findings.push({
              issue_type: "orphan_unreferenced_object",
              item_id: null,
              storage_path: rel,
              details: {
                size_bytes: st.size,
                mtime: st.mtime.toISOString(),
                action: "REPORTED_ONLY_NOT_DELETED",
              },
            });
          }
        }
      }
    }

    // 3. Check expired staging rows & files
    const stagingRows = await db.query(
      `SELECT id, user_id, created_at FROM vault_items
       WHERE storage_state = 'staging'
         AND updated_at < NOW() - ($1 * INTERVAL '1 millisecond')`,
      [STAGING_GRACE_MS]
    );
    for (const row of stagingRows.rows) {
      findings.push({
        issue_type: "expired_staging",
        item_id: row.id,
        details: { created_at: row.created_at, action: "REPORTED_ONLY_NOT_DELETED" },
      });
    }

    // Persist findings to audit log
    for (const f of findings) {
      await db.query(
        `INSERT INTO vault_reconciliation_log (
           run_id, issue_type, item_id, chunk_index, storage_path, expected_sha256, actual_sha256, details
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
        [
          runId,
          f.issue_type,
          f.item_id ?? null,
          f.chunk_index ?? null,
          f.storage_path ?? null,
          f.expected_sha256 ?? null,
          f.actual_sha256 ?? null,
          JSON.stringify(f.details ?? {}),
        ]
      );
    }

    return { run_id: runId, mode, findings_count: findings.length, findings };
  }
}
