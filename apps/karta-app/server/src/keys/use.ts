/**
 * A request made with an API key on /api (D-172). `key` travels with the
 * person (`CurrentUser.key`, `MapActor.key`) into every service, which refuses
 * with it what would open data to others or outlive the key.
 */
import { ApiError } from "../errors.js";
import { KEY_MARKER } from "./key.js";

/** `read`: what its user reads; `write`: also change it (D-172). Fixed when the key is made. */
export type KeyAccess = "read" | "write";

/** The key a request was made with. */
export interface RequestKey {
  id: string;
  name: string;
  prefix: string;
  access: KeyAccess;
  expiresAt: Date | null;
}

/** Someone who may be acting through a key. */
export interface MaybeKeyed {
  key?: RequestKey | undefined;
}

export const keyNotAllowed = (message = "This can't be done with an API key. Sign in instead.") =>
  new ApiError(403, "key_not_allowed", message);

/** For what a key never does, whoever it belongs to. */
export function refuseKey(actor: MaybeKeyed | null | undefined, message?: string): void {
  if (actor?.key) throw keyNotAllowed(message);
}

/**
 * The credential of `Authorization: Bearer karta_…`, whole and unchecked, so
 * that a damaged key is refused and never falls back to the session cookie.
 */
export function bearerKey(headers: Headers): string | undefined {
  const value = /^\s*bearer\s+(.*?)\s*$/is.exec(headers.get("authorization") ?? "")?.[1];
  return value?.toLowerCase().startsWith(KEY_MARKER) ? value : undefined;
}

/** How long a signed URL may last, in seconds: never past the key it was asked for with. */
export function signedSeconds(user: MaybeKeyed, seconds: number, now: Date = new Date()): number {
  const end = user.key?.expiresAt;
  if (!end) return seconds;
  return Math.max(1, Math.min(seconds, Math.floor((end.getTime() - now.getTime()) / 1000)));
}
