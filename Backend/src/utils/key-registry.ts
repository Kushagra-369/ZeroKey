import { createHash } from "crypto";
import { db } from "../database/connection";

import { isTotpLayer4 } from "./layer4-config";

export type KeyPurpose = "voice" | "totp" | "layer5" | "vault";

const ENV_PREFIX: Record<KeyPurpose, string> = {
  voice: "VOICE_ENCRYPTION_KEY",
  totp: "TOTP_ENCRYPTION_KEY",
  layer5: "LAYER5_ENCRYPTION_KEY",
  vault: "VAULT_MASTER_KEY",
};

const ACTIVE_VERSION_ENV: Record<KeyPurpose, string> = {
  voice: "VOICE_ACTIVE_KEY_VERSION",
  totp: "TOTP_ACTIVE_KEY_VERSION",
  layer5: "LAYER5_ACTIVE_KEY_VERSION",
  vault: "VAULT_ACTIVE_KEY_VERSION",
};

const loadedKeys: Record<KeyPurpose, Map<string, Buffer>> = {
  voice: new Map(),
  totp: new Map(),
  layer5: new Map(),
  vault: new Map(),
};

function parseCanonicalKey32(encoded: string, envName: string): Buffer {
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded) {
    throw new Error(`[KEY REGISTRY] ${envName} must be valid canonical base64 for exactly 32 bytes.`);
  }
  return key;
}

export function keyFingerprint(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

function loadPurposeKeys(purpose: KeyPurpose): void {
  const prefix = ENV_PREFIX[purpose];
  const map = loadedKeys[purpose];
  map.clear();

  // Backward-compatible v1 env var name (e.g. VOICE_ENCRYPTION_KEY)
  const v1 = process.env[prefix];
  if (v1) {
    map.set("v1", parseCanonicalKey32(v1, prefix));
  }

  // Optional versioned env vars (e.g. VOICE_ENCRYPTION_KEY_V2, ..._V3)
  const versionPattern = new RegExp(`^${prefix}_V([1-9][0-9]*)$`);
  for (const [name, value] of Object.entries(process.env)) {
    const match = name.match(versionPattern);
    if (match && value) {
      const version = `v${match[1]}`;
      map.set(version, parseCanonicalKey32(value, name));
    }
  }
}

export function getActiveKeyVersion(purpose: KeyPurpose): string {
  const envName = ACTIVE_VERSION_ENV[purpose];
  const configured = process.env[envName]?.trim();
  if (configured) {
    if (!/^v[1-9][0-9]*$/.test(configured)) {
      throw new Error(`[KEY REGISTRY] ${envName} must match v<N> (e.g. v1, v2).`);
    }
    return configured;
  }
  return "v1";
}

export function getEncryptionKey(purpose: KeyPurpose, version?: string): { version: string; key: Buffer } {
  if (loadedKeys[purpose].size === 0) {
    loadPurposeKeys(purpose);
  }
  const targetVersion = version ?? getActiveKeyVersion(purpose);
  const key = loadedKeys[purpose].get(targetVersion);
  if (!key) {
    throw new Error(
      `[KEY REGISTRY] Missing required ${purpose} encryption key for version '${targetVersion}'. Refusing to auto-generate a replacement.`
    );
  }
  return { version: targetVersion, key };
}

export interface KeyDependencyReport {
  purpose: KeyPurpose;
  activeVersion: string;
  loadedVersions: Record<string, string>; // version -> sha256_prefix (never secret material)
  dbVersionCounts: Record<string, number>;
}

async function tableExists(name: string): Promise<boolean> {
  const r = await db.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = $1
     ) AS exists`,
    [name]
  );
  return Boolean(r.rows[0]?.exists);
}

/**
 * Fail-closed startup verification:
 * - Loads all configured keys without overwriting or auto-generating any key.
 * - Inspects every encryption_key_version referenced in PostgreSQL.
 * - HALTS with an explicit error if ANY existing DB row references a missing key.
 * - Logs ONLY non-secret SHA-256 fingerprint prefixes and dependent row counts.
 */
export async function verifyKeyRegistryOnStartup(): Promise<KeyDependencyReport[]> {
  const checks: {
    purpose: KeyPurpose;
    tables: string[];
    column: string;
    required: boolean;
  }[] = [
    { purpose: "voice", tables: ["voice_credentials"], column: "encryption_key_version", required: true },
    {
      purpose: "totp",
      tables: ["totp_credentials", "totp_enrollments"],
      column: "encryption_key_version",
      required: isTotpLayer4(),
    },
    { purpose: "layer5", tables: ["layer5_credentials"], column: "encryption_key_version", required: true },
    { purpose: "vault", tables: ["vault_items"], column: "encryption_key_version", required: true },
  ];

  const reports: KeyDependencyReport[] = [];

  for (const check of checks) {
    loadPurposeKeys(check.purpose);
    const activeVersion = getActiveKeyVersion(check.purpose);
    const map = loadedKeys[check.purpose];

    const loadedVersions: Record<string, string> = {};
    for (const [ver, keyBuf] of map.entries()) {
      loadedVersions[ver] = keyFingerprint(keyBuf);
    }

    const dbVersionCounts: Record<string, number> = {};
    for (const table of check.tables) {
      if (await tableExists(table)) {
        const res = await db.query<{ ver: string; cnt: number }>(
          `SELECT ${check.column} AS ver, COUNT(*)::int AS cnt
           FROM ${table}
           GROUP BY ${check.column}`
        );
        for (const row of res.rows) {
          dbVersionCounts[row.ver] = (dbVersionCounts[row.ver] ?? 0) + row.cnt;
          if (!map.has(row.ver)) {
            throw new Error(
              `[KEY REGISTRY FATAL] Missing ${check.purpose} key for version '${row.ver}'! ` +
              `${row.cnt} row(s) in '${table}' depend on it. ` +
              `STOPPING startup — refusing to generate a replacement key.`
            );
          }
        }
      }
    }

    // Active key must be configured whenever the purpose is required (always for voice/layer5/vault,
    // and for totp whenever LAYER4_METHOD=totp or any DB row depends on it).
    if (check.required && !map.has(activeVersion)) {
      throw new Error(
        `[KEY REGISTRY FATAL] Active ${check.purpose} key '${ENV_PREFIX[check.purpose]}' (${activeVersion}) is missing.`
      );
    }

    reports.push({
      purpose: check.purpose,
      activeVersion,
      loadedVersions,
      dbVersionCounts,
    });
  }

  return reports;
}
