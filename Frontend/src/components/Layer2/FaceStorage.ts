
const DB_NAME = "ZeroKeyBiometrics";
const DB_VERSION = 1;
const KEY_STORE = "keys";
const TEMPLATE_STORE = "templates";
const KEY_ID = "face-encryption-key";
const TEMPLATE_ID = "primary-face-template";

type FaceTemplate = {
  version: 1;
  descriptor: number[];
  createdAt: string;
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

async function getEncryptionKey(
  db: IDBDatabase
): Promise<CryptoKey> {
  const existingKey = await new Promise<CryptoKey | undefined>(
    (resolve, reject) => {
      const transaction = db.transaction(KEY_STORE, "readonly");
      const request = transaction.objectStore(KEY_STORE).get(KEY_ID);

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }
  );

  if (existingKey) return existingKey;

  const newKey = await crypto.subtle.generateKey(
    {
      name: "AES-GCM",
      length: 256,
    },
    false,
    ["encrypt", "decrypt"]
  );

  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(KEY_STORE, "readwrite");

    transaction.objectStore(KEY_STORE).put(newKey, KEY_ID);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });

  return newKey;
}

export async function saveFaceTemplate(
  descriptor: number[]
): Promise<void> {
  if (descriptor.length !== 128 || !descriptor.every(Number.isFinite)) {
    throw new Error("Invalid face descriptor.");
  }

  if (!crypto.subtle || !indexedDB) {
    throw new Error("Secure browser storage is unavailable.");
  }

  const db = await openDatabase();

  try {
    const key = await getEncryptionKey(db);

    const template: FaceTemplate = {
      version: 1,
      descriptor,
      createdAt: new Date().toISOString(),
    };

    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(
      JSON.stringify(template)
    );

    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      plaintext
    );

    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(TEMPLATE_STORE, "readwrite");

      transaction.objectStore(TEMPLATE_STORE).put(
        {
          iv: Array.from(iv),
          ciphertext,
        },
        TEMPLATE_ID
      );

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export async function loadFaceTemplate(): Promise<number[] | null> {
  const db = await openDatabase();

  try {
    const [key, encrypted] = await Promise.all([
      getEncryptionKey(db),
      new Promise<
        { iv: number[]; ciphertext: ArrayBuffer } | undefined
      >((resolve, reject) => {
        const transaction = db.transaction(
          TEMPLATE_STORE,
          "readonly"
        );

        const request = transaction
          .objectStore(TEMPLATE_STORE)
          .get(TEMPLATE_ID);

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
    ]);

    if (!encrypted) return null;

    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: new Uint8Array(encrypted.iv),
      },
      key,
      encrypted.ciphertext
    );

    const template = JSON.parse(
      new TextDecoder().decode(plaintext)
    ) as FaceTemplate;

    if (
      template.version !== 1 ||
      !Array.isArray(template.descriptor) ||
      template.descriptor.length !== 128 ||
      !template.descriptor.every(Number.isFinite)
    ) {
      throw new Error("Stored face template is invalid.");
    }

    return template.descriptor;
  } finally {
    db.close();
  }
}

export async function deleteFaceTemplate(): Promise<void> {
  const db = await openDatabase();

  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(
        TEMPLATE_STORE,
        "readwrite"
      );

      transaction.objectStore(TEMPLATE_STORE).delete(TEMPLATE_ID);

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}
