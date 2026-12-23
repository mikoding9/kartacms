/**
 * An export's own filters as one row rule (D-098, D-163): the area becomes an
 * `intersects` condition, combined with the Data tab's rule by `all`. The
 * caller's rule is checked against the layer's attributes with
 * `validateRowRule`, like a role's rule.
 */
import { type RowRule, type RowRuleError, validateRowRule } from "@karta/job-types/row-rule";
import type { LayerAttribute } from "../db/schema.js";
import { constantProblem } from "../filters/rule.js";

export type Bbox = [west: number, south: number, east: number, north: number];

export interface ExportFilterInput {
  /** In WGS84 longitude and latitude. A box whose west is east of its east crosses the antimeridian. */
  area?: { bbox: Bbox } | undefined;
  /** A row rule, not checked yet. */
  filter?: unknown;
}

/** A request whose filters do not fit the layer: 400 invalid_filters. */
export class ExportFilterError extends Error {
  constructor(
    message: string,
    readonly errors: RowRuleError[] = [],
  ) {
    super(message);
  }
}

type Position = [number, number];
type Ring = [Position, Position, Position, Position, ...Position[]];

function ring(w: number, s: number, e: number, n: number): Ring {
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
    [w, s],
  ];
}

/** The bbox as a polygon: a MultiPolygon of two boxes when it crosses the antimeridian. */
export function bboxRule([w, s, e, n]: Bbox): RowRule {
  const inRange =
    [w, s, e, n].every(Number.isFinite) &&
    w >= -180 &&
    w <= 180 &&
    e >= -180 &&
    e <= 180 &&
    s >= -90 &&
    n <= 90;
  if (!inRange || s >= n || w === e) {
    throw new ExportFilterError(
      "area.bbox must be [west, south, east, north] in WGS84, with south below north.",
    );
  }
  if (w < e)
    return { op: "intersects", geometry: { type: "Polygon", coordinates: [ring(w, s, e, n)] } };
  return {
    op: "intersects",
    geometry: {
      type: "MultiPolygon",
      coordinates: [[ring(w, s, 180, n)], [ring(-180, s, e, n)]],
    },
  };
}

/**
 * The export's filters as one rule checked against the layer, or null when
 * there are none. Throws `ExportFilterError`.
 */
export function exportFilterRule(
  layer: { attributes: readonly LayerAttribute[]; geometryColumn: string | null },
  input: ExportFilterInput,
): RowRule | null {
  const area = input.area ? bboxRule(input.area.bbox) : null;
  if (input.filter === undefined || input.filter === null) return area;
  const attributes = layer.attributes.filter((a) => a.name !== layer.geometryColumn);
  // On its own first, so the paths are the caller's.
  const check = validateRowRule(input.filter, attributes);
  if (!check.ok) throw new ExportFilterError("The filters do not fit this layer.", check.errors);
  const { rule } = check;
  const problem = constantProblem(rule, attributes);
  if (problem) throw new ExportFilterError("The filters do not fit this layer.", [problem]);
  if (!area) return rule;
  // Beside an `all`'s own conditions, not around them: no deeper than it was.
  const both = validateRowRule({ all: [area, ...("all" in rule ? rule.all : [rule])] }, attributes);
  if (!both.ok) {
    throw new ExportFilterError(
      "The filters and the area together are over the limits of one rule: use fewer conditions or less nesting.",
    );
  }
  return both.rule;
}
