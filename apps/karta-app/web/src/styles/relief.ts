/**
 * The model behind the data-raster style editor (D-104): a colour-relief ramp
 * as value and colour stops, continuous or in classes, with nodata
 * transparent, and an optional hillshade. Pure: the input is never mutated.
 *
 * - MapLibre's `color-relief-color` only reads an `interpolate` over
 *   `["elevation"]` (a `step` draws nothing), so classes are written as an
 *   interpolate with a near-vertical edge just below each class's start.
 * - Nodata decodes to the encoding's offset, a small gap below the band's
 *   minimum (D-103). "Nodata transparent" writes two transparent stops, at
 *   the offset and halfway to the minimum, as the worker's starting styles
 *   do, and starts the ramp at the minimum. MapLibre blends neighbouring
 *   values, so the second stop keeps the gap itself transparent.
 * - The editor's model is kept in `metadata["karta:editor"]`, so classes and
 *   the user's own stops come back. It is used only while it still produces
 *   the stored expression; otherwise the expression is read as it is.
 */
import type { DemEncoding, StyleLayer, StyleSpec } from "../api/types.ts";
import { canonicalJson } from "./spec.ts";

export interface ReliefStop {
  value: number;
  /** `#rrggbb`. */
  color: string;
}

export type ReliefMode = "continuous" | "classes";

export interface ReliefModel {
  mode: ReliefMode;
  /** Sorted by value. In classes, each stop is where its class starts. */
  stops: ReliefStop[];
  nodataTransparent: boolean;
}

/** What the editor knows about the band: its range and encoding. */
export interface ReliefContext {
  min: number;
  max: number;
  encoding: DemEncoding | null;
}

export const TRANSPARENT = "rgba(0,0,0,0)";

export const RAMP_PRESETS: { id: string; label: string; colors: string[] }[] = [
  {
    id: "viridis",
    label: "Viridis",
    colors: ["#440154", "#3b528b", "#21918c", "#5ec962", "#fde725"],
  },
  {
    id: "magma",
    label: "Magma",
    colors: ["#000004", "#51127c", "#b73779", "#fc8961", "#fcfdbf"],
  },
  {
    id: "terrain",
    label: "Terrain",
    colors: ["#2e6b3a", "#7aa95c", "#d9c77c", "#b98a52", "#8c6d5a", "#f5f5f5"],
  },
  {
    id: "blues",
    label: "Blues",
    colors: ["#f7fbff", "#c6dbef", "#6baed6", "#2171b5", "#08306b"],
  },
  {
    id: "red-blue",
    label: "Red–blue (diverging)",
    colors: ["#b2182b", "#ef8a62", "#f7f7f7", "#67a9cf", "#2166ac"],
  },
  {
    id: "greys",
    label: "Greys",
    colors: ["#000000", "#525252", "#969696", "#d9d9d9", "#ffffff"],
  },
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const round = (value: number) => Number(value.toPrecision(12));

/**
 * A preset's colours spread over [min, max]: continuous stops run from min to
 * max; classes split the range into equal parts, each stop at a part's start.
 */
export function presetStops(
  colors: readonly string[],
  mode: ReliefMode,
  min: number,
  max: number,
): ReliefStop[] {
  const span = max - min;
  const n = colors.length;
  return colors.map((color, index) => {
    const fraction = mode === "classes" ? index / n : n === 1 ? 0 : index / (n - 1);
    return { value: round(min + fraction * span), color };
  });
}

export const sortStops = (stops: readonly ReliefStop[]) =>
  [...stops].sort((a, b) => a.value - b.value);

function parseHex(color: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!match) return null;
  return [
    Number.parseInt(match[1] as string, 16),
    Number.parseInt(match[2] as string, 16),
    Number.parseInt(match[3] as string, 16),
  ];
}

