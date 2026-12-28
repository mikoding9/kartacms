/**
 * Live tile engine, mode 1 of docs/architecture/04-tile-request-flow.md: one
 * SQL statement per tile, `ST_AsMVT` straight off the registered table or view.
 *
 * Shape of the statement (see `liveTileSql`):
 *
 * - `tile`: the tile envelope in Web Mercator, and the same envelope grown by
 *   the buffer (`margin`) and clamped to the Web Mercator square. Computed once
 *   per statement, never per row. Clamping keeps longitudes inside ±180°, where
 *   PROJ would otherwise wrap them to the far side of the world, and keeps
 *   latitudes inside ±85.0511°.
 * - `geo` (layers not in EPSG:3857): that clamped box in EPSG:4326. Mercator
 *   maps lon/lat rectangles to rectangles, so the four corners give it exactly.
 * - `src` (layers in any other SRID, zoom ≥ 1): the box of the tile region in
 *   the layer's own SRID. The 4326 rectangle is densified first, because its
 *   straight edges (meridians and parallels) become curves in, say, a Lambert
 *   azimuthal projection, and the box of the four corners would miss their
 *   bulge. For a region without a singular point of the projection, the box of
 *   its densified outline is the box of the region. At zoom 0 the tile is the
 *   whole world: there is nothing to filter, and the world's outline is no
 *   guide to its box in an azimuthal projection (for EPSG:3035 the outline's
 *   box misses most of the Americas), so the filter is left out.
 * - `features`: rows whose geometry overlaps the box in the table's own SRID
 *   (`geom && box`), so a GiST index on the column serves the query and the
 *   column itself is never transformed in the WHERE clause. Each geometry is
 *   clipped before it is transformed to 3857, which bounds the work on large
 *   polygons and keeps every vertex inside Web Mercator's latitude range: data
 *   reaching ±90° (Antarctica) never meets the projection's singularity at the
 *   poles. For other SRIDs it is clipped to the source box first (cheap, and
 *   it leaves few vertices to transform), then to the 4326 box for the
 *   latitude limit. Clipping happens at the buffered edge, outside the tile, so
 *   the cut edges never show.
 * - The final `ST_AsMVT`, named after the layer slug, with the primary key as
 *   feature id when it is an integer type.
 *
 * Known limit: a tile that contains a singular point of the layer's
 * projection (the antipode of a Lambert azimuthal centre, say) may miss
 * features near that point; transforming the tile outline into a projection
 * whose domain does not cover it fails the tile. Neither happens for data in
 * the projection's area of use.
 *
 * Properties: every registered attribute, by name. `ST_AsMVT` writes smallint,
 * integer and bigint as integers; real and double precision as floats; boolean
 * as booleans; text and varchar as strings; anything else through the type's
 * text output (numeric '12.50', date '2024-05-01', timestamptz in the
 * session's TimeZone and DateStyle, uuid, text[] '{a,b}'). json and jsonb are
 * cast to text here: `ST_AsMVT` would otherwise spread a jsonb object's top-level keys
 * into separate properties (dropping nested values), which can collide with real columns and loses the
 * column name.
 *
 * Zoom ranges are the route's business, and the statement runs under the
 * pool's per-connection statement_timeout.
 */
import { type SQL, sql } from "drizzle-orm";
import type { CachedLayer } from "../catalog/cache.js";
import type { Db } from "../db/client.js";
import { compileRowRule } from "../permissions/compile.js";
import type { TileEngine } from "./types.js";

export interface LiveTileOptions {
  /** Tile extent in MVT units. Default 4096. */
  extent?: number;
  /** Buffer around the tile in MVT units. Default 64. */
  buffer?: number;
}

/** Half the side of the Web Mercator square, in metres. */
const WORLD = 20037508.342789244;
/** Segments along the longer side of the tile when densifying its outline. */
const SEGMENTS = 32;
/** Name of the geometry column handed to ST_AsMVT; never a property. */
const GEOM = "__karta_mvt_geom";
const INTEGER_TYPES = new Set(["smallint", "integer", "bigint"]);
const JSON_TYPES = new Set(["json", "jsonb"]);

/** The primary key, when it can be the MVT feature id (an integer type). */
export function featureIdColumn(layer: CachedLayer): string | undefined {
  const pk = layer.primaryKey;
  if (!pk) return undefined;
  const attr = layer.attributes.find((a) => a.name === pk);
  return attr && INTEGER_TYPES.has(attr.type) ? pk : undefined;
}

/**
 * The single SQL statement that renders one tile; exported so tests can
 * EXPLAIN it. `rowFilter` is a compiled row rule on the alias `t`
 * (src/permissions/compile.ts), ANDed into the filter (D-084).
 */
