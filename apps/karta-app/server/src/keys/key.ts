/**
 * API keys (D-072): `karta_<prefix>_<secret>`. Only the SHA-256 of the whole
 * key is stored; the prefix identifies a key in lists and logs. Never log or
 * echo a whole key: use its prefix.
 */
import { createHash, randomBytes } from "node:crypto";

/** Lowercase RFC 4648 base32. */
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
export const KEY_PREFIX_LENGTH = 10;
/** 32 random bytes as base64url without padding. */
const SECRET_BYTES = 32;
/** The strict shape of a key; anything else is not a key. */
export const KEY_PATTERN = /^karta_[a-z2-7]{10}_[A-Za-z0-9_-]{43}$/;
/** A bearer credential starting with this is an API key, not a tile token. */
export const KEY_MARKER = "karta_";

export interface GeneratedKey {
  /** The whole key, shown once. */
  key: string;
  prefix: string;
  /** Hex SHA-256 of the whole key. */
  hash: string;
}

/** A random prefix of 10 base32 characters. 256 is a multiple of 32, so each is uniform. */
export function randomPrefix(): string {
  let prefix = "";
  for (const byte of randomBytes(KEY_PREFIX_LENGTH)) prefix += BASE32[byte & 31];
  return prefix;
}

/** A new key with a fresh prefix and secret. */
export function generateKey(prefix: string = randomPrefix()): GeneratedKey {
  const key = `karta_${prefix}_${randomBytes(SECRET_BYTES).toString("base64url")}`;
  return { key, prefix, hash: hashKey(key) };
}

/** Hex SHA-256 of the whole key string. A long random secret needs no slow hash. */
export function hashKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** The key's prefix and hash, or undefined when the string is not a well-formed key. */
export function parseKey(value: string): { prefix: string; hash: string } | undefined {
  if (!KEY_PATTERN.test(value)) return undefined;
  return { prefix: value.slice(6, 6 + KEY_PREFIX_LENGTH), hash: hashKey(value) };
}

export type KeyStatus = "active" | "expired" | "revoked";

/** Computed at request time: revoked, else expired once `expiresAt` is reached, else active. */
export function keyStatus(
  key: { expiresAt: Date | null; revokedAt: Date | null },
  now: Date = new Date(),
): KeyStatus {
  if (key.revokedAt) return "revoked";
  if (key.expiresAt && key.expiresAt.getTime() <= now.getTime()) return "expired";
  return "active";
}
