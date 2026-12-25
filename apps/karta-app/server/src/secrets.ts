/**
 * The secret box for proxy secrets (D-093): AES-256-GCM under
 * `KARTA_SECRETS_KEY`, with `KARTA_SECRETS_PREVIOUS_KEY` accepted for
 * decryption only, so the key can be rotated.
 *
 * Layout: `[key id: 1][iv: 12][tag: 16][ciphertext]`. The key id is the first
 * byte of the key's SHA-256: it picks the key to try, it is not secret.
 *
 * Nothing here ever puts a key, a plaintext or a ciphertext in an error
 * message.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER_BYTES = 1 + IV_BYTES + TAG_BYTES;

/** What people read when a secret can't be stored. They may not run the server themselves. */
export const SECRETS_KEY_MISSING =
  "This server can't store secrets yet. Whoever runs it has to set KARTA_SECRETS_KEY first: see the settings reference at https://kartacms.com/docs/operate/settings/.";

/** No key is configured: a secret cannot be stored (the API answers 409 secrets_key_missing). */
export class SecretsUnavailable extends Error {
  constructor() {
    super("KARTA_SECRETS_KEY is not set, so secrets cannot be stored.");
    this.name = "SecretsUnavailable";
  }
}

/** A stored secret could not be decrypted: wrong key, tampered, or truncated. */
export class SecretDecryptError extends Error {
  constructor() {
    super("The stored secret cannot be decrypted with the configured keys.");
    this.name = "SecretDecryptError";
  }
}

export interface SecretBox {
  /** Whether `encrypt` works: a current key is configured. */
  readonly canEncrypt: boolean;
  /** Throws SecretsUnavailable without a key. */
  encrypt(plain: string): Buffer;
  /** Throws SecretDecryptError when no configured key opens it. */
  decrypt(cipher: Buffer | Uint8Array): string;
}

/**
 * Decodes a 32-byte key from standard or URL-safe base64. Throws an Error
 * that names the problem, never the value.
 */
export function parseSecretsKey(value: string): Buffer {
  const text = value.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    throw new Error("must be base64 (e.g. openssl rand -base64 32)");
  }
  const key = Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error("must decode to 32 bytes (e.g. openssl rand -base64 32)");
  }
  return key;
}

function keyId(key: Buffer): number {
  return createHash("sha256").update(key).digest()[0] ?? 0;
}

export function createSecretBox(keys: {
  key?: Buffer | undefined;
  previousKey?: Buffer | undefined;
}): SecretBox {
  for (const k of [keys.key, keys.previousKey]) {
    if (k !== undefined && k.length !== KEY_BYTES) {
      throw new Error("A secrets key must be 32 bytes.");
    }
  }
  const current = keys.key;
  const all = [keys.key, keys.previousKey].filter((k): k is Buffer => k !== undefined);

  function open(key: Buffer, data: Buffer): string | undefined {
    try {
      const iv = data.subarray(1, 1 + IV_BYTES);
      const tag = data.subarray(1 + IV_BYTES, HEADER_BYTES);
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      decipher.setAuthTag(tag);
      return Buffer.concat([
        decipher.update(data.subarray(HEADER_BYTES)),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      return undefined;
    }
  }

  return {
    canEncrypt: current !== undefined,
    encrypt(plain) {
      if (!current) throw new SecretsUnavailable();
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", current, iv, { authTagLength: TAG_BYTES });
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return Buffer.concat([Buffer.of(keyId(current)), iv, cipher.getAuthTag(), body]);
    },
    decrypt(cipher) {
      const data = Buffer.from(cipher.buffer, cipher.byteOffset, cipher.byteLength);
      if (data.length < HEADER_BYTES) throw new SecretDecryptError();
      // The key whose id matches; on a (1 in 256) id collision, each in turn.
      for (const key of all) {
        if (keyId(key) !== data[0]) continue;
        const plain = open(key, data);
        if (plain !== undefined) return plain;
      }
      throw new SecretDecryptError();
    },
  };
}