export function liveTileSql(
  layer: CachedLayer,
  z: number,
  x: number,
  y: number,
  options: LiveTileOptions = {},
  rowFilter?: SQL | undefined,
): SQL {
  const extent = options.extent ?? 4096;
  const buffer = options.buffer ?? 64;
  const { sourceSchema, sourceTable, geometryColumn, srid } = layer;
  if (!sourceSchema || !sourceTable || !geometryColumn || !srid) {
    throw new Error(`Layer ${layer.slug} has no source table to render live.`);
  }

  const table = sql`${sql.identifier(sourceSchema)}.${sql.identifier(sourceTable)}`;
  const geom = sql`t.${sql.identifier(geometryColumn)}`;
  const sridParam = sql`${srid}::integer`;

  let ctes: SQL;
  let from: SQL;
  let filter: SQL | undefined;
  let clipped: SQL;
  if (srid === 3857) {
    ctes = sql``;
    from = sql`${table} t, tile`;
    filter = sql`${geom} && tile.clip`;
    clipped = geom; // ST_AsMVTGeom clips it.
  } else if (srid === 4326) {
    ctes = sql`, geo as (select ST_Transform(clip, 4326) as box from tile)`;
    from = sql`${table} t, tile, geo`;
    filter = sql`${geom} && geo.box`;
    clipped = sql`ST_Transform(ST_ClipByBox2D(${geom}, geo.box::box2d), 3857)`;
  } else if (z === 0) {
    ctes = sql`, geo as (select ST_Transform(clip, 4326) as box from tile)`;
    from = sql`${table} t, tile, geo`;
    filter = undefined;
    clipped = sql`ST_Transform(ST_ClipByBox2D(ST_Transform(${geom}, 4326), geo.box::box2d), 3857)`;
  } else {
    ctes = sql`, geo as (select ST_Transform(clip, 4326) as box from tile),
      src as (
        select ST_Envelope(ST_Transform(
          ST_Segmentize(geo.box, greatest(ST_XMax(geo.box) - ST_XMin(geo.box), ST_YMax(geo.box) - ST_YMin(geo.box)) / ${SEGMENTS}::float8),
          ${sridParam})) as box
        from geo
      )`;
    from = sql`${table} t, tile, geo, src`;
    filter = sql`${geom} && src.box`;
    clipped = sql`ST_Transform(ST_ClipByBox2D(ST_Transform(ST_ClipByBox2D(${geom}, src.box::box2d), 4326), geo.box::box2d), 3857)`;
  }

  const properties = layer.attributes.map((a) => {
    const column = sql`t.${sql.identifier(a.name)}`;
    return JSON_TYPES.has(a.type)
      ? sql`${column}::text as ${sql.identifier(a.name)}`
      : sql`${column}`;
  });
  const idColumn = featureIdColumn(layer);
  const where = [filter, rowFilter].filter((f): f is SQL => f !== undefined);

  // No "geometry is not null" at the end: PostgreSQL folds `features` into the outer query and
  // would clip and transform every row twice, once for the condition. ST_AsMVT skips the nulls.
  return sql`
    with tile as (
      select ST_TileEnvelope(${z}::integer, ${x}::integer, ${y}::integer) as env,
        ST_MakeEnvelope(
          greatest(ST_XMin(m), ${-WORLD}::float8), greatest(ST_YMin(m), ${-WORLD}::float8),
          least(ST_XMax(m), ${WORLD}::float8), least(ST_YMax(m), ${WORLD}::float8), 3857) as clip
      from ST_TileEnvelope(${z}::integer, ${x}::integer, ${y}::integer, margin => ${buffer / extent}::float8) as m
    )${ctes},
    features as (
      select ST_AsMVTGeom(${clipped}, tile.env, ${extent}::integer, ${buffer}::integer, true) as ${sql.identifier(GEOM)}
        ${properties.length ? sql`, ${sql.join(properties, sql`, `)}` : sql``}
      from ${from}
      ${where.length ? sql`where ${sql.join(where, sql` and `)}` : sql``}
    )
    select coalesce(ST_AsMVT(features.*, ${layer.slug}::text, ${extent}::integer, ${GEOM}::text${
      idColumn ? sql`, ${idColumn}::text` : sql``
    }), ''::bytea) as tile
    from features
  `;
}

export function createLiveTileEngine(db: Db, options: LiveTileOptions = {}): TileEngine {
  return {
    async render(layer, z, x, y, rowFilter) {
      const filter = rowFilter ? compileRowRule(rowFilter, layer) : undefined;
      const result = await db.execute<{ tile: Buffer | null }>(
        liveTileSql(layer, z, x, y, options, filter),
      );
      const tile = result.rows[0]?.tile;
      if (!tile || tile.length === 0) return new Uint8Array(0);
      return new Uint8Array(tile.buffer, tile.byteOffset, tile.byteLength);
    },
  };
}
