import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { getEncryptionKey, type KeyPurpose } from "./key-registry";

const ALGORITHM = "aes-256-gcm";
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

export interface EncryptedBlob {
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
  keyVersion: string;
}

export function encryptBuffer(purpose: KeyPurpose, plaintext: Buffer, keyVersion?: string): EncryptedBlob {
  const { key, version } = getEncryptionKey(purpose, keyVersion);
  const nonce = randomBytes(NONCE_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ciphertext,
    nonce,
    tag: cipher.getAuthTag(),
    keyVersion: version,
  };
}

export function decryptBuffer(
  purpose: KeyPurpose,
  ciphertext: Buffer,
  nonce: Buffer,
  tag: Buffer,
  keyVersion: string
): Buffer {
  if (nonce.length !== NONCE_LENGTH || tag.length !== TAG_LENGTH) {
    throw new Error(`Invalid AES-256-GCM parameters for ${purpose}.`);
  }
  const { key } = getEncryptionKey(purpose, keyVersion);
  const decipher = createDecipheriv(ALGORITHM, key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptJson(purpose: KeyPurpose, payload: unknown, keyVersion?: string): EncryptedBlob {
  return encryptBuffer(purpose, Buffer.from(JSON.stringify(payload), "utf8"), keyVersion);
}

export function decryptJson<T = unknown>(
  purpose: KeyPurpose,
  ciphertext: Buffer,
  nonce: Buffer,
  tag: Buffer,
  keyVersion: string
): T {
  const raw = decryptBuffer(purpose, ciphertext, nonce, tag, keyVersion);
  return JSON.parse(raw.toString("utf8")) as T;
}
