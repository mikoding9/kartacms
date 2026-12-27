/**
 * Two ways of drawing features beside their ordinary shape (D-234): polygons
 * raised to a height, and points as a heat map. Their settings, the MapLibre
 * layer each writes, and the same read back. Pure, like model.ts, which calls it.
 *
 * Both keep an opacity of their own: see-through is right for a flat area over
 * a basemap, and wrong for a building.
 */
import type { StyleLayer } from "../api/types.ts";
import { RAMPS, type RampName } from "./colors.ts";

/** Heights and bases are metres above the ground. */
export interface RaisedSettings {
  /** A number field that gives the height; without one every shape has `height`. */
  heightAttribute: string | null;
  /** Metres for each unit of the height field: 3 for a number of storeys. */
  factor: number;
  height: number;
  /** A number field that says where a shape starts; without one all start at `base`. */
  baseAttribute: string | null;
  baseFactor: number;
  base: number;
  /** MapLibre blends a raised layer as a whole, so it is one number for all of them. */
  opacity: number;
}

export interface HeatSettings {
  /** How far a point's heat reaches, in pixels. */
  radius: number;
  /** Multiplies the heat of all points alike. */
  strength: number;
  /**
   * The strength grows four times with each zoom, up to `strength` at the zoom `to`;
   * below `from` it falls no further. null: the same at every zoom.
   */
  grow: { from: number; to: number } | null;
  /** A number field that says how much a point counts; without one all count the same. */
  weightAttribute: string | null;
  /** The value that counts least, and the one that counts most. */
  min: number;
  max: number;
  ramp: RampName;
  /** The ramp from its other end: dark to light, for a dark map. */
  reverse: boolean;
  opacity: number;
}

export const DEFAULT_RAISED: RaisedSettings = {
  heightAttribute: null,
  factor: 1,
  height: 10,
  baseAttribute: null,
  baseFactor: 1,
  base: 0,
  opacity: 1,
};

export const DEFAULT_HEAT: HeatSettings = {
  radius: 30,
  strength: 1,
  grow: null,
  weightAttribute: null,
  min: 0,
  max: 0,
  ramp: "yellow-orange-red",
  reverse: false,
  opacity: 0.8,
};

/** What the smallest value counts, of the largest one's 1: it still shows. */
export const LEAST_WEIGHT = 0.1;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isField = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ------------------------------------------------------------ stored settings

/** The settings as stored, with the usual value for one that is absent; null when one is not readable. */
export function readRaised(value: unknown): RaisedSettings | null {
  if (!isObject(value)) return null;
  const all = { ...DEFAULT_RAISED, ...value };
  const { heightAttribute, factor, height, baseAttribute, baseFactor, base, opacity } = all;
  if (!isField(heightAttribute) || !isField(baseAttribute)) return null;
  if (![factor, height, baseFactor, base, opacity].every(isNumber)) return null;
  return { heightAttribute, factor, height, baseAttribute, baseFactor, base, opacity };
}

export function readHeat(value: unknown): HeatSettings | null {
  if (!isObject(value)) return null;
  const all = { ...DEFAULT_HEAT, ...value };
  const { radius, strength, grow, weightAttribute, min, max, ramp, reverse, opacity } = all;
  if (!isField(weightAttribute) || !Object.hasOwn(RAMPS, ramp)) return null;
  if (![radius, strength, min, max, opacity].every(isNumber)) return null;
  if (typeof reverse !== "boolean") return null;
  if (grow !== null && !(isObject(grow) && isNumber(grow.from) && isNumber(grow.to))) return null;
  return { radius, strength, grow, weightAttribute, min, max, ramp, reverse, opacity };
}

// ------------------------------------------------------------ raised polygons

/** A field as metres. Tiles may carry a number as text; no value, or no number, is 0. */
const metres = (attribute: string, factor: number): unknown => {
  const value = ["to-number", ["get", attribute], 0];
  return factor === 1 ? value : ["*", value, factor];
};

