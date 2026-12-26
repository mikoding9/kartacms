import { errors, jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { KEY_MARKER, parseKey } from "../keys/key.js";
import type {
  ApiKeyLookup,
  IssueOptions,
  TileAuthResult,
  TileTokenClaims,
  TileTokenService,
} from "./types.js";

/** Audience and type header: a JWT minted for anything else is refused here. */
export const TILE_TOKEN_AUDIENCE = "karta-tiles";
export const TILE_TOKEN_TYPE = "karta-tile+jwt";
const ALGORITHM = "HS256";

export interface TileTokenServiceOptions {
  secret: string;
  /** Accepted for verification only, so tokens survive a secret rotation. */
  previousSecret?: string | undefined;
  ttlSeconds: number;
  /** Resolves API keys presented on the tile path (D-072); without it every key is refused. */
  apiKeys?: ApiKeyLookup | undefined;
  /** Told of each accepted key: in memory only, as this is the tile path. */
  onKeyUsed?: ((id: string) => void) | undefined;
  now?: () => Date;
}

const Payload = z.looseObject({
  sub: z.string().min(1),
  // Empty for a map token, and for a user in no team.
  teams: z.array(z.string().min(1)),
  admin: z.boolean(),
  layers: z.array(z.string().min(1)).optional(),
  map: z.string().min(1).optional(),
  iat: z.number().int(),
  exp: z.number().int(),
});

const INVALID: TileAuthResult = { ok: false, error: "invalid_token" };
const EXPIRED: TileAuthResult = { ok: false, error: "expired_token" };
const INVALID_KEY: TileAuthResult = { ok: false, error: "invalid_api_key" };

/**
 * Short-lived signed tile tokens (D-044). Verification is signature and
 * expiry only: pure CPU, no database and no I/O, so it costs nothing per tile
 * request. Bad input never throws; it resolves to invalid_token.
 */
export function createTileTokenService(options: TileTokenServiceOptions): TileTokenService {
  const encoder = new TextEncoder();
  const current = encoder.encode(options.secret);
  const keys = [current];
  if (options.previousSecret) keys.push(encoder.encode(options.previousSecret));
  const now = options.now ?? (() => new Date());

  async function verifyWith(token: string, key: Uint8Array): Promise<TileAuthResult> {
    try {
      const { payload } = await jwtVerify(token, key, {
        algorithms: [ALGORITHM],
        audience: TILE_TOKEN_AUDIENCE,
        typ: TILE_TOKEN_TYPE,
        currentDate: now(),
      });
      const claims = Payload.safeParse(payload);
      if (!claims.success) return INVALID;
      const { sub, teams, admin, layers, map, exp } = claims.data;
      // A map token is never an admin's or a team's, whatever was signed.
      if (map !== undefined && (admin || teams.length > 0)) return INVALID;
      const out: TileTokenClaims = { sub, teams, admin };
      if (layers !== undefined) out.layers = layers;
      if (map !== undefined) out.map = map;
      return {
        ok: true,
        caller: { kind: "token", claims: out, expiresAt: new Date(exp * 1000) },
      };
    } catch (error) {
      // jose checks the signature before the claims, so "expired" means a
      // genuine token that has run out, not a forgery with an old exp.
      return error instanceof errors.JWTExpired ? EXPIRED : INVALID;
    }
  }

  async function verify(token: string): Promise<TileAuthResult> {
    if (typeof token !== "string" || token.length === 0) return INVALID;
    let result: TileAuthResult = INVALID;
    for (const key of keys) {
      result = await verifyWith(token, key);
      // Only a signature mismatch is worth trying against the previous secret.
      if (result.ok || result.error === "expired_token") return result;
    }
    return result;
  }

  /**
   * A presented key: well-formed, known and not revoked (the snapshot holds only
   * those), and not expired. The cache lookup is in memory (D-044).
   */
  async function resolveKey(value: string): Promise<TileAuthResult> {
    const parsed = parseKey(value);
    if (!parsed || !options.apiKeys) return INVALID_KEY;
    const key = await options.apiKeys(parsed.hash);
    if (!key || key.revokedAt) return INVALID_KEY;
    if (key.expiresAt && key.expiresAt.getTime() <= now().getTime()) return INVALID_KEY;
    options.onKeyUsed?.(key.id);
    return { ok: true, caller: { kind: "key", key } };
  }

  return {
    async issue(claims: TileTokenClaims, issueOptions: IssueOptions = {}) {
      const issuedAt = Math.floor(now().getTime() / 1000);
      let exp = issuedAt + options.ttlSeconds;
      // A token never outlives the key it came from.
      const notAfter = issueOptions.notAfter;
      if (notAfter) exp = Math.min(exp, Math.floor(notAfter.getTime() / 1000));
      if (claims.map !== undefined && claims.admin) {
        throw new Error("A map token cannot be an admin token.");
      }
      if (claims.map !== undefined && claims.teams.length > 0) {
        throw new Error("A map token cannot carry teams.");
      }
      const payload: Record<string, unknown> = { teams: claims.teams, admin: claims.admin };
      if (claims.layers !== undefined) payload.layers = claims.layers;
      if (claims.map !== undefined) payload.map = claims.map;
      const token = await new SignJWT(payload)
        .setProtectedHeader({ alg: ALGORITHM, typ: TILE_TOKEN_TYPE })
        .setSubject(claims.sub)
        .setAudience(TILE_TOKEN_AUDIENCE)
        .setIssuedAt(issuedAt)
        .setExpirationTime(exp)
        .sign(current);
      return { token, expiresAt: new Date(exp * 1000) };
    },

    verify,

    async authenticate(request: Request) {
      const credential = readCredential(request);
      if (credential === undefined) return { ok: true, caller: { kind: "anonymous" } };
      if (credential === null) return INVALID;
      if (credential === "bad_key") return INVALID_KEY;
      return credential.kind === "key" ? resolveKey(credential.value) : verify(credential.value);
    },
  };
}

type Credential = { kind: "token" | "key"; value: string };

/** One query parameter: undefined if absent, null if empty or given twice with different values. */
function queryValue(url: URL, name: string): string | undefined | null {
  const values = url.searchParams.getAll(name);
  if (values.length === 0) return undefined;
  const [first] = values;
  if (!first || values.some((v) => v !== first)) return null;
  return first;
}

/**
 * The presented credential: undefined when there is none (anonymous), null
 * when what was presented is unusable (empty, wrong scheme, or two credentials
 * that disagree), "bad_key" for a key slot that holds no usable key. A bearer
 * value starting with `karta_` is an API key (D-072); `?token=` holds a tile
 * token and `?api_key=` a key.
 */
function readCredential(request: Request): Credential | undefined | null | "bad_key" {
  const found: Credential[] = [];
  const authorization = request.headers.get("authorization");
  if (authorization !== null) {
    const match = /^bearer +(\S+) *$/i.exec(authorization.trim());
    if (!match?.[1]) return null;
    found.push({ kind: match[1].startsWith(KEY_MARKER) ? "key" : "token", value: match[1] });
  }

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  const token = queryValue(url, "token");
  if (token === null) return null;
  if (token !== undefined) found.push({ kind: "token", value: token });
  const key = queryValue(url, "api_key");
  if (key === null) return "bad_key";
  if (key !== undefined) found.push({ kind: "key", value: key });

  const [first] = found;
  if (!first) return undefined;
  // The same credential twice (header and query) is fine; two different ones are not.
  if (found.some((f) => f.kind !== first.kind || f.value !== first.value)) {
    return found.every((f) => f.kind === "key") ? "bad_key" : null;
  }
  return first;
}
