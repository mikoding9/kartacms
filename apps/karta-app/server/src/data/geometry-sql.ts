/**
 * The SQL of the tests against a layer's geometry: a request's bbox and the
 * geometries of its filter (D-162).
 *
 * - The literal is brought to the table's own SRID (`geom && literal`), so its
 *   GiST index serves the test. It is a scalar subquery, built once per
 *   statement, not per row.
 * - A projection is only right in and near its CRS's area of use: a UTM zone
 *   folds the whole world onto a sliver, or fails. So a literal in degrees is
 *   cut to that area, widened, before it is transformed to a projected CRS.
 */
import { type SQL, sql } from "drizzle-orm";
import type { FilterGeometry } from "../filters/types.js";
import type { ParsedCrs } from "./crs.js";
import { ParamError } from "./params.js";

/** The geometry column as SQL, and its SRID. */
export interface GeometryColumn {
  geom: SQL;
  srid: number;
}

export type Box = [number, number, number, number];

/** Segments along the longer side of a literal when densifying it for another SRID. */
const SEGMENTS = 32;
/** Web Mercator's latitude limit, in degrees. */
const MERCATOR_LAT = 85.0511287798066;
/**
 * Degrees added on each side of a CRS's area of use. A narrow one is widened a
 * lot: a whole country is often kept in one UTM zone, 6 degrees wide, and the
 * projection holds that far. A wide one is already near where it folds.
 */
const NARROW_MARGIN = 60;
const WIDE_MARGIN = 20;
/** An area of use up to this many degrees wide is narrow. */
const NARROW_WIDTH = 90;

/** Coordinates in degrees; `latLon` marks the EPSG geographic systems. */
const inDegrees = (crs: ParsedCrs) => crs.srid === 4326 || crs.latLon;
const isWorld = (srid: number) => srid === 4326 || srid === 3857;
const clamp = (v: number, m: number) => Math.min(Math.max(v, -m), m);
/** The poles are not in Web Mercator: literals are cut at its limit. */
const latitudeLimit = (crs: ParsedCrs, to: number) =>
  inDegrees(crs) ? (to === 3857 ? MERCATOR_LAT : 90) : Number.POSITIVE_INFINITY;

/** The bbox condition; two boxes across the antimeridian. */
export function bboxSql(column: GeometryColumn, bbox: { box: Box; crs: ParsedCrs }): SQL {
  const { crs } = bbox;
  let [x1, y1, x2, y2] = bbox.box;
  if (crs.latLon) [x1, y1, x2, y2] = [y1, x1, y2, x2];
  if (![x1, y1, x2, y2].every(Number.isFinite)) throw new ParamError("bbox must be four numbers.");
  if (y1 > y2) throw new ParamError("bbox: the south edge is north of the north edge.");
  let boxes: Box[];
  if (x1 <= x2) boxes = [[x1, y1, x2, y2]];
  else if (inDegrees(crs)) {
    boxes = [
      [x1, y1, 180, y2],
      [-180, y1, x2, y2],
    ];
  } else throw new ParamError("bbox: the west edge is east of the east edge.");
  const parts = boxes.map((box) => {
    let [w, s, e, n] = box;
    if (inDegrees(crs)) {
      const lat = latitudeLimit(crs, column.srid);
      [w, e] = [clamp(w, 180), clamp(e, 180)];
      [s, n] = [clamp(s, lat), clamp(n, lat)];
    }
    const envelope = sql`ST_MakeEnvelope(${w}::float8, ${s}::float8, ${e}::float8, ${n}::float8, ${crs.srid}::integer)`;
    return meets(column, literalSql(envelope, [w, s, e, n], crs, column.srid, { rectangle: true }));
  });
  return parts.length === 1 ? (parts[0] as SQL) : sql`(${sql.join(parts, sql` or `)})`;
}

/** The layer's geometry meets this one, given in `crs`, in that CRS's axis order. */
export function geometryMeetsSql(
  column: GeometryColumn,
  geometry: FilterGeometry,
  crs: ParsedCrs,
): SQL {
  const maxLat = latitudeLimit(crs, column.srid);
  const extent: Box = [Infinity, Infinity, -Infinity, -Infinity];
  const position = ([a = 0, b = 0]: number[]): number[] => {
    const x = crs.latLon ? b : a;
    const y = clamp(crs.latLon ? a : b, maxLat);
    extent[0] = Math.min(extent[0], x);
    extent[1] = Math.min(extent[1], y);
    extent[2] = Math.max(extent[2], x);
    extent[3] = Math.max(extent[3], y);
    return [x, y];
  };
  const geojson = JSON.stringify(mapPositions(geometry, position));
  const literal = sql`ST_SetSRID(ST_GeomFromGeoJSON(${geojson}::text), ${crs.srid}::integer)`;
  const collection = geometry.type === "GeometryCollection";
  return meets(column, literalSql(literal, extent, crs, column.srid, { collection }));
}

function meets({ geom }: GeometryColumn, literal: SQL): SQL {
  const once = sql`(select ${literal})`;
  return sql`(${geom} && ${once} and ST_Intersects(${geom}, ${once}))`;
}

