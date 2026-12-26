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
 * A miss (no tile) or a stale tile (older than the maximum age) is rendered
 * and stored in one more statement (`renderAndStoreSql`), which reads the
 * revision from `karta.layers` again and writes the tile under it, unless the
 * layer is no longer what the catalog said when the tile was drawn: its data was
 * replaced or its attributes changed. Such a tile is served once, never kept. Two
 * concurrent misses both render; the last write wins (D-074). Empty tiles are
 * stored as zero bytes, except outside the layer's extent: there are millions of
 * those, and each is quick to draw (D-223). An extent that is out of date costs
 * nothing but that, as a tile with anything in it is always stored. The ETag is computed in SQL exactly as `tileEtag`
 * computes it in JavaScript, so a tile keeps its ETag across the cache.
 *
 * `karta.tile_cache` is unlogged and not in src/db/schema.ts (drizzle-kit
 * cannot declare it), so it is reached only through raw SQL here and in the
 * worker's purge (D-075, D-076).
 */
import { type SQL, sql } from "drizzle-orm";
import type { CachedLayer } from "../catalog/cache.js";
import type { Db } from "../db/client.js";
import { noTurn } from "../net/overload.js";
import { ifNoneMatchTags, matchesIfNoneMatch, tileEtag } from "./etag.js";
import { type LiveTileOptions, liveTileSql } from "./live.js";
import { type PmtilesReader, publishedTiles } from "./pmtiles.js";
import type { TileCacheStatus, TileEngine, TileService } from "./types.js";

/** SQLSTATE of a cancelled statement, which includes statement_timeout. */
const QUERY_CANCELED = "57014";
/**
 * SQLSTATEs that mean the tile could not be stored, not that it could not be
 * rendered: no grant, no cache table, a read-only connection, a full disk,
 * a lock conflict. Only these fall back to rendering alone; any other error is
 * the render's own and is thrown at once, not run twice.
 */
const STORE_FAILURES = new Set(["42501", "42P01", "25006", "53100", "40001", "40P01", "55P03"]);

/** The ETag of a bytea expression, the same string `tileEtag` gives (D-042). */
export function sqlTileEtag(bytes: SQL): SQL {
  return sql`('"' || rtrim(translate(encode(sha256(${bytes}), 'base64'), '+/', '-_'), '=') || '"')`;
}

/**
 * The lookup of a cached tile, one statement. No row: the layer is gone.
 * `tile` is null on a miss, a stale tile and an If-None-Match match, so bytes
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
      case when coalesce(${fresh}, false) and not coalesce(${matched}, false) then c.tile end as tile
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
 * Renders a tile and stores it under the layer's revision as read in the
 * same statement, only while the layer is still cached and still what was drawn.
 * Always returns the rendered tile and its ETag, stored or not.
 */
export function renderAndStoreSql(
  layer: CachedLayer,
  z: number,
  x: number,
  y: number,
  options: LiveTileOptions = {},
): SQL {
  return sql`
    with rendered as (${liveTileSql(layer, z, x, y, options)}),
    stored as (
      insert into karta.tile_cache (layer_id, revision, z, x, y, tile, etag)
      select l.id, l.revision, ${z}::smallint, ${x}::integer, ${y}::integer, r.tile,
        ${sqlTileEtag(sql`r.tile`)}
      from rendered r, karta.layers l
      where l.id = ${layer.id}::uuid and l.mode = 'cached' and ${stillDrawnSql(layer)}
        and (${touchesExtent(layer.extent, z, x, y)}::boolean or octet_length(r.tile) > 0)
      on conflict (layer_id, revision, z, x, y) do update
        set tile = excluded.tile, etag = excluded.etag, created_at = now()
      returning etag
    )
    select r.tile, coalesce((select etag from stored), ${sqlTileEtag(sql`r.tile`)}) as etag
    from rendered r
  `;
}

/** A pg bytea as a Uint8Array over the same memory; null and empty become empty. */
function toBytes(value: Buffer | null | undefined): Uint8Array {
  if (!value || value.length === 0) return new Uint8Array(0);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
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

  /** Renders and stores; if only storing fails, serves the rendered tile anyway. */
  async function renderAndStore(
    layer: CachedLayer,
    z: number,
    x: number,
    y: number,
  ): Promise<{ bytes: Uint8Array; etag: string }> {
    try {
      const result = await db.execute<{ tile: Buffer | null; etag: string }>(
        renderAndStoreSql(layer, z, x, y, options),
      );
      const row = result.rows[0];
      const bytes = toBytes(row?.tile);
      return { bytes, etag: row?.etag ?? tileEtag(bytes) };
    } catch (e) {
      // Anything but a failure to store (a timeout included) is the render's own.
      const state = sqlState(e);
      if (state === undefined || !STORE_FAILURES.has(state)) throw e;
      // Rendering alone still surfaces a render error, should one hide behind
      // the store failure (a dropped source table also answers 42P01).
      const bytes = await engine.render(layer, z, x, y);
      warnOnce(
        "store",
        `Could not store a tile in the tile cache; serving it uncached: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      return { bytes, etag: tileEtag(bytes) };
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
            tile: Buffer | null;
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
        warnOnce(
          "lookup",
          `Could not read the tile cache; serving tiles live: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
        return live.tile(layer, z, x, y, ifNoneMatch);
      }

      // The catalog lagged behind a switch to live: render, store nothing.
      if (found.mode !== "cached") return live.tile(layer, z, x, y, ifNoneMatch);

      if (found.etag !== null && found.fresh) {
        const etag = found.etag;
        if (found.matched)
          return { etag, bytes: new Uint8Array(0), notModified: true, cache: "hit" };
        return { etag, bytes: toBytes(found.tile), notModified: false, cache: "hit" };
      }

      const cache: TileCacheStatus = found.etag === null ? "miss" : "stale";
      const { bytes, etag } = await renderAndStore(layer, z, x, y);
      if (matchesIfNoneMatch(tags, etag)) {
        return { etag, bytes: new Uint8Array(0), notModified: true, cache };
      }
      return { etag, bytes, notModified: false, cache };
    },
  };
}