const hex = (rgb: number[]) =>
  `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;

/** The colour of a linear ramp of (value, colour) pairs at `value`. */
function colorAt(pairs: readonly [number, string][], value: number): string {
  const first = pairs[0];
  if (!first) return TRANSPARENT;
  if (value <= first[0]) return first[1];
  for (let i = 1; i < pairs.length; i += 1) {
    const [v1, c1] = pairs[i] as [number, string];
    const [v0, c0] = pairs[i - 1] as [number, string];
    if (value <= v1) {
      const a = parseHex(c0);
      const b = parseHex(c1);
      if (!a || !b || v1 === v0) return c0;
      const t = (value - v0) / (v1 - v0);
      return hex(a.map((channel, k) => channel + ((b[k] as number) - channel) * t));
    }
  }
  return (pairs[pairs.length - 1] as [number, string])[1];
}

/** The ramp as strictly rising (value, colour) pairs, classes expanded into edges. */
function rampPairs(model: ReliefModel, context: ReliefContext): [number, string][] {
  const stops = sortStops(model.stops).filter(
    (stop, index, all) => index === 0 || stop.value !== all[index - 1]?.value,
  );
  if (model.mode === "continuous") return stops.map((stop) => [stop.value, stop.color]);
  const span = Math.abs(context.max - context.min);
  const pairs: [number, string][] = [];
  stops.forEach((stop, index) => {
    const previous = stops[index - 1];
    if (previous) {
      // Just below this class's start, still the previous class's colour.
      const gap = stop.value - previous.value;
      const edge = Math.min(
        gap / 2,
        Math.max(span * 1e-5, Math.abs(stop.value) * 1e-6, context.encoding?.scale ?? 0),
      );
      pairs.push([round(stop.value - edge), previous.color]);
    }
    pairs.push([stop.value, stop.color]);
  });
  return pairs;
}

/** The `color-relief-color` expression of the model; null without stops. */
export function reliefExpression(model: ReliefModel, context: ReliefContext): unknown[] | null {
  let pairs = rampPairs(model, context);
  if (pairs.length === 0) return null;
  if (model.nodataTransparent && context.encoding) {
    // Nodata is the offset; the band's minimum lies a gap above it.
    const nodata = context.encoding.offset;
    const lowest = context.min > nodata ? context.min : round(nodata + context.encoding.scale);
    const above = pairs.filter(([value]) => value > lowest);
    const half = round((nodata + lowest) / 2);
    const gap: Array<[number, string]> =
      half > nodata && half < lowest ? [[half, TRANSPARENT]] : [];
    pairs = [[nodata, TRANSPARENT], ...gap, [lowest, colorAt(pairs, lowest)], ...above];
  }
  return ["interpolate", ["linear"], ["elevation"], ...pairs.flat()];
}

const isTransparent = (color: unknown) => {
  if (typeof color !== "string") return false;
  const text = color.replace(/\s+/g, "").toLowerCase();
  return text === "transparent" || /^rgba\(\d+,\d+,\d+,0(\.0*)?\)$/.test(text) || text === "#0000";
};

/**
 * Reads a `color-relief-color` as the model: an interpolate over
 * `["elevation"]`, with leading transparent stops taken as nodata. Null when
 * it has another shape (it stays editable as JSON).
 */
export function readExpression(expression: unknown): ReliefModel | null {
  if (!Array.isArray(expression) || expression.length < 5) return null;
  const [operator, , input, ...rest] = expression;
  if (operator !== "interpolate" || canonicalJson(input) !== canonicalJson(["elevation"])) {
    return null;
  }
  if (rest.length % 2 !== 0) return null;
  const stops: ReliefStop[] = [];
  let nodataTransparent = false;
  for (let i = 0; i < rest.length; i += 2) {
    const value = rest[i];
    const color = rest[i + 1];
    if (typeof value !== "number" || typeof color !== "string") return null;
    if (stops.length === 0 && isTransparent(color)) {
      nodataTransparent = true;
      continue;
    }
    stops.push({ value, color });
  }
  return { mode: "continuous", stops, nodataTransparent };
}

// ---------------------------------------------------------------------------
// The spec: the relief layer, the hillshade layer and the editor's model.

export const reliefIndex = (spec: StyleSpec) =>
  spec.layers.findIndex((layer) => layer.type === "color-relief");
export const hillshadeIndex = (spec: StyleSpec) =>
  spec.layers.findIndex((layer) => layer.type === "hillshade");

const paintOf = (layer: StyleLayer | undefined): Record<string, unknown> =>
  layer && isObject(layer.paint) ? layer.paint : {};

function isReliefModel(value: unknown): value is ReliefModel & { type: "relief" } {
  return (
    isObject(value) &&
    value.type === "relief" &&
    (value.mode === "continuous" || value.mode === "classes") &&
    typeof value.nodataTransparent === "boolean" &&
    Array.isArray(value.stops) &&
    value.stops.every(
      (stop) => isObject(stop) && typeof stop.value === "number" && typeof stop.color === "string",
    )
  );
}

/** The model of the spec's relief layer; null when it has none, or one the editor cannot read. */
export function readRelief(spec: StyleSpec, context: ReliefContext): ReliefModel | null {
  const layer = spec.layers[reliefIndex(spec)];
  if (!layer) return null;
  const expression = paintOf(layer)["color-relief-color"];
  const stored = spec.metadata?.["karta:editor"];
  if (isReliefModel(stored)) {
    const model: ReliefModel = {
      mode: stored.mode,
      stops: stored.stops.map(({ value, color }) => ({ value, color })),
      nodataTransparent: stored.nodataTransparent,
    };
    if (canonicalJson(reliefExpression(model, context)) === canonicalJson(expression)) {
      return model;
    }
  }
  return readExpression(expression);
}

/** The spec with the relief layer's colour set from the model, and the model kept. */
export function writeRelief(
  spec: StyleSpec,
  model: ReliefModel,
  context: ReliefContext,
): StyleSpec {
  const index = reliefIndex(spec);
  const layer = spec.layers[index];
  const expression = reliefExpression(model, context);
  if (!layer || !expression) return spec;
  const sorted: ReliefModel = { ...model, stops: sortStops(model.stops) };
  const paint = { ...paintOf(layer), "color-relief-color": expression };
  const layers = spec.layers.map((item, at) => (at === index ? { ...item, paint } : item));
  return {
    ...spec,
    layers,
    metadata: { ...(spec.metadata ?? {}), "karta:editor": { type: "relief", ...sorted } },
  };
}

/** The spec with a colour-relief layer added (a viridis ramp over the range). */
/**
 * How the colour relief samples between pixels. MapLibre blends neighbouring
 * values by default, which draws a false rim where data meets nodata; the
 * starting styles use "nearest", so every pixel shows its own value.
 */
export function reliefResampling(spec: StyleSpec): "linear" | "nearest" {
  const layer = spec.layers[reliefIndex(spec)];
  return layer && paintOf(layer).resampling === "nearest" ? "nearest" : "linear";
}

export function setReliefResampling(spec: StyleSpec, value: "linear" | "nearest"): StyleSpec {
  const index = reliefIndex(spec);
  const layer = spec.layers[index];
  if (!layer) return spec;
  const paint = { ...paintOf(layer), resampling: value };
  return {
    ...spec,
    layers: spec.layers.map((item, at) => (at === index ? { ...item, paint } : item)),
  };
}

export function addRelief(spec: StyleSpec, context: ReliefContext): StyleSpec {
  const viridis = RAMP_PRESETS[0]?.colors ?? ["#000000", "#ffffff"];
  const withLayer: StyleSpec = {
    ...spec,
    layers: [
      {
        id: "relief",
        type: "color-relief",
        paint: { "color-relief-opacity": 1, resampling: "nearest" },
      },
      ...spec.layers,
    ],
  };
  return writeRelief(
    withLayer,
    {
      mode: "continuous",
      stops: presetStops(viridis, "continuous", context.min, context.max),
      nodataTransparent: true,
    },
    context,
  );
}

// ---------------------------------------------------------------------------
// Hillshade.

export interface HillshadeControl {
  property: string;
  label: string;
  initial: number | string;
}

/** MapLibre's defaults. */
export const HILLSHADE_DEFAULTS = {
  "hillshade-illumination-direction": 335,
  "hillshade-exaggeration": 0.5,
  "hillshade-shadow-color": "#000000",
  "hillshade-highlight-color": "#ffffff",
} as const;

export type HillshadeProperty = keyof typeof HILLSHADE_DEFAULTS;

export function hillshadePaint(spec: StyleSpec): Record<string, unknown> | null {
  const layer = spec.layers[hillshadeIndex(spec)];
  return layer ? paintOf(layer) : null;
}

/** Hillshade on (added above the relief) or off (removed). */
export function setHillshade(spec: StyleSpec, on: boolean): StyleSpec {
  const index = hillshadeIndex(spec);
  if (!on) {
    return index === -1 ? spec : { ...spec, layers: spec.layers.filter((_, at) => at !== index) };
  }
  if (index !== -1) return spec;
  const layer: StyleLayer = {
    id: "hillshade",
    type: "hillshade",
    paint: { "hillshade-exaggeration": HILLSHADE_DEFAULTS["hillshade-exaggeration"] },
  };
  const relief = reliefIndex(spec);
  const layers = [...spec.layers];
  layers.splice(relief === -1 ? layers.length : relief + 1, 0, layer);
  return { ...spec, layers };
}

export function setHillshadePaint(
  spec: StyleSpec,
  property: HillshadeProperty,
  value: number | string,
): StyleSpec {
  const index = hillshadeIndex(spec);
  const layer = spec.layers[index];
  if (!layer) return spec;
  const paint = { ...paintOf(layer), [property]: value };
  return {
    ...spec,
    layers: spec.layers.map((item, at) => (at === index ? { ...item, paint } : item)),
  };
}

/** A CSS gradient of the ramp over [min, max], for the legend bar. */
export function legendGradient(model: ReliefModel, context: ReliefContext): string {
  const pairs = rampPairs(model, context);
  const span = context.max - context.min;
  if (pairs.length === 0) return "transparent";
  if (pairs.length === 1 || span <= 0) return (pairs[0] as [number, string])[1];
  const position = (value: number) =>
    `${Math.round(Math.min(1, Math.max(0, (value - context.min) / span)) * 10000) / 100}%`;
  const parts = pairs.map(([value, color]) => `${color} ${position(value)}`);
  return `linear-gradient(to right, ${parts.join(", ")})`;
}
