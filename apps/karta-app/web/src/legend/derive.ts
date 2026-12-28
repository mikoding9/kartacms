/**
 * A layer's legend, read from the MapLibre style layers that draw it (D-160).
 * Pure: no React, no MapLibre. The viewer includes it.
 *
 * - Every style layer becomes a part with a colour rule: one colour, categories,
 *   classes, a gradient, or "unknown" for what cannot be read. Never a guess.
 * - Parts of the same features join into a shape (a polygon with its outline, a
 *   line with its casing), and shapes with the same rule share their rows.
 * - Style layers are user input: nothing here throws, and the rows are capped.
 */
import type { StyleLayer } from "../api/types.ts";
import { type FieldView, type FormatOptions, formatField, formatLine } from "../fields/format.ts";
import { bendRamp, type Ramp } from "./ramp.ts";
import { outlineWidth } from "./swatch.ts";
import type {
  Legend,
  LegendBlock,
  LegendGradient,
  LegendRow,
  LegendSettings,
  LegendSymbol,
  Stroke,
} from "./types.ts";

/**
 * On a style layer's `metadata`, written by the style form (D-229): the name of
 * the layer's drawing where a style has several, which names its row; and
 * `false` where the drawing is left out of the legend.
 */
export const DRAWING_NAME_KEY = "karta:drawing";
export const IN_LEGEND_KEY = "karta:in-legend";

const MAX_ROWS = 200;
const MAX_LAYERS = 500;
/** Pictures in one row: a mixed layer's three shapes and one more. */
const MAX_SYMBOLS = 4;
/** Values named in the label of one category that has many. */
const MAX_VALUES = 20;
/** A swatch never vanishes, however transparent the layer is. */
const MIN_OPACITY = 0.2;

export interface LegendInput {
  /** With local or assembled ids. */
  layers: readonly StyleLayer[];
  /** `karta:<slug>:`, stripped from the row keys. */
  idPrefix?: string;
  settings?: LegendSettings | null;
  fields?: readonly FieldView[];
  /** Only for layers that are not already multiplied by it. */
  opacity?: number;
  /** Defaults to the browser's. */
  locale?: string;
  /**
   * A data raster's encoding step, the smallest difference between two values:
   * it tells classes from a steep ramp (D-104).
   */
  valueStep?: number | undefined;
  /**
   * The map layer is switched off, so that every style layer is hidden (D-068):
   * the legend is what it shows once switched on.
   */
  switchedOff?: boolean;
}

/** The legend; null when it is hidden or there is nothing to show. */
export function deriveLegend(input: LegendInput): Legend | null {
  if (input.settings?.hidden) return null;
  try {
    return build(input);
  } catch {
    // A shape no style can have, such as an expression nested thousands deep.
    return null;
  }
}

/** The swatches to put beside the layer's title when they are the whole legend, else null. */
export function inlineSymbols(legend: Legend): LegendSymbol[] | null {
  const [block] = legend.blocks;
  if (legend.blocks.length !== 1 || block?.kind !== "rows" || block.heading !== null) return null;
  const [row] = block.rows;
  return block.rows.length === 1 && row && row.label === null ? row.symbols : null;
}

