/**
 * A map layer's opacity, multiplied into its style layers (D-068). The SPA's
 * port of the server's rules (contract "Assembled map style"), for the map
 * editor's live preview. Pure: the input is never mutated.
 *
 * - Only the opacity paint properties that apply to the style layer's type
 *   change. A missing one is added with the default 1 × opacity.
 * - A number is multiplied.
 * - A zoom `interpolate` or `step` (and the interpolate variants) must stay
 *   outermost, so each of its outputs is multiplied, recursively.
 * - Any other expression is wrapped: `["*", expr, opacity]`.
 * - A legacy function (`{stops: …}`) has each stop value multiplied.
 */
import type { StyleLayer } from "../api/types.ts";

/** The opacity paint properties of each style layer type. */
export const OPACITY_PROPERTIES: Record<string, readonly string[]> = {
  fill: ["fill-opacity"],
  "fill-extrusion": ["fill-extrusion-opacity"],
  line: ["line-opacity"],
  circle: ["circle-opacity", "circle-stroke-opacity"],
  symbol: ["icon-opacity", "text-opacity"],
  heatmap: ["heatmap-opacity"],
  raster: ["raster-opacity"],
  // Data rasters (D-104). Hillshade has no opacity property and is left as it is.
  "color-relief": ["color-relief-opacity"],
};

const ZOOM_CURVES = new Set(["interpolate", "interpolate-hcl", "interpolate-lab", "step"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isZoomInput = (value: unknown) =>
  Array.isArray(value) && value.length === 1 && value[0] === "zoom";

/** One opacity value (number, expression or legacy function) multiplied by `opacity`. */
export function multiplyOpacity(value: unknown, opacity: number): unknown {
  if (typeof value === "number") return value * opacity;
  if (Array.isArray(value)) {
    const [operator] = value;
    if (typeof operator === "string" && ZOOM_CURVES.has(operator)) {
      if (operator === "step" && isZoomInput(value[1])) {
        // ["step", input, out0, stop1, out1, …]: outputs at even indices from 2.
        return value.map((item, index) =>
          index >= 2 && index % 2 === 0 ? multiplyOpacity(item, opacity) : item,
        );
      }
      if (operator !== "step" && isZoomInput(value[2])) {
        // ["interpolate", type, input, stop1, out1, …]: outputs at even indices from 4.
        return value.map((item, index) =>
          index >= 4 && index % 2 === 0 ? multiplyOpacity(item, opacity) : item,
        );
      }
    }
    return ["*", value, opacity];
  }
  if (isObject(value) && Array.isArray(value.stops)) {
    const result: Record<string, unknown> = {
      ...value,
      stops: value.stops.map((stop) =>
        Array.isArray(stop) && stop.length >= 2
          ? [stop[0], multiplyOpacity(stop[1], opacity), ...stop.slice(2)]
          : stop,
      ),
    };
    if (typeof value.default === "number") result.default = value.default * opacity;
    return result;
  }
  // Anything else (an identity function, a malformed value) is left as it is.
  return value;
}

/** A style layer with `opacity` multiplied into its opacity properties. Opacity 1 changes nothing. */
export function applyOpacity(layer: StyleLayer, opacity: number): StyleLayer {
  if (opacity === 1) return layer;
  const properties = OPACITY_PROPERTIES[layer.type];
  if (!properties) return layer;
  const paint = isObject(layer.paint) ? { ...layer.paint } : {};
  for (const property of properties) {
    paint[property] = multiplyOpacity(paint[property] ?? 1, opacity);
  }
  return { ...layer, paint };
}
