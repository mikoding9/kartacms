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

/** The start of a key, wherever it stands in a header (see `KEY_PATTERN`). */
const KEY_ANYWHERE = /karta_[a-z2-7]{10}_/i;

/**
 * The key of `Authorization: Bearer karta_…`, unchecked. Undefined when the
 * header holds no key. A key sent any other way (Basic, Token, bare, quoted,
 * beside another header) is `""`, which is no key: it is refused, and never
 * falls back to the session cookie. Outside `Bearer` only the shape of a key
 * counts, not the marker: a proxy's own Basic user may be called `karta_admin`.
 */
export function bearerKey(headers: Headers): string | undefined {
  const value = headers.get("authorization")?.trim() ?? "";
  // Basic hides the key in base64, as `curl -u karta_…:` sends it.
  const encoded = /^basic\s+([\w+/=-]+)/i.exec(value)?.[1] ?? "";
  const said = `${value} ${Buffer.from(encoded, "base64").toString("latin1")}`;
  if (!/^bearer\s+karta_/i.test(value) && !KEY_ANYWHERE.test(said)) return undefined;
  const key = /^bearer +([^\s,]+)$/i.exec(value)?.[1];
  return key?.startsWith(KEY_MARKER) ? key : "";
}

/** How long a signed URL may last, in seconds: never past the key it was asked for with. */
export function signedSeconds(user: MaybeKeyed, seconds: number, now: Date = new Date()): number {
  const end = user.key?.expiresAt;
  if (!end) return seconds;
  return Math.max(1, Math.min(seconds, Math.floor((end.getTime() - now.getTime()) / 1000)));
}