function raisedPaint(settings: RaisedSettings, color: unknown): Record<string, unknown> {
  const height = settings.heightAttribute
    ? metres(settings.heightAttribute, settings.factor)
    : settings.height;
  const base = settings.baseAttribute
    ? metres(settings.baseAttribute, settings.baseFactor)
    : settings.base;
  return {
    "fill-extrusion-color": color,
    "fill-extrusion-height": height,
    // Never above the top: a feature without a height stays flat on the ground.
    ...(base !== 0 && {
      "fill-extrusion-base":
        isNumber(base) && isNumber(height) ? Math.min(base, height) : ["min", base, height],
    }),
    "fill-extrusion-opacity": settings.opacity,
  };
}

export const raisedLayer = (settings: RaisedSettings, color: unknown): StyleLayer => ({
  id: "raised",
  type: "fill-extrusion",
  paint: raisedPaint(settings, color),
});

/** `metres` the other way round; null for anything else. */
function readMetres(value: unknown): { attribute: string; factor: number } | null {
  if (!Array.isArray(value)) return null;
  const [inner, factor] = value[0] === "*" ? [value[1], value[2]] : [value, 1];
  const get = Array.isArray(inner) ? inner[1] : null;
  const attribute = Array.isArray(get) ? get[1] : null;
  if (typeof attribute !== "string" || !isNumber(factor)) return null;
  return same(metres(attribute, factor), value) ? { attribute, factor } : null;
}

// ------------------------------------------------------------ heat maps

/** `#rrggbb` that is not seen: the same colour, so that the edge of the heat has no other tint. */
const clear = (hex: string) =>
  `rgba(${[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(", ")}, 0)`;

/** A heat map's colours, from little heat to much. */
export const heatColors = ({ ramp, reverse }: Pick<HeatSettings, "ramp" | "reverse">) =>
  reverse ? [...RAMPS[ramp]].reverse() : [...RAMPS[ramp]];

/** The ramp over the heat, from nothing at none of it. */
function heatColor(ramp: RampName, reverse = false): unknown[] {
  const colors = heatColors({ ramp, reverse });
  return [
    "interpolate",
    ["linear"],
    ["heatmap-density"],
    0,
    clear(colors[0] as string),
    ...colors.flatMap((color, index) => [(index + 1) / colors.length, color]),
  ];
}

/** Whether a field decides how much a point counts: it is chosen, and its range has two ends. */
export const isWeighed = (settings: HeatSettings) =>
  Boolean(settings.weightAttribute) && settings.max > settings.min;

function heatWeight({ weightAttribute, min, max }: HeatSettings): unknown[] {
  const value = ["get", weightAttribute];
  return [
    "case",
    ["==", value, null],
    0,
    ["interpolate", ["linear"], ["to-number", value, min], min, LEAST_WEIGHT, max, 1],
  ];
}

const isGrowing = (grow: HeatSettings["grow"]): grow is { from: number; to: number } =>
  grow !== null && grow.to > grow.from;

function heatIntensity({ strength, grow }: HeatSettings): unknown {
  if (!isGrowing(grow)) return strength;
  const { from, to } = grow;
  // To a base of 4, so that each zoom in between is four times the one before.
  const least = Number((strength * 4 ** (from - to)).toPrecision(4));
  return ["interpolate", ["exponential", 4], ["zoom"], from, least, to, strength];
}

export const heatLayer = (settings: HeatSettings): StyleLayer => ({
  id: "heat",
  type: "heatmap",
  paint: {
    "heatmap-radius": settings.radius,
    "heatmap-intensity": heatIntensity(settings),
    ...(isWeighed(settings) && { "heatmap-weight": heatWeight(settings) }),
    "heatmap-color": heatColor(settings.ramp, settings.reverse),
    "heatmap-opacity": settings.opacity,
  },
});

// ------------------------------------------------------------ reading layers back

const HEX = /^#[0-9a-f]{6}$/i;

/** One raised or heat map layer as the settings that write it; `color` for a raised one. */
export type ReadMark =
  { mark: "raised"; color: string; raised: RaisedSettings } | { mark: "heat"; heat: HeatSettings };

/**
 * A layer, without its filter, read as one of the two marks; null when it is
 * neither or has more than the form writes. What it reads is written again as
 * the very same paint, but for MapLibre's own values where a property is absent.
 */
