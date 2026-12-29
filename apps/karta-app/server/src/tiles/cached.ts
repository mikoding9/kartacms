/**
 * The tile path behind `/ogc`: mode 1 (live), mode 2 (cached) and mode 3
 * (published, src/tiles/pmtiles.ts) of docs/architecture/04-tile-request-flow.md,
 * chosen by the layer's mode in the catalog cache (D-014, D-074, D-079).
 *
 * A cached tile costs one statement (rule 2, D-044): `lookupSql` reads the
 * layer's mode, revision and maximum age together with the tile stored at
 * that revision, so a refresh or a new maximum age applies at once and the
 * catalog never decides freshness. A matching If-None-Match is answered from
 * the stored ETag, and the bytes are then left in the database.
 *
 * A miss (no tile) or a stale tile (older than the maximum age) is rendered in
 * one more statement (`renderSql`), which reads the revision from `karta.layers`
 * again, then gzipped here and stored in a third (`storeSql`), on the same
 * connection. It is stored under the revision it was drawn at, unless that has
 * changed since, or the layer is no longer what the catalog said when the tile was
 * drawn: its data was replaced or its attributes changed. Such a tile is served
 * once, never kept. Two concurrent misses both render; the last write wins (D-074).
 *
 * Tiles are kept gzipped and sent as they are to clients that accept it, so a tile
 * is compressed once, not for each visitor (D-249). The ETag is the plain bytes'
 * hash, so a tile keeps it across the cache. Empty tiles are stored as zero bytes,
 * except outside the layer's extent: there are millions of those, and each is quick
 * to draw (D-223). An extent that is out of date costs nothing but that, as a tile
 * with anything in it is always stored.
 *
 * `karta.tile_cache` is unlogged and not in src/db/schema.ts (drizzle-kit
 * cannot declare it), so it is reached only through raw SQL here and in the
 * worker's purge (D-075, D-076).
 */
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { CachedLayer } from "../catalog/cache.js";
import type { Db } from "../db/client.js";
import { noTurn } from "../net/overload.js";
import { reason } from "../reason.js";
import { ifNoneMatchTags, matchesIfNoneMatch, tileEtag } from "./etag.js";
import { gzipBytes, weakEtag } from "./gzip.js";
import { type LiveTileOptions, liveTileSql } from "./live.js";
import { acceptsGzip, type PmtilesReader, publishedTiles } from "./pmtiles.js";
import type { TileCacheStatus, TileEngine, TileResult, TileService } from "./types.js";

const gunzipAsync = promisify(gunzip);

/** SQLSTATE of a cancelled statement, which includes statement_timeout. */
const QUERY_CANCELED = "57014";

/**
 * The lookup of a cached tile, one statement. No row: the layer is gone.
 * `gzipped` is null on a miss, a stale tile and an If-None-Match match, so bytes
 * are read only when they are served.
 */
export function lookupSql(
  layerId: string,
  z: number,
  x: number,
  y: number,
  ifNoneMatch: readonly string[],
): SQL {
  const tags = ifNoneMatch.filter((t) => t !== "*");
  const any = ifNoneMatch.includes("*");
  const matched = sql`(c.etag = any(${sql.param(tags)}::text[]) or (${any}::boolean and c.etag is not null))`;
  const fresh = sql`(c.created_at > now() - make_interval(secs => l.cache_max_age_seconds))`;
  return sql`
    select l.mode::text as mode, l.revision, c.etag,
      coalesce(${fresh}, false) as fresh,
      coalesce(${matched}, false) as matched,
      case when coalesce(${fresh}, false) and not coalesce(${matched}, false) then c.gzipped end as gzipped
    from karta.layers l
    left join karta.tile_cache c
      on c.layer_id = l.id and c.revision = l.revision
      and c.z = ${z}::smallint and c.x = ${x}::integer and c.y = ${y}::integer
    where l.id = ${layerId}::uuid
  `;
}

/**
 * Whether the row `l` is still the layer that `liveTileSql` draws: every column
 * the drawing depends on, so one more there is one more here. The catalog may lag
 * behind the database (D-044), and a tile of the old data must not be kept under
 * the new revision (rule 4, D-223). A refresh changes none of them: the rows are
 * read in the same statement as the revision.
 */
function stillDrawnSql(layer: CachedLayer): SQL {
  return sql`(l.slug, l.source_schema, l.source_table, l.geometry_column, l.srid, l.primary_key, l.attributes)
    is not distinct from (${layer.slug}::text, ${layer.sourceSchema}::text, ${layer.sourceTable}::text,
      ${layer.geometryColumn}::text, ${layer.srid}::integer, ${layer.primaryKey}::text,
      ${JSON.stringify(layer.attributes)}::jsonb)`;
}

