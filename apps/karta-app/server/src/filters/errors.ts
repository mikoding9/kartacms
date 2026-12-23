/**
 * Geometries only PostGIS can judge (D-162): a position outside the projection
 * of the layer's CRS, or a shape GEOS refuses. The statement fails for them, and
 * that is the request's fault, not the server's.
 */

import { ParamError } from "../data/params.js";
import type { FilterNode } from "./types.js";

function hasGeometry(node: FilterNode): boolean {
  if ("all" in node) return node.all.some(hasGeometry);
  if ("any" in node) return node.any.some(hasGeometry);
  if ("not" in node) return hasGeometry(node.not);
  return node.op === "meets" || node.op === "meets_box" || node.op === "intersects";
}

/**
 * The error to throw for one a query failed with: a `ParamError` when PostGIS
 * refused a geometry and the request's bbox or filters hold one, else the same error.
 */
export function filterQueryError(
  error: unknown,
  { filters, bbox }: { filters: readonly FilterNode[]; bbox?: unknown },
): unknown {
  // Drizzle wraps the driver's error as its cause.
  for (let e = error, i = 0; e instanceof Error && i < 5; e = e.cause, i++) {
    const refused =
      (e as { code?: unknown }).code === "XX000" &&
      /^transform: |GEOS|TopologyException/.test(e.message);
    if (refused && (bbox !== undefined || filters.some(hasGeometry))) {
      return new ParamError(
        "The bbox or the filter's geometry cannot be used with this layer: part of it is outside the area its coordinate system covers, or its shape is not valid.",
      );
    }
  }
  return error;
}
