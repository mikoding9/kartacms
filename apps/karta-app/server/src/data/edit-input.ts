/**
 * Checks of an edit's input that need no database (D-125): which attributes
 * a request may write, the GeoJSON geometry's shape and range, its family
 * against the column's, and how PostgreSQL's refusals are told to people.
 * PostgreSQL itself coerces and checks the values; PostGIS checks validity.
 */

import type { LayerAttribute } from "../db/schema.js";
import { ApiError } from "../errors.js";

/** A geometry's family; a GeometryCollection has none. */
export type GeometryFamily = "point" | "line" | "polygon";

const FAMILY: Record<string, GeometryFamily | null> = {
  Point: "point",
  MultiPoint: "point",
  LineString: "line",
  MultiLineString: "line",
  Polygon: "polygon",
  MultiPolygon: "polygon",
  GeometryCollection: null,
};

/** Nesting depth of `coordinates` per GeoJSON type: 0 is one position. */
const DEPTH: Record<string, number> = {
  Point: 0,
  MultiPoint: 1,
  LineString: 1,
  MultiLineString: 2,
  Polygon: 2,
  MultiPolygon: 3,
};

const PLURAL: Record<GeometryFamily, string> = {
  point: "points",
  line: "lines",
  polygon: "polygons",
};

/** Most nested geometries in a GeometryCollection, and most positions in one geometry. */
const MAX_PARTS = 10_000;
const MAX_POSITIONS = 1_000_000;

/** A 400 invalid_geometry with its reason. */
export function invalidGeometry(reason: string): ApiError {
  return new ApiError(400, "invalid_geometry", `The geometry is not valid: ${reason}`, { reason });
}

/** A GeoJSON geometry that passed the shape checks. */
export interface GeoJsonGeometry {
  type: string;
  coordinates?: unknown;
  geometries?: unknown;
}

/**
 * Checks a GeoJSON geometry's shape (type, nesting, numeric positions of 2
 * to 4 numbers) and that every position is in WGS84's range. Returns it, or
 * throws invalid_geometry. PostGIS parses it again and checks validity.
 */
export function checkGeoJson(value: unknown): GeoJsonGeometry {
  let positions = 0;
  const position = (p: unknown) => {
    if (!Array.isArray(p) || p.length < 2 || p.length > 4) {
      throw invalidGeometry("Each position must be [longitude, latitude], optionally with z.");
    }
    if (!p.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw invalidGeometry("Coordinates must be numbers.");
    }
    const [x, y] = p as number[];
    if ((x as number) < -180 || (x as number) > 180 || (y as number) < -90 || (y as number) > 90) {
      throw invalidGeometry(
        `The coordinate [${x}, ${y}] is outside longitude ±180 and latitude ±90 (WGS84).`,
      );
    }
    if (++positions > MAX_POSITIONS) throw invalidGeometry("The geometry has too many positions.");
  };
  const nested = (c: unknown, depth: number) => {
    if (depth === 0) return position(c);
    if (!Array.isArray(c))
      throw invalidGeometry("The coordinates are not nested as the type needs.");
    if (c.length === 0) throw invalidGeometry("The geometry has no coordinates.");
    for (const item of c) nested(item, depth - 1);
  };
  const walk = (g: unknown, top: boolean): GeoJsonGeometry => {
    if (g === null || typeof g !== "object" || Array.isArray(g)) {
      throw invalidGeometry("The geometry must be a GeoJSON geometry object.");
    }
    const { type, coordinates, geometries } = g as Record<string, unknown>;
    if (typeof type !== "string" || !(type in FAMILY)) {
      throw invalidGeometry(
        `"${String(type)}" is not a GeoJSON geometry type (Point, LineString, Polygon, their Multi forms or GeometryCollection).`,
      );
    }
    if (type === "GeometryCollection") {
      if (!top) throw invalidGeometry("A GeometryCollection cannot hold another one.");
      if (!Array.isArray(geometries) || geometries.length === 0) {
        throw invalidGeometry("The GeometryCollection has no geometries.");
      }
      if (geometries.length > MAX_PARTS) throw invalidGeometry("The geometry has too many parts.");
      for (const part of geometries) walk(part, false);
    } else {
      nested(coordinates, DEPTH[type] as number);
    }
    return g as GeoJsonGeometry;
  };
  return walk(value, true);
}

/** The column's geometry type as `geometry_columns` gives it, e.g. MULTIPOLYGON, POINTM, GEOMETRY. */
export interface GeometryColumn {
  type: string;
  /** 2, 3 or 4. */
  dims: number;
}

/** What the SQL must do to a checked geometry to fit the column. */
export interface GeometryFit {
  /** Wrap in ST_Multi. */
  multi: boolean;
  /** Take the one part of a Multi geometry. */
  single: boolean;
  /** Force to these dimensions. */
  dims: "2d" | "3dz" | "3dm" | "4d";
}

/** The base type of a column type text: POINTM → POINT. No base type ends in M. */
function baseType(type: string): string {
  const t = type.trim().toUpperCase();
  return t.endsWith("M") ? t.slice(0, -1) : t;
}