/** The literal in the table's SRID. */
function literalSql(
  literal: SQL,
  [x1, y1, x2, y2]: Box,
  from: ParsedCrs,
  to: number,
  { collection = false, rectangle = false }: { collection?: boolean; rectangle?: boolean },
): SQL {
  if (from.srid === to) return literal;
  const throughDegrees = inDegrees(from) || from.srid === 3857;
  // A rectangle stays one between degrees and Web Mercator.
  if (throughDegrees && isWorld(to) && rectangle) {
    return sql`ST_Transform(${literal}, ${to}::integer)`;
  }
  // Other straight edges curve, so they are densified first.
  const side = Math.max(x2 - x1, y2 - y1) / SEGMENTS;
  const outline = side > 0 ? sql`ST_Segmentize(${literal}, ${side}::float8)` : literal;
  if (throughDegrees && isWorld(to)) return sql`ST_Transform(${outline}, ${to}::integer)`;
  if (throughDegrees) {
    const degrees =
      from.srid === 4326 ? literal : sql`ST_Transform(${rectangle ? literal : outline}, 4326)`;
    return projectedSql(degrees, to, collection);
  }
  return sql`ST_Transform(${outline}, ${to}::integer)`;
}

/**
 * A WGS84 literal in another CRS: cut to the CRS's area of use, densified by
 * the size of what is left, transformed and made valid (around a pole, the
 * world's outline runs over itself). Nothing left is an empty geometry, not
 * null, so NOT still holds.
 *
 * The planner takes a set-returning function for 1,000 rows, and the cost of
 * that many transforms makes it compile the statement (JIT, about 100 ms). So
 * only a collection, which ST_Intersection cannot take whole, is dumped.
 */
function projectedSql(literal: SQL, to: number, collection: boolean): SQL {
  const parts = collection
    ? sql`select ST_MakeValid(d.geom) as geom from ST_Dump(${literal}) as d`
    : sql`select ST_MakeValid(${literal}) as geom`;
  return sql`(
    select coalesce(
      ST_Collect(ST_MakeValid(ST_Transform(
        case when side > 0 then ST_Segmentize(piece, side) else piece end, ${to}::integer))),
      ST_SetSRID('GEOMETRYCOLLECTION EMPTY'::geometry, ${to}::integer))
    from (
      select piece, greatest(ST_XMax(piece) - ST_XMin(piece), ST_YMax(piece) - ST_YMin(piece))
        / ${SEGMENTS}::float8 as side
      from (
        select case when area.geom is null then part.geom
          else ST_Intersection(part.geom, area.geom) end as piece
        from (${parts}) as part
        left join (${areaSql(to)}) as area on true
      ) as pieces
    ) as sized
  )`;
}

/**
 * The area of use of an EPSG system, widened: rows of boxes in WGS84, two or
 * more when it crosses the antimeridian. No rows, so no cutting, when PostGIS
 * does not know it, and for geographic systems, which hold the whole world.
 */
function areaSql(srid: number): SQL {
  return sql`
    select ST_MakeEnvelope(greatest(w + turn, -180), s, least(e + turn, 180), n, 4326) as geom
    from (
      select case when e - w >= 360 then -180 else w end as w, s,
        case when e - w >= 360 then 180 else e end as e, n
      from (
        select west - margin as w, greatest(south - margin, -90) as s,
          east + margin as e, least(north + margin, 90) as n
        from (
          select west, south, east, north,
            case when east - west <= ${NARROW_WIDTH}::float8 then ${NARROW_MARGIN}::float8
              else ${WIDE_MARGIN}::float8 end as margin
          from (
            select ST_X(point_sw) as west, ST_Y(point_sw) as south, ST_Y(point_ne) as north,
              ST_X(point_ne)
                + case when ST_X(point_sw) > ST_X(point_ne) then 360 else 0 end as east
            from postgis_srs('EPSG', ${String(srid)}::text)
            where point_sw is not null and point_ne is not null
              and proj4text not like '+proj=longlat%'
            limit 1
          ) as known
        ) as area_of_use
      ) as widened
    ) as bounded, (values (-360::float8), (0), (360)) as turns (turn)
    where w + turn < 180 and e + turn > -180`;
}

function mapPositions(geometry: FilterGeometry, f: (p: number[]) => number[]): FilterGeometry {
  switch (geometry.type) {
    case "Point":
      return { type: geometry.type, coordinates: f(geometry.coordinates) };
    case "MultiPoint":
    case "LineString":
      return { type: geometry.type, coordinates: geometry.coordinates.map(f) };
    case "MultiLineString":
    case "Polygon":
      return { type: geometry.type, coordinates: geometry.coordinates.map((l) => l.map(f)) };
    case "MultiPolygon":
      return {
        type: geometry.type,
        coordinates: geometry.coordinates.map((p) => p.map((r) => r.map(f))),
      };
    case "GeometryCollection":
      return {
        type: geometry.type,
        geometries: geometry.geometries.map((g) => mapPositions(g, f)),
      };
  }
}
