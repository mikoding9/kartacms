import { errors, jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import type { TileAuthResult, TileTokenClaims, TileTokenService } from "./types.js";

/** Audience and type header: a JWT minted for anything else is refused here. */
export const TILE_TOKEN_AUDIENCE = "karta-tiles";
export const TILE_TOKEN_TYPE = "karta-tile+jwt";
const ALGORITHM = "HS256";

export interface TileTokenServiceOptions {
  secret: string;
  /** Accepted for verification only, so tokens survive a secret rotation. */
  previousSecret?: string | undefined;
  ttlSeconds: number;
  now?: () => Date;
}

const Payload = z.looseObject({
  sub: z.string().min(1),
  role: z.string().min(1),
  admin: z.boolean(),
  layers: z.array(z.string().min(1)).optional(),
  iat: z.number().int(),
  exp: z.number().int(),
});

const INVALID: TileAuthResult = { ok: false, error: "invalid_token" };
const EXPIRED: TileAuthResult = { ok: false, error: "expired_token" };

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
      const { sub, role, admin, layers, exp } = claims.data;
      return {
        ok: true,
        caller: {
          kind: "token",
          claims: layers === undefined ? { sub, role, admin } : { sub, role, admin, layers },
          expiresAt: new Date(exp * 1000),
        },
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

  return {
    async issue(claims: TileTokenClaims) {
      const issuedAt = Math.floor(now().getTime() / 1000);
      const exp = issuedAt + options.ttlSeconds;
      const payload: Record<string, unknown> = { role: claims.role, admin: claims.admin };
      if (claims.layers !== undefined) payload.layers = claims.layers;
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
      return verify(credential);
    },
  };
}

/**
 * The presented credential: undefined when there is none (anonymous), null
 * when what was presented is unusable (empty, wrong scheme, or a header and a
 * query parameter that disagree).
 */
function readCredential(request: Request): string | undefined | null {
  let fromHeader: string | undefined;
  const authorization = request.headers.get("authorization");
  if (authorization !== null) {
    const match = /^bearer +(\S+) *$/i.exec(authorization.trim());
    if (!match?.[1]) return null;
    fromHeader = match[1];
  }

  let fromQuery: string | undefined;
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  const values = url.searchParams.getAll("token");
  if (values.length > 0) {
    const [first] = values;
    if (!first || values.some((v) => v !== first)) return null;
    fromQuery = first;
  }

  if (fromHeader !== undefined && fromQuery !== undefined && fromHeader !== fromQuery) return null;
  return fromHeader ?? fromQuery;
}
