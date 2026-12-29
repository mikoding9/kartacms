/**
 * Contracts of the tile path (D-044). Shared by the token service
 * (src/tiles/token.ts), the access check (src/tiles/access.ts), the live tile
 * engine (src/tiles/live.ts), the tile cache (src/tiles/cached.ts) and the OGC
 * routes (src/routes/ogc.ts).
 */
import type { RowRule } from "@karta/job-types/row-rule";
import type { CachedApiKey, CachedLayer, CachedMap, CachedPermission } from "../catalog/cache.js";

/** Claims of a tile token. Verified by signature and expiry only: no lookup. */
export interface TileTokenClaims {
  /** User id, or `key:<key id>` for a map token. */
  sub: string;
  /** The ids of the user's teams (D-166), fixed at exchange time; empty for a map token. */
  teams: string[];
  /** Whether the user is an admin, fixed at exchange time. */
  admin: boolean;
  /** Layer ids the token is limited to; absent means no limit beyond the teams' rights. */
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

export type TileAuthError = "invalid_token" | "expired_token" | "invalid_api_key";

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

/**
 * Renders one Web Mercator tile. Empty tiles come back as a zero-length array.
 * A row rule narrows the rows to those it allows (D-084).
 */
export interface TileEngine {
  render(
    layer: CachedLayer,
    z: number,
    x: number,
    y: number,
    rowFilter?: RowRule | undefined,
  ): Promise<Uint8Array>;
}

/** Where a cached layer's tile came from (D-074); live tiles have none. */
export type TileCacheStatus = "hit" | "miss" | "stale";

/** One tile as the `/ogc` tile route answers it. */
export interface TileResult {
  /**
   * Strong ETag, a hash of the tile bytes (D-042), weak when they are sent gzipped;
   * for a published layer a weak one from the build and the tile id (D-079).
   */
  etag: string;
  /** The request's If-None-Match matched: answer 304. `bytes` is then empty. */
  notModified: boolean;
  /** The MVT bytes; empty for an empty tile (204). */
  bytes: Uint8Array;
  /** Cached layers only: hit, miss or stale (`X-Karta-Cache`). */
  cache?: TileCacheStatus | undefined;
  /** Published layers only: the build the tile came from (`X-Karta-Build`). */
  build?: string | undefined;
  /** `bytes` are gzip-compressed, as stored in the build (D-079) or the tile cache (D-249). */
  contentEncoding?: "gzip" | undefined;
  /** Raster tiles only: the media type from the build's header (D-102); MVT otherwise. */
  contentType?: string | undefined;
}

/**
 * The tile path behind `/ogc` (src/tiles/cached.ts): renders live, serves
 * from the tile cache or reads the published build, by the layer's mode.
 */
export interface TileService {
  /**
   * The tile, or undefined when the layer no longer exists (the catalog
   * lagged behind a delete) or is published without a build. `ifNoneMatch`
   * and `acceptEncoding` are the request's headers as sent.
   *
   * With a row rule (D-084) the tile is always rendered live with the rule
   * compiled in, and never read from or written to the tile cache; on a
   * published layer, which access never allows, it is refused (undefined).
   */
  tile(
    layer: CachedLayer,
    z: number,
    x: number,
    y: number,
    ifNoneMatch?: string | undefined,
    acceptEncoding?: string | undefined,
    rowFilter?: RowRule | undefined,
  ): Promise<TileResult | undefined>;
}

/** What the OGC routes need from the catalog cache. */
export interface TileCatalog {
  layerBySlug(slug: string): Promise<CachedLayer | undefined>;
  current(): Promise<{
    layersBySlug: ReadonlyMap<string, CachedLayer>;
    mapsById: ReadonlyMap<string, CachedMap>;
    mapsBySlug: ReadonlyMap<string, CachedMap>;
    permissionsByTeam: ReadonlyMap<string, ReadonlyMap<string, CachedPermission>>;
  }>;
}
