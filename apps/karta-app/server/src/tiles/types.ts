/**
 * Contracts of the tile path (D-044). Shared by the token service
 * (src/tiles/token.ts), the access check (src/tiles/access.ts), the live tile
 * engine (src/tiles/live.ts) and the OGC routes (src/routes/ogc.ts).
 */
import type { CachedLayer } from "../catalog/cache.js";

/** Claims of a tile token. Verified by signature and expiry only: no lookup. */
export interface TileTokenClaims {
  /** User id. */
  sub: string;
  /** Role id (one role per user, D-032). */
  role: string;
  /** Whether the role is an admin role, fixed at exchange time. */
  admin: boolean;
  /** Layer ids the token is limited to; absent means no limit beyond the role's rights. */
  layers?: string[] | undefined;
}

/** Who is asking for a tile. */
export type TileCaller =
  { kind: "anonymous" } | { kind: "token"; claims: TileTokenClaims; expiresAt: Date };

/** The caller, or why the presented credential was refused (always 401). */
export type TileAuthResult =
  { ok: true; caller: TileCaller } | { ok: false; error: "invalid_token" | "expired_token" };

export interface IssuedTileToken {
  token: string;
  expiresAt: Date;
}

export interface TileTokenService {
  issue(claims: TileTokenClaims): Promise<IssuedTileToken>;
  /** Checks a presented token string: signature (current or previous secret) and expiry. */
  verify(token: string): Promise<TileAuthResult>;
  /** Reads the credential from `Authorization: Bearer` or `?token=`, then verifies it. No credential: anonymous. */
  authenticate(request: Request): Promise<TileAuthResult>;
}

/** Renders one Web Mercator tile. Empty tiles come back as a zero-length array. */
export interface TileEngine {
  render(layer: CachedLayer, z: number, x: number, y: number): Promise<Uint8Array>;
}

/** What the OGC routes need from the catalog cache. */
export interface TileCatalog {
  layerBySlug(slug: string): Promise<CachedLayer | undefined>;
  current(): Promise<{ layersBySlug: ReadonlyMap<string, CachedLayer> }>;
}
