/**
 * Contracts of the tile path (D-044). Shared by the token service
 * (src/tiles/token.ts), the access check (src/tiles/access.ts), the live tile
 * engine (src/tiles/live.ts) and the OGC routes (src/routes/ogc.ts).
 */
import type { CachedApiKey, CachedLayer, CachedMap } from "../catalog/cache.js";

/** Claims of a tile token. Verified by signature and expiry only: no lookup. */
export interface TileTokenClaims {
  /** User id, or `key:<key id>` for a map token. */
  sub: string;
  /** Role id (one role per user, D-032); empty for a map token. */
  role: string;
  /** Whether the role is an admin role, fixed at exchange time. */
  admin: boolean;
  /** Layer ids the token is limited to; absent means no limit beyond the role's rights. */
  layers?: string[] | undefined;
  /** A map token (D-071): the id of the one map it was issued for. */
  map?: string | undefined;
}

/** Who is asking for a tile. */
export type TileCaller =
  | { kind: "anonymous" }
  | { kind: "token"; claims: TileTokenClaims; expiresAt: Date }
  /** An API key presented directly (D-072), resolved from the catalog cache. */
  | { kind: "key"; key: CachedApiKey };

export type TileAuthError = "invalid_token" | "expired_token" | "invalid_key";

/** The caller, or why the presented credential was refused (always 401). */
export type TileAuthResult = { ok: true; caller: TileCaller } | { ok: false; error: TileAuthError };

export interface IssuedTileToken {
  token: string;
  expiresAt: Date;
}

export interface IssueOptions {
  /** The token never outlives this, e.g. the expiry of the key it was exchanged for. */
  notAfter?: Date | null | undefined;
}

/** Finds a key that is not revoked by the hex SHA-256 of the whole key: the catalog cache. */
export type ApiKeyLookup = (hash: string) => Promise<CachedApiKey | undefined>;

export interface TileTokenService {
  issue(claims: TileTokenClaims, options?: IssueOptions): Promise<IssuedTileToken>;
  /** Checks a presented token string: signature (current or previous secret) and expiry. */
  verify(token: string): Promise<TileAuthResult>;
  /**
   * Reads the credential from `Authorization: Bearer`, `?token=` or `?api_key=`,
   * then verifies it. A bearer value starting with `karta_` is an API key. No
   * credential: anonymous.
   */
  authenticate(request: Request): Promise<TileAuthResult>;
}

/** Renders one Web Mercator tile. Empty tiles come back as a zero-length array. */
export interface TileEngine {
  render(layer: CachedLayer, z: number, x: number, y: number): Promise<Uint8Array>;
}

/** What the OGC routes need from the catalog cache. */
export interface TileCatalog {
  layerBySlug(slug: string): Promise<CachedLayer | undefined>;
  current(): Promise<{
    layersBySlug: ReadonlyMap<string, CachedLayer>;
    mapsById: ReadonlyMap<string, CachedMap>;
    mapsBySlug: ReadonlyMap<string, CachedMap>;
  }>;
}