/** `metadata["karta:legend"]` as settings, leaving out what does not fit; null when nothing is left. */
export function readLegendSettings(value: unknown): LegendSettings | null {
  if (!isObject(value)) return null;
  const settings: LegendSettings = {};
  if (value.hidden === true) settings.hidden = true;
  if (isText(value.title)) settings.title = value.title;
  if (isObject(value.labels)) {
    const labels = Object.entries(value.labels).filter((entry): entry is [string, string] =>
      isText(entry[1]),
    );
    if (labels.length > 0) settings.labels = Object.fromEntries(labels);
  }
  return Object.keys(settings).length > 0 ? settings : null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

// ------------------------------------------------------------ colour rules

/** What a value is compared with; `attribute` is null for a computed one. */
interface Input {
  attribute: string | null;
  key: string;
}

type ClassKey =
  | { kind: "values"; values: (string | number)[] }
  | { kind: "other" }
  /** From `start` (null: no lower end) up to, not including, `end`. */
  | { kind: "class"; start: number | null; end: number | null }
  | { kind: "nodata" };

/** The outputs are colours, or image names for `icon-image`. */
type Rule =
  | { kind: "constant"; output: string }
  | { kind: "classes"; input: Input; keys: ClassKey[]; outputs: string[]; signature: string }
  | {
      kind: "gradient";
      attribute: string | null;
      values: number[];
      outputs: string[];
      noData: string | null;
      signature: string;
      /** The values of the style itself, without those added for a ramp that bends; not for a picture. */
      stops?: readonly number[];
    }
  | { kind: "unknown" };

const UNKNOWN: Rule = { kind: "unknown" };

/**
 * A colour MapLibre reads, and nothing else CSS would (`url(…)`, `var(…)`):
 * these strings go into the page's own styles. Long ones are refused first, so
 * that no pattern here ever runs over a long text.
 */
const COLOR =
  /^(#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(rgb|hsl)a?\(([\d\s.,%/+-]|deg)*\)|[a-z]{3,20})$/i;
const MAX_COLOR = 100;

function readColor(value: unknown): string | null {
  if (typeof value === "string") {
    return value.length <= MAX_COLOR && COLOR.test(value.trim()) ? value.trim() : null;
  }
  if (!Array.isArray(value)) return null;
  const [operator, ...args] = value;
  if (operator === "literal" || operator === "to-color" || operator === "coalesce") {
    return readColor(args[0]);
  }
  if ((operator === "rgb" || operator === "rgba") && args.length >= 3 && args.every(isNumber)) {
    return `${operator}(${args.join(",")})`;
  }
  return null;
}

/** An image name; "" draws nothing. Names built from the data are not read. */
function readImage(value: unknown): string | null {
  if (typeof value === "string") return value.includes("{") ? null : value;
  if (!Array.isArray(value)) return null;
  const [operator, first] = value;
  return operator === "literal" || operator === "image" || operator === "coalesce"
    ? readImage(first)
    : null;
}

export function isTransparent(color: string): boolean {
  const text = color.replace(/\s+/g, "").toLowerCase();
  return (
    text === "transparent" ||
    /^#(...0|.{6}00)$/.test(text) ||
    /^(rgb|hsl)a?\([^,/]+(,[^,/]+,[^,/]+,|[^/]*\/)0*(\.0*)?%?\)$/.test(text)
  );
}

/** Values that change with the view or the pointer, not with the data. */
const DYNAMIC = new Set(["zoom", "feature-state", "line-progress", "heatmap-density"]);
const isDynamic = (value: unknown): boolean =>
  Array.isArray(value) &&
  ((typeof value[0] === "string" && DYNAMIC.has(value[0])) ||
    (value[0] !== "literal" && value.some(isDynamic)));

const PASS_THROUGH = new Set(["to-string", "to-number", "coalesce", "string", "number"]);

/** The attribute an expression reads, through the wrappers that keep its meaning. */
function attributeOf(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  if (value[0] === "get") {
    return value.length === 2 && typeof value[1] === "string" ? value[1] : null;
  }
  return PASS_THROUGH.has(value[0]) ? attributeOf(value[1]) : null;
}

function readInput(value: unknown): Input | null {
  if (!Array.isArray(value) || isDynamic(value)) return null;
  const attribute = attributeOf(value);
  return { attribute, key: attribute === null ? JSON.stringify(value) : `get:${attribute}` };
}

function classes(input: Input, keys: ClassKey[], outputs: string[]): Rule {
  return {
    kind: "classes",
    input,
    keys,
    outputs,
    signature: JSON.stringify([input.key, keys]),
  };
}

/** Classes from where each starts; the first has no lower end. */
function classRule(input: Input, starts: number[], outputs: string[]): Rule {
  const keys = outputs.map(
    (_, index): ClassKey => ({
      kind: "class",
      start: index === 0 ? null : (starts[index - 1] ?? null),
      end: starts[index] ?? null,
    }),
  );
  return classes(input, keys, outputs);
}

type Read = (value: unknown) => string | null;

/** A colour relief, with its encoding step (0: not known). */
interface Relief {
  step: number;
}

const INTERPOLATE = new Set<unknown>(["interpolate", "interpolate-hcl", "interpolate-lab"]);

/** A paint or layout value as a rule; `read` reads one output. */
function readRule(value: unknown, read: Read, relief: Relief | null = null): Rule {
  const constant = read(value);
  if (constant !== null) return { kind: "constant", output: constant };
  if (!Array.isArray(value)) return UNKNOWN;
  const [operator, ...args] = value;
  switch (operator) {
    // A wrapper around a whole rule, as `["image", ["match", …]]`.
    case "to-color":
    case "image":
      return args.length === 1 ? readRule(args[0], read, relief) : UNKNOWN;
    case "match":
      return readMatch(args, read);
    case "step":
      return readStep(args, read);
    case "case":
      return readNoData(args, read);
    case "interpolate":
    case "interpolate-hcl":
    case "interpolate-lab":
      return readInterpolate(operator, args, read, relief);
    default:
      return UNKNOWN;
  }
}

function readMatch([expression, ...rest]: unknown[], read: Read): Rule {
  const input = readInput(expression);
  const other = read(rest.at(-1));
  if (!input || other === null || rest.length < 3 || rest.length % 2 === 0) return UNKNOWN;
  const keys: ClassKey[] = [];
  const outputs: string[] = [];
  for (let i = 0; i + 1 < rest.length; i += 2) {
    const values = Array.isArray(rest[i]) ? (rest[i] as unknown[]) : [rest[i]];
    const output = read(rest[i + 1]);
    if (output === null || values.length === 0) return UNKNOWN;
    if (!values.every((v): v is string | number => typeof v === "string" || isNumber(v))) {
      return UNKNOWN;
    }
    keys.push({ kind: "values", values });
    outputs.push(output);
  }
  return classes(input, [...keys, { kind: "other" }], [...outputs, other]);
}

/** Alternating numbers, rising, and outputs; null when it is anything else. */
function readStops(list: unknown[], read: Read): { values: number[]; outputs: string[] } | null {
  if (list.length % 2 !== 0) return null;
  const values: number[] = [];
  const outputs: string[] = [];
  for (let i = 0; i < list.length; i += 2) {
    const value = list[i];
    const output = read(list[i + 1]);
    if (!isNumber(value) || output === null || value <= (values.at(-1) ?? -Infinity)) return null;
    values.push(value);
    outputs.push(output);
  }
  return { values, outputs };
}

function readStep([expression, first, ...rest]: unknown[], read: Read): Rule {
  const input = readInput(expression);
  const lowest = read(first);
  const stops = readStops(rest, read);
  if (!input || lowest === null || !stops) return UNKNOWN;
  return classRule(input, stops.values, [lowest, ...stops.outputs]);
}

/** The visual editor's no-data form: `["case", ["==", value, null], colour, rule]`. */
function readNoData(args: unknown[], read: Read): Rule {
  const [condition, output, rest] = args;
  const color = read(output);
  if (args.length !== 3 || color === null) return UNKNOWN;
  if (!Array.isArray(condition) || condition.length !== 3) return UNKNOWN;
  if (condition[0] !== "==" || condition[2] !== null) return UNKNOWN;
  const attribute = attributeOf(condition[1]);
  if (attribute === null) return UNKNOWN;
  const rule = readRule(rest, read);
  if (rule.kind === "constant") {
    const input = { attribute, key: `get:${attribute}` };
    return classes(
      input,
      [{ kind: "class", start: null, end: null }, { kind: "nodata" }],
      [rule.output, color],
    );
  }
  if (rule.kind === "classes" && rule.input.attribute === attribute) {
    return classes(rule.input, [...rule.keys, { kind: "nodata" }], [...rule.outputs, color]);
  }
  if (rule.kind === "gradient" && rule.attribute === attribute && rule.noData === null) {
    return { ...rule, noData: color, signature: `${rule.signature}:nodata` };
  }
  return UNKNOWN;
}

function readInterpolate(
  operator: string,
  [type, expression, ...rest]: unknown[],
  read: Read,
  relief: Relief | null,
): Rule {
  const input = readInput(expression);
  let stops = readStops(rest, read);
  if (!input || !stops) return UNKNOWN;
  if (relief) {
    // Nodata: leading transparent stops, not part of the ramp (D-104).
    const first = stops.outputs.findIndex((color) => !isTransparent(color));
    if (first === -1) return { kind: "constant", output: "transparent" };
    stops = { values: stops.values.slice(first), outputs: stops.outputs.slice(first) };
  }
  const [only] = stops.outputs;
  if (only === undefined) return UNKNOWN;
  if (stops.outputs.length === 1) return { kind: "constant", output: only };
  const edges = verticalEdges(stops, relief?.step ?? 0);
  if (edges) return classRule(input, edges.starts, edges.outputs);
  // A colour relief is blended evenly whatever its type: its shader has only the stops.
  const ramp = relief ? stops : bendRamp(operator, type, stops);
  if (!ramp) return UNKNOWN;
  const rule = gradient(input.attribute, input.key, ramp);
  return relief ? rule : { ...rule, stops: stops.values };
}

function gradient(
  attribute: string | null,
  key: string,
  { values, outputs }: Ramp,
): Rule & { kind: "gradient" } {
  const signature = JSON.stringify([key, values]);
  return { kind: "gradient", attribute, values, outputs, noData: null, signature };
}

/**
 * The classes of a ramp written with near-vertical edges: each colour is held
 * up to just below the start of the next (styles/relief.ts). An edge is at most
 * 1% of its class, or no wider than `step`, the smallest difference the data
 * can hold (0: not known), so that no value lies inside it.
 */
function verticalEdges(
  { values, outputs }: Ramp,
  step: number,
): { starts: number[]; outputs: string[] } | null {
  // Runs of one colour: where each starts and ends.
  const runs: { start: number; end: number; color: string; name: string }[] = [];
  values.forEach((value, index) => {
    const color = outputs[index] as string;
    const name = color.toLowerCase();
    const run = runs.at(-1);
    if (run?.name === name) run.end = value;
    else runs.push({ start: value, end: value, color, name });
  });
  if (runs.length < 2) return null;
  // relief.ts widens an edge that a large value or range would round away.
  const range = (values.at(-1) as number) - (values[0] as number);
  for (let i = 1; i < runs.length; i += 1) {
    const [before, run] = [runs[i - 1], runs[i]];
    if (!before || !run) return null;
    const width = run.start - before.end;
    const gap = run.start - before.start;
    const least = step > 0 ? Math.max(step, range * 1e-5, Math.abs(run.start) * 1e-6) : 0;
    const vertical = width <= gap * 0.01 || (width <= least * 1.001 && width <= gap * 0.5001);
    if (!vertical) return null;
  }
  return { starts: runs.slice(1).map((run) => run.start), outputs: runs.map((run) => run.color) };
}

// ------------------------------------------------------------ numbers

/** A width, radius or opacity: at the highest zoom, or `fallback` when the data decides. */
function readNumber(value: unknown, fallback: number): number {
  if (isNumber(value)) return value;
  if (Array.isArray(value)) {
    const [operator, ...args] = value;
    const isZoom = (input: unknown) => Array.isArray(input) && input[0] === "zoom";
    if (operator === "literal") return readNumber(args[0], fallback);
    // A map layer's opacity multiplies an expression (D-068).
    if (operator === "*") {
      return args.reduce<number>((product, arg) => product * readNumber(arg, fallback), 1);
    }
    const byZoom =
      (String(operator).startsWith("interpolate") && isZoom(args[1])) ||
      (operator === "step" && isZoom(args[0]));
    if (byZoom) return readNumber(args.at(-1), fallback);
  } else if (isObject(value) && Array.isArray(value.stops) && value.property === undefined) {
    const last: unknown = value.stops.at(-1);
    if (Array.isArray(last)) return readNumber(last[1], fallback);
  }
  return fallback;
}

/**
 * Nothing is ever drawn: the constant 0, an expression times a map layer's 0
 * (D-068), or a curve whose every output is 0, as that 0 leaves a zoom curve.
 */
const isZero = (value: unknown): boolean => {
  if (!Array.isArray(value)) return value === 0;
  const [operator] = value;
  if (operator === "*") return value.includes(0);
  const first =
    operator === "step" ? 2 : String(operator).startsWith("interpolate") ? 4 : undefined;
  return (
    first !== undefined &&
    value.length > first &&
    value.every((item, at) => at < first || at % 2 === 1 || item === 0)
  );
};

const readDash = (value: unknown): number[] | undefined => {
  const list = Array.isArray(value) && value[0] === "literal" ? value[1] : value;
  return Array.isArray(list) && list.length > 1 && list.length <= 10 && list.every(isNumber)
    ? list.map((n) => Math.max(0, n))
    : undefined;
};

// ------------------------------------------------------------ sizes

/** A circle radius or line width that follows a number: the size at each of a few values. */
interface SizeRule {
  attribute: string;
  values: number[];
  sizes: number[];
  signature: string;
}

/** Rows of one size rule, at most. */
const MAX_SIZES = 5;

const isLinear = (type: unknown) =>
  Array.isArray(type) && type.length === 1 && type[0] === "linear";

/** `["-", a, b]` of two numbers. */
const difference = (value: unknown): [unknown, unknown] | null =>
  Array.isArray(value) && value.length === 3 && value[0] === "-" ? [value[1], value[2]] : null;

/**
 * The visual editor's size by area (styles/model.ts): the square root of the
 * value's place between two ends, as the input of an `interpolate` from 0 to 1.
 */
function readPlace(input: unknown): { attribute: string; min: number; max: number } | null {
  if (!Array.isArray(input) || input.length !== 2 || input[0] !== "sqrt") return null;
  const held: unknown = input[1];
  if (!Array.isArray(held) || held.length !== 3 || held[0] !== "max" || held[1] !== 0) return null;
  const place: unknown = held[2];
  if (!Array.isArray(place) || place.length !== 3 || place[0] !== "/") return null;
  const [above, range] = [difference(place[1]), difference(place[2])];
  if (!above || !range) return null;
  const attribute = attributeOf(above[0]);
  const [max, min] = range;
  if (attribute === null || !isNumber(min) || !isNumber(max) || above[1] !== min || !(max > min)) {
    return null;
  }
  return { attribute, min, max };
}

/** A value between two ends that reads well: two digits, when that is still between them. */
function between(from: number, to: number): number {
  const middle = (from + to) / 2;
  const round = Number(middle.toPrecision(2));
  return round > from && round < to ? round : middle;
}

/**
 * A size that follows a number in the data: an `interpolate` over an attribute,
 * straight or by area, also as the output of a zoom curve, where the legend
 * shows the highest zoom. Null for a constant and for anything else.
 */
function readSize(value: unknown): SizeRule | null {
  if (!Array.isArray(value) || value[0] !== "interpolate") return null;
  const [, type, input, ...rest] = value;
  if (Array.isArray(input) && input[0] === "zoom") return readSize(rest.at(-1));
  if (!isLinear(type)) return null;
  const stops = readStops(rest, (size) => (isNumber(size) && size >= 0 ? String(size) : null));
  if (!stops || stops.values.length < 2) return null;
  const sizes = stops.outputs.map(Number);
  const rule = (attribute: string, values: number[], shown: number[]): SizeRule => ({
    attribute,
    values,
    sizes: shown,
    signature: JSON.stringify([attribute, values]),
  });
  const place = readPlace(input);
  const [first, last] = [sizes[0] as number, sizes.at(-1) as number];
  if (place) {
    if (stops.values.length !== 2 || stops.values[0] !== 0 || stops.values[1] !== 1) return null;
    const middle = between(place.min, place.max);
    const at = Math.sqrt((middle - place.min) / (place.max - place.min));
    return rule(
      place.attribute,
      [place.min, middle, place.max],
      [first, first + (last - first) * at, last],
    );
  }
  const attribute = attributeOf(input);
  if (attribute === null) return null;
  const { values } = stops;
  if (values.length === 2) {
    const [min, max] = values as [number, number];
    const middle = between(min, max);
    const at = (middle - min) / (max - min);
    return rule(attribute, [min, middle, max], [first, first + (last - first) * at, last]);
  }
  // A curve with more stops: its own stops, spread evenly when there are many.
  const count = Math.min(MAX_SIZES, values.length);
  const picked = Array.from({ length: count }, (_, index) =>
    Math.round((index * (values.length - 1)) / (count - 1)),
  );
  return rule(
    attribute,
    picked.map((at) => values[at] as number),
    picked.map((at) => sizes[at] as number),
  );
}

// ------------------------------------------------------------ parts and shapes

type Geometry = "Point" | "LineString" | "Polygon";

/** One colour of a shape, with how a swatch is drawn from it. */
interface Stripe {
  rule: Rule;
  width: number;
  opacity: number;
  dash?: number[];
  round?: true;
}

/** One drawn shape: a style layer, with the outline or casing that belongs to it. */
interface Shape {
  id: string;
  /** What its row is called when the style gives it a name; else its id. */
  name?: string;
  kind: "fill" | "line" | "circle" | "icon" | "heatmap" | "relief";
  /** Which features it draws, apart from their geometry type. */
  features: string;
  geometry: Set<Geometry> | null;
  zooms: [number, number];
  /** The fill, circle, icon (its colour), relief or heatmap; null for an outline alone. */
  main: { rule: Rule; opacity: number; radius: number } | null;
  /** A circle's, also when only its outline is drawn. */
  radius?: number;
  image?: Rule;
  /** A line's strokes from the bottom; a fill's or circle's one outline. */
  strokes: Stripe[];
  /** A circle's radius or a line's width, when a number in the data decides it. */
  size?: SizeRule;
}

const GEOMETRY_NAMES = new Set(["Point", "LineString", "Polygon"]);

/** The geometry types a filter asks for, when that is all it does; else null. */
function geometryTypes(filter: unknown): Set<Geometry> | null {
  if (!Array.isArray(filter)) return null;
  const [operator, input, ...rest] = filter;
  const isType =
    input === "$type" ||
    (Array.isArray(input) && input.length === 1 && input[0] === "geometry-type");
  if (!isType || (operator !== "==" && operator !== "in")) return null;
  const [first] = rest;
  const names: unknown[] =
    operator === "in" && Array.isArray(first) && first[0] === "literal" && Array.isArray(first[1])
      ? first[1]
      : rest;
  const types = names.map((name) => String(name).replace(/^Multi/, ""));
  return types.length > 0 && types.every((type) => GEOMETRY_NAMES.has(type))
    ? new Set(types as Geometry[])
    : null;
}

/** A filter split into its geometry types and the rest. */
function splitFilter(filter: unknown): { geometry: Set<Geometry> | null; rest: string } {
  const own = geometryTypes(filter);
  if (own) return { geometry: own, rest: "" };
  if (Array.isArray(filter) && filter[0] === "all") {
    const conditions = filter.slice(1);
    const at = conditions.findIndex((condition) => geometryTypes(condition) !== null);
    if (at !== -1) {
      const others = conditions.filter((_, index) => index !== at);
      return {
        geometry: geometryTypes(conditions[at]),
        rest:
          others.length === 0
            ? ""
            : JSON.stringify(others.length === 1 ? others[0] : ["all", ...others]),
      };
    }
  }
  return { geometry: null, rest: filter === undefined ? "" : JSON.stringify(filter) };
}

/** MapLibre's own ramp, for a heatmap without one. */
const HEATMAP_DEFAULT = [
  ...["interpolate", ["linear"], ["heatmap-density"], 0, "rgba(0,0,255,0)", 0.1, "royalblue"],
  ...[0.3, "cyan", 0.5, "lime", 0.7, "yellow", 1, "red"],
];

/** A heatmap's ramp, over its density. */
function readHeatmap(value: unknown): Rule {
  const ramp = value === undefined ? HEATMAP_DEFAULT : value;
  if (!Array.isArray(ramp) || !INTERPOLATE.has(ramp[0])) return UNKNOWN;
  if (!Array.isArray(ramp[2]) || ramp[2][0] !== "heatmap-density") return UNKNOWN;
  const stops = readStops(ramp.slice(3), readColor);
  if (!stops || stops.values.length < 2) return UNKNOWN;
  const bent = bendRamp(ramp[0], ramp[1], stops);
  return bent ? gradient(null, "heatmap", bent) : UNKNOWN;
}

/** What one style layer draws; null when it has no place in a legend. */
function readShape(layer: StyleLayer, idPrefix: string, step: number): Shape | null {
  const paint = isObject(layer.paint) ? layer.paint : {};
  const layout = isObject(layer.layout) ? layer.layout : {};
  const { type } = layer;
  const { geometry, rest } = splitFilter(layer.filter);
  const name = isObject(layer.metadata) ? layer.metadata[DRAWING_NAME_KEY] : undefined;
  const base = {
    id: idPrefix && layer.id.startsWith(idPrefix) ? layer.id.slice(idPrefix.length) : layer.id,
    ...(isText(name) && { name }),
    features: JSON.stringify([layer["source-layer"] ?? null, rest]),
    geometry,
    zooms: [
      isNumber(layer.minzoom) ? layer.minzoom : 0,
      isNumber(layer.maxzoom) ? layer.maxzoom : 24,
    ] as [number, number],
    strokes: [] as Stripe[],
  };
  const color = (property: string, fallback = "#000000") =>
    readRule(paint[property] ?? fallback, readColor);
  const number = (property: string, fallback: number) => readNumber(paint[property], fallback);
  const isOff = (property: string) => isZero(paint[property]);

  switch (type) {
    case "fill":
    case "fill-extrusion": {
      const pattern = paint[`${type}-pattern`] !== undefined;
      const rule = pattern ? UNKNOWN : color(`${type}-color`);
      const opacity = number(`${type}-opacity`, 1);
      if (type === "fill" && paint["fill-outline-color"] !== undefined && !pattern) {
        if (!isOff("fill-opacity")) {
          base.strokes.push({ rule: color("fill-outline-color"), width: 1, opacity });
        }
      }
      // A fill that is there to be clicked: only its outline is seen.
      const main = isOff(`${type}-opacity`) ? null : { rule, opacity, radius: 0 };
      return { ...base, kind: "fill", main };
    }
    case "line": {
      if (isOff("line-opacity") || isOff("line-width")) return null;
      const special = paint["line-pattern"] !== undefined || paint["line-gradient"] !== undefined;
      const dash = readDash(paint["line-dasharray"]);
      base.strokes.push({
        rule: special ? UNKNOWN : color("line-color"),
        width: number("line-width", 1),
        opacity: number("line-opacity", 1),
        ...(dash ? { dash } : {}),
        ...(dash && layout["line-cap"] === "round" ? { round: true } : {}),
      });
      const size = special ? null : readSize(paint["line-width"]);
      return { ...base, kind: "line", main: null, ...(size ? { size } : {}) };
    }
    case "circle": {
      const width = number("circle-stroke-width", 0);
      const radius = number("circle-radius", 5);
      const size = readSize(paint["circle-radius"]);
      if (width > 0 && !isOff("circle-stroke-opacity")) {
        base.strokes.push({
          rule: color("circle-stroke-color"),
          width,
          opacity: number("circle-stroke-opacity", 1),
        });
      }
      return {
        ...base,
        kind: "circle",
        main: isOff("circle-opacity")
          ? null
          : {
              rule: color("circle-color"),
              opacity: number("circle-opacity", 1),
              radius,
            },
        radius,
        ...(size ? { size } : {}),
      };
    }
    case "symbol": {
      // Labels alone have no legend.
      if (layout["icon-image"] === undefined || isOff("icon-opacity")) return null;
      const image = readRule(layout["icon-image"], readImage);
      if (image.kind === "constant" && image.output === "") return null;
      const rule = image.kind === "unknown" ? UNKNOWN : color("icon-color");
      return {
        ...base,
        kind: "icon",
        image,
        main: { rule, opacity: number("icon-opacity", 1), radius: 0 },
      };
    }
    case "heatmap":
      if (isOff("heatmap-opacity")) return null;
      return {
        ...base,
        kind: "heatmap",
        main: {
          rule: readHeatmap(paint["heatmap-color"]),
          opacity: number("heatmap-opacity", 1),
          radius: 0,
        },
      };
    case "color-relief": {
      const value = paint["color-relief-color"];
      if (value === undefined || isOff("color-relief-opacity")) return null;
      const rule = readRule(value, readColor, { step });
      return {
        ...base,
        kind: "relief",
        main: { rule, opacity: number("color-relief-opacity", 1), radius: 0 },
      };
    }
    default:
      return null;
  }
}

const rulesOf = (shape: Shape): Rule[] => [
  ...(shape.image ? [shape.image] : []),
  ...(shape.main ? [shape.main.rule] : []),
  ...shape.strokes.map((stroke) => stroke.rule),
];

/** The rule that gives the shape its rows: the one that varies, or the first. */
function leadingRule(shape: Shape): Rule {
  const own = shape.image ?? shape.main?.rule;
  if (own?.kind === "unknown") return UNKNOWN;
  if (shape.kind === "line" && shape.strokes.at(-1)?.rule.kind === "unknown") return UNKNOWN;
  const rules = rulesOf(shape);
  // A casing's rule gives way to its line's.
  if (shape.kind === "line") rules.reverse();
  return rules.find((rule) => "signature" in rule) ?? rules[0] ?? UNKNOWN;
}

/** With a gradient's colours, which one bar can show only once. */
const drawnAs = (rule: Rule) =>
  rule.kind === "gradient"
    ? JSON.stringify([rule.signature, rule.outputs, rule.noData])
    : signatureOf(rule);

const signatureOf = (rule: Rule) => ("signature" in rule ? rule.signature : rule.kind);

const overlap = (a: Shape, b: Shape) => a.zooms[0] < b.zooms[1] && b.zooms[0] < a.zooms[1];

/** Two rules can share rows: one does not vary, or both vary alike. */
function compatible(a: Rule, b: Rule): boolean {
  return a.kind === "constant" || b.kind === "constant" || signatureOf(a) === signatureOf(b);
}

/** The style layers as shapes, with outlines and casings joined to what they belong to. */
function joinShapes(parts: Shape[]): Shape[] {
  const fills = parts.filter((part) => part.kind === "fill");
  const shapes: Shape[] = [];
  for (const part of parts) {
    const [stroke] = part.strokes;
    if (part.kind !== "line" || !stroke) {
      shapes.push(part);
      continue;
    }
    const same = (other: Shape) => other.features === part.features && overlap(other, part);
    const covers = (shape: Shape, type: Geometry) => !shape.geometry || shape.geometry.has(type);
    const fill = fills.find(
      (item) =>
        same(item) &&
        covers(item, "Polygon") &&
        covers(part, "Polygon") &&
        stroke.rule.kind !== "unknown" &&
        ((!item.main && item.strokes.length === 0) || compatible(leadingRule(item), stroke.rule)),
    );
    if (fill) {
      const [current] = fill.strokes;
      // The outline that varies says more than one that does not.
      if (!current || !("signature" in current.rule) || "signature" in stroke.rule) {
        fill.strokes = [stroke];
      }
      // It may draw the lines of a mixed layer too.
      if (!covers(part, "LineString") || !(part.geometry || fill.geometry)) continue;
    }
    const onlyPolygons = part.geometry?.size === 1 && part.geometry.has("Polygon");
    const line = shapes.find(
      (item) =>
        item.kind === "line" &&
        same(item) &&
        sameGeometry(item, part) &&
        compatible(leadingRule(item), stroke.rule),
    );
    if (line) {
      line.strokes.push(stroke);
      line.id = part.id;
      if (part.name === undefined) delete line.name;
      else line.name = part.name;
    } else {
      shapes.push({
        ...part,
        kind: onlyPolygons && stroke.rule.kind !== "unknown" ? "fill" : "line",
        strokes: [stroke],
      });
    }
  }
  // Without a fill or an outline of its own, nothing is seen.
  return shapes.filter((shape) => shape.main || shape.strokes.length > 0);
}

const sameGeometry = (a: Shape, b: Shape) =>
  [...(a.geometry ?? [])].sort().join() === [...(b.geometry ?? [])].sort().join();

// ------------------------------------------------------------ shapes → symbols

/** The rule's output for row `index` of the shape's rows; null when it follows another rule. */
function outputAt(rule: Rule, index: number, signature: string): string | null {
  if (rule.kind === "constant") return rule.output;
  if (rule.kind === "classes" && rule.signature === signature) return rule.outputs[index] ?? null;
  if (rule.kind === "gradient" && rule.signature === signature) return rule.noData;
  return null;
}

/** The shape's picture in row `index`; null when it draws nothing there. */
function symbolAt(shape: Shape, index: number, opacity: number): LegendSymbol | null {
  const lead = leadingRule(shape);
  if (lead.kind === "unknown") return { kind: "unknown" };
  const signature = signatureOf(lead);
  const shown = (own: number) => Math.min(1, Math.max(MIN_OPACITY, own * opacity));
  const strokes = shape.strokes.flatMap((stripe): Stroke[] => {
    const color = outputAt(stripe.rule, index, signature);
    if (color === null || isTransparent(color) || stripe.width <= 0) return [];
    const { width, dash, round } = stripe;
    return [
      {
        color,
        width,
        opacity: shown(stripe.opacity),
        ...(dash ? { dash } : {}),
        ...(round ? { round } : {}),
      },
    ];
  });
  if (shape.kind === "line") {
    return strokes.length > 0 ? { kind: "line", strokes } : null;
  }
  const last = strokes.at(-1);
  const outline = last ? { outline: last } : {};
  const { main } = shape;
  const color = main ? outputAt(main.rule, index, signature) : null;
  if (shape.kind === "icon") {
    const image = shape.image ? outputAt(shape.image, index, signature) : null;
    if (!image) return null;
    return { kind: "icon", image, color, opacity: shown(main?.opacity ?? 1) };
  }
  const seen = main !== null && !(color !== null && isTransparent(color));
  if (!seen && !last) return null;
  if (seen && color === null) return { kind: "unknown" };
  const inside = { color: seen ? color : null, opacity: seen ? shown(main.opacity) : 1 };
  return shape.kind === "circle"
    ? { kind: "circle", ...inside, radius: shape.radius ?? 5, ...outline }
    : { kind: "fill", ...inside, ...outline };
}

/** The shapes' pictures in one row, without repeats, and not more than fit. */
function symbolsAt(shapes: Shape[], index: number, opacity: number): LegendSymbol[] {
  const symbols = new Map<string, LegendSymbol>();
  for (const shape of shapes) {
    const symbol = symbolAt(shape, index, opacity);
    if (symbol) symbols.set(JSON.stringify(symbol), symbol);
    if (symbols.size === MAX_SYMBOLS) break;
  }
  return [...symbols.values()];
}

// ------------------------------------------------------------ the legend

/** Shapes that share their rows. */
interface Group {
  lead: Rule;
  drawn: string;
  shapes: Shape[];
}

function groupShapes(shapes: Shape[]): Group[] {
  const groups: Group[] = [];
  for (const shape of shapes) {
    const lead = leadingRule(shape);
    const varies = "signature" in lead;
    const drawn = drawnAs(lead);
    const group = groups.find((item) => {
      const [first] = item.shapes;
      if (!first || first.features !== shape.features) return false;
      if (varies) return item.drawn === drawn;
      return !("signature" in item.lead) && overlap(first, shape);
    });
    if (group) group.shapes.push(shape);
    else groups.push({ lead, drawn, shapes: [shape] });
  }
  return groups;
}

function build(input: LegendInput): Legend | null {
  const { idPrefix = "", settings, fields = [], opacity = 1, locale } = input;
  if (opacity <= 0) return null;
  const all = input.layers
    .slice(0, MAX_LAYERS)
    .filter((layer) => isObject(layer) && typeof layer.id === "string");
  const isHidden = (layer: StyleLayer) =>
    isObject(layer.layout) && layer.layout.visibility === "none";
  const leftOut = (layer: StyleLayer) =>
    isObject(layer.metadata) && layer.metadata[IN_LEGEND_KEY] === false;
  const shown =
    input.switchedOff && all.every(isHidden) ? all : all.filter((layer) => !isHidden(layer));
  const drawn = shown.filter((layer) => !leftOut(layer));
  const parts = drawn.flatMap((layer) => readShape(layer, idPrefix, input.valueStep ?? 0) ?? []);
  const joined = joinShapes(parts);
  const groups = groupShapes(joined).filter(
    // One colour that is not seen is no row, and leaves another's title alone.
    ({ lead, shapes }) => "signature" in lead || symbolsAt(shapes, 0, opacity).length > 0,
  );
  // A style of several drawings (D-229) is listed as its form lists them: the one
  // on top first, each group where its top shape is. Other styles keep their order.
  const listed = joined.some((shape) => shape.name !== undefined);
  if (listed) {
    const top = (group: Group) => Math.max(...group.shapes.map((shape) => joined.indexOf(shape)));
    groups.sort((a, b) => top(b) - top(a));
  }

  const labels = settings?.labels ?? {};
  let left = MAX_ROWS;
  let more = 0;
  /** Takes a place in the legend; false when it is full. */
  const place = () => {
    if (left > 0) left -= 1;
    else {
      more += 1;
      return false;
    }
    return true;
  };
  const row = (key: string, label: () => string | null, symbols: LegendSymbol[]): LegendRow[] => {
    if (symbols.length === 0 || !place()) return [];
    const text = label();
    const own = Object.hasOwn(labels, key) ? labels[key] : undefined;
    return [{ key, label: own || text, defaultLabel: text, symbols }];
  };
  const fieldOf = (attribute: string | null) =>
    attribute === null ? undefined : fields.find((field) => field.name === attribute);
  const headingOf = (attribute: string | null) => fieldOf(attribute)?.label || attribute;

  const format = locale === undefined ? {} : { locale };
  const blocks: LegendBlock[] = [];
  /**
   * The rows of layers with one colour each, together in one block; in a style of
   * several drawings only those next to each other, so that the order stays.
   */
  let plain: LegendRow[] | null = null;
  const push = (block: LegendBlock) => {
    blocks.push(block);
    if (listed) plain = null;
  };
  /** The rows of each size rule, which a circle and a line may share. */
  const sized = new Map<string, LegendRow[]>();
  /** The block that explains the colours by an attribute. */
  const coloured = new Map<string, LegendBlock>();
  for (const { lead, shapes } of groups) {
    if (lead.kind === "classes") {
      const field = fieldOf(lead.input.attribute);
      const limit = limitText(
        lead.keys.flatMap((key) => (key.kind === "class" ? [key.start, key.end] : [])),
        field,
        format,
      );
      const text = (value: string | number, bound?: boolean) =>
        bound ? limit(Number(value)) : formatLine(value, field, format);
      const rows = lead.keys.flatMap((key, index) => {
        const values = key.kind === "other" ? lead.keys.flatMap(valuesOf) : valuesOf(key);
        return row(keyOf(key), () => labelOf(key, text), symbolsAt(shapes, index, opacity)).map(
          (made) => (key.kind === "class" ? made : { ...made, values }),
        );
      });
      if (rows.length > 0) {
        const block: LegendBlock = { kind: "rows", heading: headingOf(lead.input.attribute), rows };
        push(block);
        if (lead.input.attribute !== null) coloured.set(lead.input.attribute, block);
      }
    } else if (lead.kind === "gradient") {
      if (!place()) continue;
      const heatmap = shapes[0]?.kind === "heatmap";
      const text = limitText(
        [...lead.values, ...(lead.stops ?? [])],
        fieldOf(lead.attribute),
        format,
      );
      const block: LegendBlock = {
        kind: "gradient",
        // A heat map's ramp is over no field: among other drawings, its own says what it is.
        heading:
          headingOf(lead.attribute) ??
          (groups.length > 1 && heatmap ? (shapes.at(-1)?.name ?? null) : null),
        gradient: gradientOf(lead, shapes[0], opacity, heatmap ? null : text),
      };
      push(block);
      if (lead.attribute !== null) coloured.set(lead.attribute, block);
      if (lead.noData !== null) {
        const rows = row("nodata", () => "No data", symbolsAt(shapes, 0, opacity));
        if (rows.length > 0) push({ kind: "rows", heading: null, rows });
      }
    } else {
      const id = shapes[0]?.id ?? "";
      // The top one names the row, as it is the one seen.
      const name = shapes.at(-1)?.name ?? shapes[0]?.name ?? id;
      // What is drawn in graded sizes is shown by its size rows alone.
      const symbols = symbolsAt(
        shapes.filter((shape) => !shape.size),
        0,
        opacity,
      );
      const rows =
        groups.length === 1
          ? row("single", () => null, symbols)
          : row(`layer:${id}`, () => name, symbols);
      if (rows.length > 0) {
        if (plain) plain.push(...rows);
        else {
          push({ kind: "rows", heading: null, rows });
          plain = rows;
        }
      }
    }
    // Sizes that carry a value: a few graded circles or lines, with their values.
    for (const shape of shapes) {
      const { size } = shape;
      if (!size) continue;
      const pictures = sizeSymbols(shape, size, opacity);
      const known = sized.get(size.signature);
      if (known) {
        known.forEach((made, index) => {
          const picture = pictures[index];
          if (picture && made.symbols.length < MAX_SYMBOLS) made.symbols.push(picture);
        });
        continue;
      }
      const text = limitText(size.values, fieldOf(size.attribute), format);
      const end = size.values.length - 1;
      const rows = size.values.flatMap((value, index) => {
        const picture = pictures[index];
        const label = () =>
          index === 0
            ? `${text(value)} or less`
            : index === end
              ? `${text(value)} or more`
              : text(value);
        return picture ? row(`size:${value}`, label, [picture]) : [];
      });
      if (rows.length === 0) continue;
      sized.set(size.signature, rows);
      const heading = headingOf(size.attribute);
      // One field for colour and size: two lists under one name would read as a mistake.
      const colour = coloured.get(size.attribute);
      if (colour) colour.heading = `${heading}, by colour`;
      push({ kind: "rows", heading: colour ? `${heading}, by size` : heading, rows });
    }
  }

  const [first] = blocks;
  if (!first) return null;
  if (settings?.title) {
    const only = first.kind === "rows" && first.rows[0]?.key === "single" ? first.rows[0] : null;
    if (only) only.label = settings.title;
    else first.heading = settings.title;
  }
  return more > 0 ? { blocks, more } : { blocks };
}

/** In the colour of what has one colour; else grey, as the colour says something else. */
const SIZE_COLOR = "#6b7280";
/** A line's widest swatch (swatch.ts). */
const MAX_LINE = 9;

/** The shape at each of its rule's sizes, drawn to fit a swatch, in proportion. */
function sizeSymbols(shape: Shape, size: SizeRule, opacity: number): LegendSymbol[] {
  const plain = "signature" in leadingRule(shape) ? null : symbolAt(shape, 0, opacity);
  const largest = Math.max(...size.sizes);
  if (shape.kind === "line") {
    const stroke = plain?.kind === "line" ? plain.strokes.at(-1) : undefined;
    const scale = Math.min(1, MAX_LINE / Math.max(1, largest));
    return size.sizes.map((width) => ({
      kind: "line",
      strokes: [
        {
          color: stroke?.color ?? SIZE_COLOR,
          opacity: stroke?.opacity ?? 1,
          ...(stroke?.dash ? { dash: stroke.dash } : {}),
          ...(stroke?.round ? { round: stroke.round } : {}),
          width: Math.max(1, width * scale),
        },
      ],
    }));
  }
  const circle: LegendSymbol & { kind: "circle" } =
    plain?.kind === "circle" ? plain : { kind: "circle", color: SIZE_COLOR, opacity: 1, radius: 0 };
  // As large as a swatch draws a circle (swatch.ts).
  const room = 7.5 - (circle.outline ? outlineWidth(circle.outline) : 0);
  const scale = Math.min(1, room / Math.max(1, largest));
  return size.sizes.map((radius) => ({ ...circle, radius: Math.max(2, radius * scale) }));
}

function valuesOf(key: ClassKey): (string | number | null)[] {
  if (key.kind === "values") return key.values;
  return key.kind === "nodata" ? [null] : [];
}

function keyOf(key: ClassKey): string {
  switch (key.kind) {
    case "values":
      return `value:${key.values[0]}`;
    case "class":
      return `class:${key.start ?? ""}`;
    default:
      return key.kind;
  }
}

/** `text` with `bound` is for the ends of a class. */
function labelOf(key: ClassKey, text: (value: string | number, bound?: boolean) => string): string {
  switch (key.kind) {
    case "values": {
      const named = key.values.slice(0, MAX_VALUES).map((value) => text(value).trim() || "(empty)");
      const more = key.values.length - named.length;
      return named.join(", ") + (more > 0 ? ` and ${more} more` : "");
    }
    case "other":
      return "Other";
    case "nodata":
      return "No data";
    case "class":
      if (key.start === null)
        return key.end === null ? "Any value" : `Less than ${text(key.end, true)}`;
      return key.end === null
        ? `${text(key.start, true)} or more`
        : `${text(key.start, true)} to ${text(key.end, true)}`;
  }
}

/** The field for the ends of a range: a choice's label (D-180) names one value, not a limit. */
function withoutLabels(field: FieldView | undefined): FieldView | undefined {
  if (!field?.rules) return field;
  const { rules: _, ...rest } = field;
  return rest;
}

/** More digits than a person types: the number was worked out, or kept as a 4-byte one. */
const MANY_DIGITS = 9;

/**
 * Writes the limits of classes, colours and sizes. One worked out from the data, such as
 * 8.6099996566772, is written as the style form does, 8.61; with more digits where two
 * would read the same. Only its text: the features stay in their classes.
 */
function limitText(
  limits: readonly (number | null)[],
  field: FieldView | undefined,
  options: FormatOptions,
): (value: number) => string {
  const plain = withoutLabels(field);
  const write = (value: number) => formatField(value, plain, options).text;
  // The field says how many decimals: rounding first could round twice.
  if (plain?.format?.decimals !== undefined) return write;
  const values = [...new Set(limits.filter((limit) => limit !== null))];
  for (let digits = 6; digits < 17; digits += 1) {
    const short = new Map(values.map((value) => [value, shortNumber(value, digits)]));
    if (new Set(short.values()).size === values.length) {
      return (value) => write(short.get(value) ?? value);
    }
  }
  return write;
}

/** To so many digits, but never fewer than the whole part has. A number of few digits stays. */
function shortNumber(value: number, digits: number): number {
  const written = value.toExponential().split("e")[0]?.replace(/\D/g, "") ?? "";
  if (Number.isInteger(value) || written.length <= MANY_DIGITS) return value;
  const whole = Math.trunc(Math.abs(value)).toString().length;
  return Number(value.toPrecision(Math.max(digits, Math.min(whole, 17))));
}

/** A colour's part of the bar is too small to see below this share of an even one. */
const TOO_SMALL = 0.25;

/**
 * Where a value stands on a bar on which the stops are spaced evenly; null where
 * their values are even enough for a bar that is true to them.
 */
function evenPlaces(stops: readonly number[]): ((value: number) => number) | null {
  const parts = stops.length - 1;
  const whole = (stops.at(-1) as number) - (stops[0] as number);
  const gaps = stops.slice(1).map((stop, index) => stop - (stops[index] as number));
  if (parts < 2 || !gaps.every((gap) => gap > 0)) return null;
  if ((Math.min(...gaps) / whole) * parts >= TOO_SMALL) return null;
  return (value) => {
    const next = stops.findIndex((stop) => stop > value);
    const at = next === -1 ? parts - 1 : Math.max(0, next - 1);
    return Math.min(1, (at + (value - (stops[at] as number)) / (gaps[at] as number)) / parts);
  };
}

/** `text` is null for a heatmap, whose density has no number to show. */
function gradientOf(
  rule: Rule & { kind: "gradient" },
  shape: Shape | undefined,
  opacity: number,
  text: ((value: number) => string) | null,
): LegendGradient {
  const from = rule.values[0] as number;
  const to = rule.values.at(-1) as number;
  const parts = shape ? [...(shape.main ? [shape.main] : []), ...shape.strokes] : [];
  const own = parts.findLast((part) => part.rule === rule)?.opacity ?? 1;
  const place = text && rule.stops ? evenPlaces(rule.stops) : null;
  return {
    stops: rule.values.map((value, index) => ({
      at: place ? place(value) : (value - from) / (to - from),
      color: rule.outputs[index] as string,
    })),
    from: text ? text(from) : "Low",
    to: text ? text(to) : "High",
    opacity: Math.min(1, Math.max(MIN_OPACITY, own * opacity)),
    ...(place &&
      text &&
      rule.stops && {
        marks: rule.stops.map((value) => ({ at: place(value), text: text(value) })),
      }),
  };
}
