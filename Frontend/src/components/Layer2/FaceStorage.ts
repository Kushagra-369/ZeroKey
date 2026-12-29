// Non-destructive browser IndexedDB storage for Layer 2 face templates.
// - NEVER clears IndexedDB.
// - NEVER deletes or overwrites the legacy `primary-face-template`.
// - Supports user-scoped keys (`face-template:<userId>`) with read-only fallback
//   to `primary-face-template` using the existing `face-encryption-key`.

const DB_NAME = "ZeroKeyBiometrics";
const DB_VERSION = 1;
const KEY_STORE = "keys";
const TEMPLATE_STORE = "templates";
const KEY_ID = "face-encryption-key";
const LEGACY_TEMPLATE_ID = "primary-face-template";

function userTemplateKey(userId: string): string {
  return `face-template:${userId}`;
}

type FaceTemplate = {
  version: 1;
  descriptor: number[];
  createdAt: string;
};

type StoredRecord = {
  iv: number[];
  ciphertext: ArrayBuffer;
};

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KEY_STORE)) {
        db.createObjectStore(KEY_STORE);
      }
      if (!db.objectStoreNames.contains(TEMPLATE_STORE)) {
        db.createObjectStore(TEMPLATE_STORE);
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getEncryptionKey(db: IDBDatabase, createIfMissing = true): Promise<CryptoKey | null> {
  const existingKey = await new Promise<CryptoKey | undefined>((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, "readonly");
    const req = tx.objectStore(KEY_STORE).get(KEY_ID);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  if (existingKey) return existingKey;
  if (!createIfMissing) return null;

  const newKey = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, "readwrite");
    tx.objectStore(KEY_STORE).put(newKey, KEY_ID);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

  return newKey;
}

function readRawRecord(db: IDBDatabase, key: string): Promise<StoredRecord | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TEMPLATE_STORE, "readonly");
    const req = tx.objectStore(TEMPLATE_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function decryptRecord(key: CryptoKey, encrypted: StoredRecord): Promise<number[]> {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(encrypted.iv) },
    key,
    encrypted.ciphertext
  );
  const template = JSON.parse(new TextDecoder().decode(plaintext)) as FaceTemplate;
  if (
    template.version !== 1 ||
    !Array.isArray(template.descriptor) ||
    template.descriptor.length !== 128 ||
    !template.descriptor.every(Number.isFinite)
  ) {
    throw new Error("Stored face template is invalid.");
  }
  return template.descriptor;
}

export type FaceStorageInspection = {
  hasUserTemplate: boolean;
  hasLegacyTemplate: boolean;
  source: "user_scoped" | "legacy_shared" | "none";
};

/**
 * Strictly read-only inspection of IndexedDB face templates.
 * Never modifies or deletes any record.
 */
export async function inspectFaceStorage(userId?: string): Promise<FaceStorageInspection> {
  if (!indexedDB) {
    return { hasUserTemplate: false, hasLegacyTemplate: false, source: "none" };
  }
  const db = await openDatabase();
  try {
    const legacy = await readRawRecord(db, LEGACY_TEMPLATE_ID);
    const userScoped = userId ? await readRawRecord(db, userTemplateKey(userId)) : undefined;
    const hasUserTemplate = Boolean(userScoped);
    const hasLegacyTemplate = Boolean(legacy);
    return {
      hasUserTemplate,
      hasLegacyTemplate,
      source: hasUserTemplate ? "user_scoped" : hasLegacyTemplate ? "legacy_shared" : "none",
    };
  } finally {
    db.close();
  }
}

export async function saveFaceTemplate(descriptor: number[], userId?: string): Promise<void> {
  if (descriptor.length !== 128 || !descriptor.every(Number.isFinite)) {
    throw new Error("Invalid face descriptor.");
  }
  if (!crypto.subtle || !indexedDB) {
    throw new Error("Secure browser storage is unavailable.");
  }

  const db = await openDatabase();
  try {
    const key = await getEncryptionKey(db, true);
    if (!key) throw new Error("Face encryption key unavailable.");

    const template: FaceTemplate = {
      version: 1,
      descriptor,
      createdAt: new Date().toISOString(),
    };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(template));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);

    // Always write to user-scoped slot when userId is known. Never overwrite legacy key.
    const targetKey = userId ? userTemplateKey(userId) : LEGACY_TEMPLATE_ID;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(TEMPLATE_STORE, "readwrite");
      tx.objectStore(TEMPLATE_STORE).put({ iv: Array.from(iv), ciphertext }, targetKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Loads the user-scoped template if present; otherwise performs a safe,
 * read-only fallback to the legacy `primary-face-template` without overwriting it.
 */
export async function loadFaceTemplate(userId?: string): Promise<number[] | null> {
  const result = await loadFaceTemplateWithSource(userId);
  return result.descriptor;
}

export async function loadFaceTemplateWithSource(
  userId?: string
): Promise<{ descriptor: number[] | null; source: "user_scoped" | "legacy_shared" | "none" }> {
  const db = await openDatabase();
  try {
    const key = await getEncryptionKey(db, false);
    if (!key) return { descriptor: null, source: "none" };

    if (userId) {
      const scoped = await readRawRecord(db, userTemplateKey(userId));
      if (scoped) {
        return { descriptor: await decryptRecord(key, scoped), source: "user_scoped" };
      }
    }

    const legacy = await readRawRecord(db, LEGACY_TEMPLATE_ID);
    if (legacy) {
      return { descriptor: await decryptRecord(key, legacy), source: "legacy_shared" };
    }

    return { descriptor: null, source: "none" };
  } finally {
    db.close();
  }
}

/**
 * Explicitly copies the legacy template into a user-scoped key ONLY after
 * user confirmation. NEVER deletes or modifies `primary-face-template`.
 */
export async function copyLegacyTemplateToUser(userId: string): Promise<void> {
  if (!userId) throw new Error("User ID is required.");
  const db = await openDatabase();
  try {
    const existingScoped = await readRawRecord(db, userTemplateKey(userId));
    if (existingScoped) return; // Never overwrite existing user-scoped template

    const legacy = await readRawRecord(db, LEGACY_TEMPLATE_ID);
    if (!legacy) throw new Error("No legacy face template found.");

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(TEMPLATE_STORE, "readwrite");
      tx.objectStore(TEMPLATE_STORE).put(legacy, userTemplateKey(userId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function deleteFaceTemplate(userId?: string): Promise<void> {
  const db = await openDatabase();
  try {
    // Only deletes the user-scoped template when userId is provided; preserves legacy backup!
    const targetKey = userId ? userTemplateKey(userId) : LEGACY_TEMPLATE_ID;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(TEMPLATE_STORE, "readwrite");
      tx.objectStore(TEMPLATE_STORE).delete(targetKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
