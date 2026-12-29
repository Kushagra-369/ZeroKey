import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "crypto";

const ALGORITHM = "aes-256-gcm";
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

function getEncryptionKey(): Buffer {
  const encoded = process.env.VOICE_ENCRYPTION_KEY;

  if (!encoded) {
    throw new Error("VOICE_ENCRYPTION_KEY is missing.");
  }

  const key = Buffer.from(encoded, "base64");

  if (
    key.length !== 32 ||
    key.toString("base64") !== encoded
  ) {
    throw new Error("VOICE_ENCRYPTION_KEY must be valid base64 for 32 bytes.");
  }

  return key;
}

export interface EncryptedVoiceEmbedding {
  encryptedEmbedding: Buffer;
  nonce: Buffer;
  tag: Buffer;
}

export function encryptVoiceEmbedding(
  embedding: number[]
): EncryptedVoiceEmbedding {
  if (
    !Array.isArray(embedding) ||
    embedding.length !== 192 ||
    !embedding.every(Number.isFinite)
  ) {
    throw new Error("Invalid voice embedding.");
  }

  const nonce = randomBytes(NONCE_LENGTH);
  const cipher = createCipheriv(
    ALGORITHM,
    getEncryptionKey(),
    nonce
  );

  const plaintext = Buffer.from(JSON.stringify(embedding), "utf8");
  const encryptedEmbedding = Buffer.concat([
    cipher.update(plaintext),
    cipher.final(),
  ]);

  return {
    encryptedEmbedding,
    nonce,
    tag: cipher.getAuthTag(),
  };
}

export function decryptVoiceEmbedding(
  encryptedEmbedding: Buffer,
  nonce: Buffer,
  tag: Buffer
): number[] {
  if (
    nonce.length !== NONCE_LENGTH ||
    tag.length !== TAG_LENGTH
  ) {
    throw new Error("Invalid encrypted voice data.");
  }

  const decipher = createDecipheriv(
    ALGORITHM,
    getEncryptionKey(),
    nonce
  );

  decipher.setAuthTag(tag);

  const plaintext = Buffer.concat([
    decipher.update(encryptedEmbedding),
    decipher.final(),
  ]);

  const embedding: unknown = JSON.parse(plaintext.toString("utf8"));

  if (
    !Array.isArray(embedding) ||
    embedding.length !== 192 ||
    !embedding.every(
      (value): value is number =>
        typeof value === "number" && Number.isFinite(value)
    )
  ) {
    throw new Error("Stored voice embedding is invalid.");
  }

  return embedding;
}
