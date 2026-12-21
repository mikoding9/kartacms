/**
 * A map layer's opacity, multiplied into the opacity paint properties of each
 * of its style layers at assembly (D-068). MapLibre has no group opacity.
 * Pure: no I/O, the input is never mutated.
 *
 * How a value is multiplied by `o`:
 * - a number: number × o;
 * - an expression whose outermost operator is `interpolate` (or a variant) or
 *   `step`, with `["zoom"]` as input: each output is multiplied, recursively.
 *   MapLibre requires a zoom curve to stay outermost, so it cannot be wrapped;
 * - any other expression: `["*", expr, o]`;
 * - a legacy function (`{ stops: … }`): each stop value, and `default`;
 *   an identity function becomes an expression;
 * - absent: o (every one of these properties defaults to 1).
 *
 * Hillshade has no opacity property (D-104): a map layer's opacity leaves it
 * unchanged, as the panel's preview does.
 *
 * The SPA's map editor keeps a copy of this logic for its live preview.
 */

/** The opacity paint properties of each layer type. Other types have none. */
export const OPACITY_PROPERTIES: Readonly<Record<string, readonly string[]>> = {
  fill: ["fill-opacity"],
  "fill-extrusion": ["fill-extrusion-opacity"],
  line: ["line-opacity"],
  circle: ["circle-opacity", "circle-stroke-opacity"],
  symbol: ["icon-opacity", "text-opacity"],
  heatmap: ["heatmap-opacity"],
  raster: ["raster-opacity"],
  // A data raster's colour ramp (D-104).
  "color-relief": ["color-relief-opacity"],
  // Hillshade has no opacity property: it is left as it is, as the panel does.
};

const INTERPOLATE = new Set(["interpolate", "interpolate-hcl", "interpolate-lab"]);

function isZoom(input: unknown): boolean {
  return Array.isArray(input) && input.length === 1 && input[0] === "zoom";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** One opacity value multiplied by `o`. */
export function multiplyOpacity(value: unknown, o: number): unknown {
  if (value === undefined || value === null) return o;
  if (typeof value === "number") return value * o;
  if (Array.isArray(value)) {
    const [op, ...args] = value;
    // ["interpolate", type, ["zoom"], z0, out0, z1, out1, …]
    if (typeof op === "string" && INTERPOLATE.has(op) && isZoom(args[1])) {
      return value.map((v, i) => (i >= 4 && i % 2 === 0 ? multiplyOpacity(v, o) : v));
    }
    // ["step", ["zoom"], out0, z1, out1, …]
    if (op === "step" && isZoom(args[0])) {
      return value.map((v, i) => (i >= 2 && i % 2 === 0 ? multiplyOpacity(v, o) : v));
    }
    return ["*", value, o];
  }
  if (isPlainObject(value)) {
    if (Array.isArray(value.stops)) {
      const fn: Record<string, unknown> = {
        ...value,
        stops: value.stops.map((stop) =>
          Array.isArray(stop) && stop.length >= 2
            ? [stop[0], multiplyOpacity(stop[1], o), ...stop.slice(2)]
            : stop,
        ),
      };
      if (typeof value.default === "number") fn.default = value.default * o;
      return fn;
    }
    if (value.type === "identity" && typeof value.property === "string") {
      const fallback = typeof value.default === "number" ? value.default : 1;
      return ["*", ["to-number", ["get", value.property], fallback], o];
    }
  }
  // Not something we understand: left as it is rather than broken.
  return value;
}

/**
 * A style layer with its opacity properties multiplied by `o`. An opacity of
 * 1 (or an invalid one) returns the layer unchanged.
 */
export function applyOpacity<T extends { type: string }>(layer: T, o: number): T {
  const properties = OPACITY_PROPERTIES[layer.type];
  if (!properties || o === 1 || !Number.isFinite(o)) return layer;
  const current = (layer as { paint?: unknown }).paint;
  const paint: Record<string, unknown> = isPlainObject(current) ? { ...current } : {};
  for (const p of properties) paint[p] = multiplyOpacity(paint[p], o);
  return { ...layer, paint };
}
