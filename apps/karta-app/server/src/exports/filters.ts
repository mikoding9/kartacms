/**
 * An export's own filters as one row rule (D-098): the area becomes an
 * `intersects` condition, the Data tab's filters become `eq` and `contains`
 * conditions, all combined with `all`. The rule is then checked against the
 * layer's attributes with `validateRowRule`, like a role's rule.
 */
import {
  attributeKind,
  type RowRule,
  type RowRuleError,
  validateRowRule,
} from "@karta/job-types/row-rule";
import type { LayerAttribute } from "../db/schema.js";

export type Bbox = [west: number, south: number, east: number, north: number];

export interface ExportFilterInput {
  /** In WGS84 longitude and latitude. A box whose west is east of its east crosses the antimeridian. */
  area?: { bbox: Bbox } | undefined;
  filters?:
    | { attribute: string; op: "eq" | "contains"; value: string | number | boolean }[]
    | undefined;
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
 * A filter value as the rule language wants it for the attribute's kind: the
 * Data tab sends text, so numbers and booleans given as text are converted.
 * What still does not fit is left for `validateRowRule` to report.
 */
function ruleValue(attr: LayerAttribute | undefined, value: string | number | boolean) {
  if (!attr || typeof value !== "string") return value;
  const kind = attributeKind(attr.type);
  const text = value.trim();
  if (kind === "number" && text !== "" && Number.isFinite(Number(text))) return Number(text);
  if (kind === "boolean" && (text === "true" || text === "false")) return text === "true";
  if (kind === "date" || kind === "timestamp" || kind === "timestamptz" || kind === "uuid") {
    return text;
  }
  return value;
}

/**
 * The export's filters as one rule checked against the layer, or null when
 * there are none. Throws `ExportFilterError`.
 */
export function exportFilterRule(
  layer: { attributes: readonly LayerAttribute[]; geometryColumn: string | null },
  input: ExportFilterInput,
): RowRule | null {
  const parts: RowRule[] = [];
  if (input.area) parts.push(bboxRule(input.area.bbox));
  for (const f of input.filters ?? []) {
    const attr =
      f.attribute === layer.geometryColumn
        ? undefined
        : layer.attributes.find((a) => a.name === f.attribute);
    if (f.op === "contains") {
      parts.push({ attr: f.attribute, op: "contains", value: String(f.value) });
    } else {
      parts.push({ attr: f.attribute, op: "eq", value: ruleValue(attr, f.value) });
    }
  }
  const [first, ...rest] = parts;
  if (!first) return null;
  const rule: RowRule = { all: [first, ...rest] };
  const attributes = layer.attributes.filter((a) => a.name !== layer.geometryColumn);
  const check = validateRowRule(rule, attributes);
  if (!check.ok) throw new ExportFilterError("The filters do not fit this layer.", check.errors);
  return check.rule;
}