export function inferRaisedOrHeat(layer: StyleLayer): ReadMark | null {
  if (layer.layout !== undefined && !same(layer.layout, {})) return null;
  const paint = layer.paint ?? {};
  if (!isObject(paint)) return null;
  const read =
    layer.type === "fill-extrusion"
      ? inferRaised(paint)
      : layer.type === "heatmap"
        ? inferHeat(paint)
        : null;
  if (!read) return null;
  const written =
    read.mark === "raised" ? raisedLayer(read.raised, read.color) : heatLayer(read.heat);
  const again = written.paint as Record<string, unknown>;
  const text = (value: unknown) =>
    typeof value === "string" ? JSON.stringify(value.toLowerCase()) : JSON.stringify(value);
  // The form leaves a base of 0 out.
  const usual = (key: string) => (key === "fill-extrusion-base" ? 0 : undefined);
  return Object.entries(paint).every(
    ([key, value]) => text(value) === text(again[key] ?? usual(key)),
  )
    ? read
    : null;
}

function inferRaised(paint: Record<string, unknown>): ReadMark | null {
  const {
    "fill-extrusion-color": color = "#000000",
    "fill-extrusion-height": height = 0,
    "fill-extrusion-base": base,
    "fill-extrusion-opacity": opacity = 1,
  } = paint;
  if (typeof color !== "string" || !HEX.test(color) || !isNumber(opacity)) return null;
  const raised: RaisedSettings = { ...DEFAULT_RAISED, opacity };
  const byField = readMetres(height);
  if (byField) {
    raised.heightAttribute = byField.attribute;
    raised.factor = byField.factor;
  } else if (isNumber(height)) raised.height = height;
  else return null;
  // The base as it was before it was held under the top.
  const own = Array.isArray(base) && base[0] === "min" ? base[1] : (base ?? 0);
  const from = readMetres(own);
  if (from) {
    raised.baseAttribute = from.attribute;
    raised.baseFactor = from.factor;
  } else if (isNumber(own)) raised.base = own;
  else return null;
  return { mark: "raised", color: color.toLowerCase(), raised };
}

function inferHeat(paint: Record<string, unknown>): ReadMark | null {
  const {
    "heatmap-radius": radius = 30,
    "heatmap-intensity": intensity = 1,
    "heatmap-opacity": opacity = 1,
    "heatmap-color": color,
    "heatmap-weight": weight,
  } = paint;
  // ["interpolate", ["exponential", 4], ["zoom"], from, least, to, strength]
  const [from, to, full] = Array.isArray(intensity)
    ? [intensity[3], intensity[5], intensity[6]]
    : [null, null, intensity];
  if (!isNumber(radius) || !isNumber(full) || !isNumber(opacity)) return null;
  const grow = isNumber(from) && isNumber(to) ? { from, to } : null;
  const names = Object.keys(RAMPS) as RampName[];
  const reverse = names.some((name) => same(heatColor(name, true), color));
  const ramp = names.find((name) => same(heatColor(name, reverse), color));
  if (!ramp) return null;
  const heat = { ...DEFAULT_HEAT, radius, strength: full, grow, opacity, ramp, reverse };
  if (weight === undefined) return { mark: "heat", heat };
  // ["case", ["==", ["get", field], null], 0, ["interpolate", how, value, min, least, max, 1]]
  const attribute = Array.isArray(weight) ? weight[1]?.[1]?.[1] : null;
  const curve: unknown = Array.isArray(weight) ? weight[3] : null;
  if (typeof attribute !== "string" || !Array.isArray(curve)) return null;
  const [min, max] = [curve[3], curve[5]];
  if (!isNumber(min) || !isNumber(max) || !(max > min)) return null;
  return { mark: "heat", heat: { ...heat, weightAttribute: attribute, min, max } };
}

/** Whether one paint property of a raised or heat map layer is as the form writes it, for the reason why not. */
export function readsBack(layer: StyleLayer, key: string): boolean {
  const paint = isObject(layer.paint) ? layer.paint : {};
  const height = "fill-extrusion-height";
  const beside =
    layer.type === "heatmap"
      ? { "heatmap-color": heatColor(DEFAULT_HEAT.ramp) }
      : key === "fill-extrusion-base" && height in paint
        ? { [height]: paint[height] }
        : {};
  const one = { id: "a", type: layer.type, paint: { ...beside, [key]: paint[key] } } as StyleLayer;
  return inferRaisedOrHeat(one) !== null;
}