/** Whether a tile touches the layer's extent, a buffer's width around it included. */
export function touchesExtent(
  extent: readonly number[] | null,
  z: number,
  x: number,
  y: number,
): boolean {
  const [west, south, east, north] = extent ?? [];
  if (west === undefined || south === undefined || east === undefined || north === undefined) {
    return true;
  }
  const n = 2 ** z;
  const column = (lon: number) => ((lon + 180) / 360) * n;
  const row = (lat: number) => {
    const rad = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
    return ((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n;
  };
  const margin = 0.1;
  return (
    x + 1 + margin >= column(west) &&
    x - margin <= column(east) &&
    y + 1 + margin >= row(north) &&
    y - margin <= row(south)
  );
}

/**
 * Renders a tile and says under which revision to keep it, read in the same
 * statement: null unless the layer is still cached and still what was drawn.
 */
export function renderSql(
  layer: CachedLayer,
  z: number,
  x: number,
  y: number,
  options: LiveTileOptions = {},
): SQL {
  return sql`
    with rendered as (${liveTileSql(layer, z, x, y, options)})
    select r.tile, now()::text as drawn_at,
      (select l.revision::text from karta.layers l
        where l.id = ${layer.id}::uuid and l.mode = 'cached' and ${stillDrawnSql(layer)}) as revision
    from rendered r
  `;
}

/** Keeps a tile, gzipped, while its layer is cached and at the revision it was drawn at. */
function storeSql(
  layerId: string,
  z: number,
  x: number,
  y: number,
  drawn: { revision: string; drawn_at: string; gzipped: Uint8Array; etag: string },
): SQL {
  return sql`
    insert into karta.tile_cache (layer_id, revision, z, x, y, gzipped, etag, created_at)
    select l.id, l.revision, ${z}::smallint, ${x}::integer, ${y}::integer,
      ${Buffer.from(drawn.gzipped.buffer, drawn.gzipped.byteOffset, drawn.gzipped.byteLength)}::bytea,
      ${drawn.etag}::text, ${drawn.drawn_at}::timestamptz
    from karta.layers l
    where l.id = ${layerId}::uuid and l.mode = 'cached' and l.revision = ${drawn.revision}::bigint
    on conflict (layer_id, revision, z, x, y) do update
      set gzipped = excluded.gzipped, etag = excluded.etag, created_at = excluded.created_at
  `;
}

/** A pg bytea as a Uint8Array over the same memory; null and empty become empty. */
function toBytes(value: Buffer | null | undefined): Uint8Array {
  if (!value || value.length === 0) return new Uint8Array(0);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/** A tile as it is kept, for this client: as it is, or unpacked. */
async function answer(
  gzipped: Uint8Array,
  etag: string,
  acceptEncoding: string | undefined,
  cache: TileCacheStatus,
): Promise<TileResult> {
  const result = { notModified: false, cache };
  if (gzipped.byteLength === 0) return { ...result, etag, bytes: gzipped };
  if (!acceptsGzip(acceptEncoding)) {
    return { ...result, etag, bytes: await gunzipAsync(gzipped) };
  }
  return { ...result, etag: weakEtag(etag), bytes: gzipped, contentEncoding: "gzip" };
}

/** The SQLSTATE of an error or of a cause behind it (drizzle wraps driver errors). */
function sqlState(error: unknown): string | undefined {
  for (let e: unknown = error; e; e = e instanceof Error ? e.cause : undefined) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}

/** Mode 1 only: every tile rendered, the ETag hashed from the bytes. */
export function liveTileService(engine: TileEngine): TileService {
  return {
    async tile(layer, z, x, y, ifNoneMatch, _acceptEncoding, rowFilter) {
      const bytes = await engine.render(layer, z, x, y, rowFilter);
      const etag = tileEtag(bytes);
      return { etag, bytes, notModified: matchesIfNoneMatch(ifNoneMatchTags(ifNoneMatch), etag) };
    },
  };
}

export interface TileServiceOptions extends LiveTileOptions {
  log?: ((message: string) => void) | undefined;
  /** Reads published builds (src/tiles/pmtiles.ts); without it published layers answer 404. */
  pmtiles?: PmtilesReader | undefined;
}

/**
 * The tile service of `karta-app`: live layers through `engine`, cached
 * layers through `karta.tile_cache`, published layers through
 * `options.pmtiles`. `engine` must render the same bytes as `liveTileSql`
 * with the same options.
 */
export function createTileService(
  db: Db,
  engine: TileEngine,
  options: TileServiceOptions = {},
): TileService {
  const log = options.log ?? ((m: string) => console.warn(`[karta-app] ${m}`));
  const live = liveTileService(engine);
  const published = options.pmtiles ? publishedTiles(options.pmtiles) : undefined;
  // One message per kind of failure, not one per tile.
  const warned = new Set<string>();
  const warnOnce = (kind: string, message: string) => {
    if (warned.has(kind)) return;
    warned.add(kind);
    log(message);
  };

  /**
   * Renders and stores on one connection, so that a miss waits for one turn (D-223).
   * If only storing fails, the tile is served all the same.
   */
  async function renderAndStore(
    layer: CachedLayer,
    z: number,
    x: number,
    y: number,
  ): Promise<{ gzipped: Uint8Array; etag: string }> {
    const client = await db.$client.connect();
    // Like the pool itself: a connection that had an error is not used again, as it may be lost.
    let failed = true;
    let notStored = false;
    try {
      const connection = drizzle(client);
      const result = await connection.execute<{
        tile: Buffer | null;
        drawn_at: string;
        revision: string | null;
      }>(renderSql(layer, z, x, y, options));
      const row = result.rows[0];
      const bytes = toBytes(row?.tile);
      const etag = tileEtag(bytes);
      const gzipped = bytes.byteLength === 0 ? bytes : await gzipBytes(bytes);
      const kept = bytes.byteLength > 0 || touchesExtent(layer.extent, z, x, y);
      if (row?.revision && kept) {
        const drawn = { revision: row.revision, drawn_at: row.drawn_at, gzipped, etag };
        await connection.execute(storeSql(layer.id, z, x, y, drawn)).catch((e) => {
          notStored = true;
          warnOnce(
            "store",
            `Could not store a tile in the tile cache; serving it uncached: ${reason(e)}`,
          );
        });
      }
      failed = notStored;
      return { gzipped, etag };
    } finally {
      client.release(failed);
    }
  }

  return {
    async tile(layer, z, x, y, ifNoneMatch, acceptEncoding, rowFilter) {
      // A row rule (D-084): live only, never the tile cache, whose tiles are
      // shared by every caller. Access never allows a rule on a published
      // layer, whose file is read whole (D-043); refuse it all the same.
      if (rowFilter) {
        if (layer.mode === "published") return undefined;
        return live.tile(layer, z, x, y, ifNoneMatch, acceptEncoding, rowFilter);
      }
      // Mode 3: the current build, from the catalog; no database round trip (D-079).
      if (layer.mode === "published") {
        return published?.(layer, z, x, y, ifNoneMatch, acceptEncoding);
      }
      if (layer.mode !== "cached") return live.tile(layer, z, x, y, ifNoneMatch);
      const tags = ifNoneMatchTags(ifNoneMatch);

      let found:
        | {
            mode: string;
            etag: string | null;
            fresh: boolean;
            matched: boolean;
            gzipped: Buffer | null;
          }
        | undefined;
      try {
        const result = await db.execute<NonNullable<typeof found>>(
          lookupSql(layer.id, z, x, y, tags),
        );
        found = result.rows[0];
        if (!found) return undefined; // Deleted since the catalog last loaded.
      } catch (e) {
        if (sqlState(e) === QUERY_CANCELED || noTurn(e)) throw e;
        warnOnce("lookup", `Could not read the tile cache; serving tiles live: ${reason(e)}`);
        return live.tile(layer, z, x, y, ifNoneMatch);
      }

      // The catalog lagged behind a switch to live: render, store nothing.
      if (found.mode !== "cached") return live.tile(layer, z, x, y, ifNoneMatch);

      if (found.etag !== null && found.fresh) {
        const etag = found.etag;
        if (found.matched)
          return { etag, bytes: new Uint8Array(0), notModified: true, cache: "hit" };
        return answer(toBytes(found.gzipped), etag, acceptEncoding, "hit");
      }

      const cache: TileCacheStatus = found.etag === null ? "miss" : "stale";
      const { gzipped, etag } = await renderAndStore(layer, z, x, y);
      if (matchesIfNoneMatch(tags, etag)) {
        return { etag, bytes: new Uint8Array(0), notModified: true, cache };
      }
      return answer(gzipped, etag, acceptEncoding, cache);
    },
  };
}
