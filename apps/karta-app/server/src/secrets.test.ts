import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createSecretBox,
  parseSecretsKey,
  SecretDecryptError,
  SecretsUnavailable,
} from "./secrets.js";

const KEY = randomBytes(32);
const OLD = randomBytes(32);
const PLAIN = "s3cret-api-key-ä";

describe("the secret box (D-093)", () => {
  it("round-trips, with a fresh IV each time", () => {
    const box = createSecretBox({ key: KEY });
    const a = box.encrypt(PLAIN);
    const b = box.encrypt(PLAIN);
    expect(box.decrypt(a)).toBe(PLAIN);
    expect(a.equals(b)).toBe(false);
    // [kid][iv 12][tag 16][ciphertext]
    expect(a.length).toBe(1 + 12 + 16 + Buffer.byteLength(PLAIN));
    expect(a.includes(Buffer.from(PLAIN))).toBe(false);
    expect(box.decrypt(new Uint8Array(a))).toBe(PLAIN);
    expect(box.decrypt(box.encrypt(""))).toBe("");
  });

  it("decrypts with the previous key after a rotation, and encrypts with the new one", () => {
    const before = createSecretBox({ key: OLD }).encrypt(PLAIN);
    const rotated = createSecretBox({ key: KEY, previousKey: OLD });
    expect(rotated.decrypt(before)).toBe(PLAIN);
    const after = rotated.encrypt(PLAIN);
    expect(createSecretBox({ key: KEY }).decrypt(after)).toBe(PLAIN);
    expect(() => createSecretBox({ key: OLD }).decrypt(after)).toThrow(SecretDecryptError);
  });

  it("refuses a tampered ciphertext, tag, IV or key id", () => {
    const box = createSecretBox({ key: KEY });
    const sealed = box.encrypt(PLAIN);
    for (const at of [0, 1, 13, 29, sealed.length - 1]) {
      const bad = Buffer.from(sealed);
      bad[at] = (bad[at] ?? 0) ^ 0x01;
      expect(() => box.decrypt(bad), `byte ${at}`).toThrow(SecretDecryptError);
    }
    expect(() => box.decrypt(sealed.subarray(0, 20))).toThrow(SecretDecryptError);
    expect(() => box.decrypt(Buffer.alloc(0))).toThrow(SecretDecryptError);
  });

  it("refuses the wrong key without saying more", () => {
    const sealed = createSecretBox({ key: KEY }).encrypt(PLAIN);
    const other = createSecretBox({ key: randomBytes(32) });
    let error: unknown;
    try {
      other.decrypt(sealed);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SecretDecryptError);
    const text = `${(error as Error).message} ${(error as Error).stack ?? ""}`;
    expect(text).not.toContain(PLAIN);
    expect(text).not.toContain(KEY.toString("base64"));
    expect(text).not.toContain(sealed.toString("base64"));
  });

  it("cannot encrypt without a key, but can still decrypt with the previous one", () => {
    const sealed = createSecretBox({ key: OLD }).encrypt(PLAIN);
    const none = createSecretBox({});
    expect(none.canEncrypt).toBe(false);
    expect(() => none.encrypt(PLAIN)).toThrow(SecretsUnavailable);
    expect(() => none.decrypt(sealed)).toThrow(SecretDecryptError);
    const previousOnly = createSecretBox({ previousKey: OLD });
    expect(() => previousOnly.encrypt(PLAIN)).toThrow(SecretsUnavailable);
    expect(previousOnly.decrypt(sealed)).toBe(PLAIN);
  });

  it("refuses keys that are not 32 bytes", () => {
    expect(() => createSecretBox({ key: randomBytes(16) })).toThrow();
  });
});

describe("parseSecretsKey", () => {
  it("reads standard and URL-safe base64 of 32 bytes", () => {
    expect(parseSecretsKey(KEY.toString("base64")).equals(KEY)).toBe(true);
    expect(parseSecretsKey(` ${KEY.toString("base64url")} `).equals(KEY)).toBe(true);
  });

  it("refuses other lengths and non-base64, without echoing the value", () => {
    const short = randomBytes(16).toString("base64");
    for (const bad of [short, "not base64!", randomBytes(33).toString("base64"), "x"]) {
      let message = "";
      try {
        parseSecretsKey(bad);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, bad).not.toBe("");
      expect(message).not.toContain(bad);
    }
  });
});
