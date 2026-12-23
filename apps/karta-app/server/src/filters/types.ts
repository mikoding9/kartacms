/**
 * What a request may filter by (D-162): the row-rule language plus operators
 * only a request may use. Stored row rules stay `RowRule`; this type never
 * reaches the database or a job.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import type { ParsedCrs } from "../data/crs.js";

/** `cql2-text` and `cql2-json` everywhere; `rule` on the item API only (D-163). */
export type FilterLang = "cql2-text" | "cql2-json" | "rule";

/** Limits on one request filter; conditions, vertices and values are the row rules' own. */
export const FILTER_MAX_DEPTH = 32;

/** A constant; a number may be its text, so a bigint keeps every digit. */
export type FilterValue = string | number | boolean;

export type FilterGeometry =
  | { type: "Point"; coordinates: number[] }
  | { type: "MultiPoint" | "LineString"; coordinates: number[][] }
  | { type: "MultiLineString" | "Polygon"; coordinates: number[][][] }
  | { type: "MultiPolygon"; coordinates: number[][][][] }
  | { type: "GeometryCollection"; geometries: FilterGeometry[] };

export type FilterNode =
  | RowRule
  | { all: FilterNode[] }
  | { any: FilterNode[] }
  | { not: FilterNode }
  /** TRUE or FALSE. */
  | { op: "constant"; value: boolean }
  /** Any comparison CQL2 allows, ordered text included. */
  | {
      op: "compare";
      attr: string;
      operator: "eq" | "ne" | "lt" | "le" | "gt" | "ge";
      value: FilterValue;
    }
  /** `%`, `_` and backslash as in SQL; case-sensitive. */
  | { op: "like"; attr: string; pattern: string }
  /** The layer's geometry is null. */
  | { op: "geometry_is_null" }
  /** The layer's geometry meets this one, given in `crs`, in that CRS's axis order. */
  | { op: "meets"; geometry: FilterGeometry; crs: ParsedCrs }
  /** The same for a box; west may be east of east in degrees. */
  | { op: "meets_box"; box: [number, number, number, number]; crs: ParsedCrs };
