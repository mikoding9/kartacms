import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateKey, hashKey, KEY_PATTERN, keyStatus, parseKey, randomPrefix } from "./key.js";

describe("API key format (D-072)", () => {
  it("generates karta_<10 base32>_<43 base64url> keys with distinct prefixes and secrets", () => {
    const keys = Array.from({ length: 200 }, () => generateKey());
    for (const k of keys) {
      expect(k.key).toMatch(KEY_PATTERN);
      expect(k.key.startsWith(`karta_${k.prefix}_`)).toBe(true);
      expect(k.prefix).toMatch(/^[a-z2-7]{10}$/);
      expect(k.hash).toBe(createHash("sha256").update(k.key).digest("hex"));
    }
    expect(new Set(keys.map((k) => k.key)).size).toBe(200);
    expect(new Set(keys.map((k) => k.prefix)).size).toBe(200);
  });

  it("uses the whole base32 alphabet for prefixes", () => {
    const seen = new Set(Array.from({ length: 300 }, () => randomPrefix()).join(""));
    expect([...seen].sort().join("")).toBe("234567abcdefghijklmnopqrstuvwxyz");
  });

  it("keeps a given prefix, so a clash can be retried with a new one", () => {
    expect(generateKey("abcdefghij").prefix).toBe("abcdefghij");
  });

  it("hashes the whole key string as hex SHA-256", () => {
    expect(hashKey("karta_x")).toBe(createHash("sha256").update("karta_x").digest("hex"));
    expect(hashKey("karta_x")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("parses strictly: the prefix and hash of a well-formed key, else nothing", () => {
    const { key, prefix, hash } = generateKey();
    expect(parseKey(key)).toEqual({ prefix, hash });
    const secret = key.slice(17);
    for (const bad of [
      "",
      "karta_",
      key.slice(0, -1),
      `${key}A`,
      ` ${key}`,
      `${key}\n`,
      key.replace("karta_", "KARTA_"),
      `karta_ABCDEFGHIJ_${secret}`,
      `karta_abcdefgh18_${secret}`,
      `karta_abcdefghi_${secret}A`,
      `karta_abcdefghij_${secret.slice(0, -1)}=`,
      `karta_abcdefghij_${secret.slice(0, -1)}+`,
      "eyJhbGciOiJIUzI1NiJ9.e30.x",
    ]) {
      expect(parseKey(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("computes the status: revoked, else expired from the expiry on, else active", () => {
    const now = new Date("2026-12-21T12:00:00Z");
    const before = new Date("2026-12-21T11:59:59Z");
    const after = new Date("2026-12-21T12:00:01Z");
    expect(keyStatus({ expiresAt: null, revokedAt: null }, now)).toBe("active");
    expect(keyStatus({ expiresAt: after, revokedAt: null }, now)).toBe("active");
    expect(keyStatus({ expiresAt: now, revokedAt: null }, now)).toBe("expired");
    expect(keyStatus({ expiresAt: before, revokedAt: null }, now)).toBe("expired");
    expect(keyStatus({ expiresAt: before, revokedAt: before }, now)).toBe("revoked");
    expect(keyStatus({ expiresAt: null, revokedAt: before }, now)).toBe("revoked");
  });
});