/**
 * Whether the geometry fits the column (D-125): the family must match (a
 * `GEOMETRY` column takes any), a single geometry is made Multi for a Multi
 * column, and a Multi geometry of one part is taken apart for a single one.
 * Throws invalid_geometry with the reason otherwise.
 */
export function fitGeometry(g: GeoJsonGeometry, column: GeometryColumn): GeometryFit {
  const upper = column.type.trim().toUpperCase();
  const hasM = upper.endsWith("M") || column.dims === 4;
  const hasZ = column.dims === 4 || (column.dims === 3 && !hasM);
  const dims: GeometryFit["dims"] = hasZ && hasM ? "4d" : hasZ ? "3dz" : hasM ? "3dm" : "2d";
  const base = baseType(upper);
  const fit = { multi: false, single: false, dims };
  if (base === "GEOMETRY" || base === "") return fit;
  const family = FAMILY[g.type] ?? null;
  if (base === "GEOMETRYCOLLECTION") {
    if (g.type === "GeometryCollection") return fit;
    throw invalidGeometry(`This layer holds geometry collections; the geometry is a ${g.type}.`);
  }
  const multiColumn = base.startsWith("MULTI");
  const columnFamily: GeometryFamily | undefined = base.endsWith("POINT")
    ? "point"
    : base.endsWith("LINESTRING")
      ? "line"
      : base.endsWith("POLYGON")
        ? "polygon"
        : undefined;
  if (!columnFamily) return fit;
  if (family !== columnFamily) {
    throw invalidGeometry(`This layer holds ${PLURAL[columnFamily]}; the geometry is a ${g.type}.`);
  }
  const multiInput = g.type.startsWith("Multi");
  if (multiColumn && !multiInput) return { ...fit, multi: true };
  if (!multiColumn && multiInput) {
    const parts = Array.isArray(g.coordinates) ? g.coordinates.length : 0;
    if (parts !== 1) {
      throw invalidGeometry(
        `This layer holds single ${PLURAL[columnFamily]}; the geometry is a ${g.type} of ${parts} parts.`,
      );
    }
    return { ...fit, single: true };
  }
  return fit;
}

/**
 * Checks the attribute names of an edit: each must be a registered attribute
 * that is neither the geometry column nor the feature id column. Throws
 * invalid_body otherwise. Values are PostgreSQL's to check.
 */
export function checkProperties(
  properties: Record<string, unknown>,
  layer: { attributes: readonly LayerAttribute[]; geometryColumn: string | null },
  idColumn: string,
): void {
  for (const name of Object.keys(properties)) {
    if (name === idColumn || name === layer.geometryColumn) {
      throw new ApiError(400, "invalid_body", `${name} cannot be changed.`);
    }
    if (!layer.attributes.some((a) => a.name === name)) {
      throw new ApiError(
        400,
        "invalid_body",
        `The layer has no field “${name}”. Its fields may have changed: reload the page.`,
      );
    }
  }
}

/** What a value of this PostgreSQL type must be, for a message: "an integer". */
export function typePhrase(type: string): string {
  const t = type.trim().toLowerCase();
  if (t.endsWith("[]")) return "a list";
  if (["smallint", "integer", "bigint", "int", "int2", "int4", "int8"].includes(t)) {
    return "an integer";
  }
  if (/^(numeric|decimal|real|double precision|float[48]?)\b/.test(t)) return "a number";
  if (t === "boolean" || t === "bool") return "true or false";
  if (t === "date") return "a date, such as 2024-05-01";
  if (t.startsWith("timestamp")) return "a date and time, such as 2024-05-01T12:00:00Z";
  if (t.startsWith("time")) return "a time, such as 12:30:00";
  if (t === "uuid") return "a UUID";
  if (t === "json" || t === "jsonb") return "JSON";
  if (t.startsWith("interval")) return "an interval, such as 2 days";
  return `a value of type ${type}`;
}

/** The longest text a `character varying(n)` or `character(n)` takes; undefined for others. */
export function maxLength(type: string): number | undefined {
  const m = /^(?:character varying|varchar|character|char)\((\d+)\)$/i.exec(type.trim());
  return m?.[1] ? Number(m[1]) : undefined;
}

/**
 * The 400 invalid_value for a value PostgreSQL refused for this attribute,
 * by SQLSTATE: too long (22001), out of range (22003), or not of the type.
 */
export function invalidValue(attr: LayerAttribute, sqlState: string | undefined): ApiError {
  let message: string;
  const max = maxLength(attr.type);
  if (sqlState === "22001" && max !== undefined) {
    message = `${attr.name} must be at most ${max} characters.`;
  } else if (sqlState === "22003" || sqlState === "22008") {
    message = `${attr.name} is out of range: it must be ${typePhrase(attr.type)} that ${attr.type} can hold.`;
  } else {
    message = `${attr.name} must be ${typePhrase(attr.type)}.`;
  }
  return new ApiError(400, "invalid_value", message, { attribute: attr.name });
}

/** Parses `If-Match`: one etag, quoted or not, weak or not; undefined when absent or empty. */
export function parseIfMatch(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  let text = header.trim();
  if (text.startsWith("W/")) text = text.slice(2);
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
  return text === "" ? undefined : text;
}
