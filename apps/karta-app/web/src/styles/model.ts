/**
 * The visual style editor's model and the pure functions around it (D-062).
 *
 * The model is stored in a style's `metadata["karta:editor"]`; the server keeps
 * it as opaque JSON. The MapLibre layers are always written from the model, so
 * the model is the truth for a visual style and the layers follow from it.
 *
 * - `modelToLayers` writes the layers for a geometry family:
 *   point → circle (or a symbol with an icon), line → line,
 *   polygon → fill + outline, geometry → all of them with geometry-type filters;
 *   plus a symbol layer for labels.
 * - `inferModel` reads a simple model from a style without `karta:editor` when it
 *   is clearly one of the four starting styles (packages/schemas/styles).
 */
import type { StyleLayer, StyleSpec } from "../api/types.ts";
import { classColors, type RampName } from "./colors.ts";

export const EDITOR_KEY = "karta:editor";

export type GeometryFamily = "point" | "line" | "polygon" | "geometry";

export type CategoryValue = string | number;

export interface Category {
  value: CategoryValue;
  color: string;
}

export interface CategorizedSettings {
  attribute: string;
  categories: Category[];
  /** For every value not listed (and for no value). */
  otherColor: string;
}

export type BreakMethod = "equalInterval" | "quantile";

export interface GraduatedSettings {
  attribute: string;
  method: BreakMethod;
  /** 2 to 10. */
  classes: number;
  ramp: RampName;
  /** The edges between classes from the stats endpoint: `classes - 1` numbers. */
  breaks: number[];
  /** One colour per class. */
  colors: string[];
  /** For features without a value. */
  noDataColor: string;
}

export interface LabelSettings {
  attribute: string;
  /** A font-stack name from the assembled style's `metadata["karta:fonts"]`. */
  font: string;
  size: number;
  color: string;
  haloColor: string;
  haloWidth: number;
}

export interface IconSettings {
  /** The sprite set's slug: the icon is `karta-<set>:<name>`. */
  set: string;
  name: string;
  size: number;
}

/**
 * Size from a number: circles and lines are drawn from the smallest size at
 * `min` to the largest at `max`. Values outside are drawn as the nearest end,
 * and features without a value as the smallest.
 */
export interface SizeSettings {
  attribute: string;
  min: number;
  max: number;
  /** Circle radius at `min` and at `max`, by area: the square root of the value's place. */
  radius: [number, number];
  /** Line width at `min` and at `max`, in proportion. */
  width: [number, number];
}

/** Sizes grow from `from` to `to`, where they are `factor` times as large. */
export interface ZoomSettings {
  from: number;
  to: number;
  factor: number;
}

export interface EditorModelV1 {
  version: 1;
  kind: "simple" | "categorized" | "graduated";
  /** The main colour: fill, line or circle. Categorized and graduated styles vary it. */
  color: string;
  /** 0 to 1, of the fill, line or circle. */
  opacity: number;
  /** Polygon outline and circle stroke. */
  strokeColor: string;
  strokeWidth: number;
  lineWidth: number;
  radius: number;
  categorized: CategorizedSettings | null;
  graduated: GraduatedSettings | null;
  label: LabelSettings | null;
  /** Points only, simple styles only: an icon from a sprite set instead of a circle. */
  icon: IconSettings | null;
  /** Remote vector layers only (D-095): the source layer every style layer reads. */
  sourceLayer?: string | null;
  /** Circle radius and line width from a number, instead of `radius` and `lineWidth`. */
  size?: SizeSettings | null;
  /** Radius, widths and the icon grow when zooming in. */
  zoom?: ZoomSettings | null;
}

export type EditorModel = EditorModelV1;

/** Point, MultiPointZ, … → the family of layers that fits it (as the server's styleFamily). */
export function geometryFamily(geometryType: string | null): GeometryFamily {
  if (!geometryType) return "geometry";
  const base = geometryType
    .replace(/(ZM|Z|M)$/, "")
    .replace(/^Multi/, "")
    .toLowerCase();
  if (base === "point") return "point";
  if (base === "linestring" || base === "curve" || base === "compoundcurve") return "line";
  if (base === "polygon" || base === "surface" || base === "curvepolygon") return "polygon";
  return "geometry";
}

export const BUNDLED_FONTS = ["Noto Sans Regular", "Noto Sans Bold", "Noto Sans Italic"];

/** A new simple model in the colours of the starting styles. */
export function defaultModel(family: GeometryFamily): EditorModel {
  return {
    version: 1,
    kind: "simple",
    color: "#2563eb",
    opacity: family === "polygon" || family === "geometry" ? 0.25 : family === "point" ? 0.85 : 1,
    strokeColor: family === "point" ? "#ffffff" : "#1d4ed8",
    strokeWidth: 1,
    lineWidth: 2,
    radius: 5,
    categorized: null,
    graduated: null,
    label: null,
    icon: null,
  };
}

export function defaultLabel(attribute: string, fonts: string[]): LabelSettings {
  return {
    attribute,
    font: fonts[0] ?? BUNDLED_FONTS[0] ?? "Noto Sans Regular",
    size: 12,
    color: "#1f2937",
    haloColor: "#ffffff",
    haloWidth: 1.5,
  };
}

// ------------------------------------------------------------ reading a model

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isColor = (value: unknown): value is string =>
  typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function readLabel(value: unknown): LabelSettings | null {
  if (!isObject(value)) return null;
  const { attribute, font, size, color, haloColor, haloWidth } = value;
  if (typeof attribute !== "string" || typeof font !== "string") return null;
  if (!isNumber(size) || !isColor(color) || !isColor(haloColor) || !isNumber(haloWidth))
    return null;
  return { attribute, font, size, color, haloColor, haloWidth };
}

function readIcon(value: unknown): IconSettings | null {
  if (!isObject(value)) return null;
  const { set, name, size } = value;
  if (typeof set !== "string" || typeof name !== "string" || !isNumber(size)) return null;
  return { set, name, size };
}

function readCategorized(value: unknown): CategorizedSettings | null {
  if (!isObject(value)) return null;
  const { attribute, categories, otherColor } = value;
  if (typeof attribute !== "string" || !Array.isArray(categories) || !isColor(otherColor))
    return null;
  const read: Category[] = [];
  for (const category of categories) {
    if (!isObject(category) || !isColor(category.color)) return null;
    if (typeof category.value !== "string" && !isNumber(category.value)) return null;
    read.push({ value: category.value, color: category.color });
  }
  return { attribute, categories: read, otherColor };
}

function readGraduated(value: unknown): GraduatedSettings | null {
  if (!isObject(value)) return null;
  const { attribute, method, classes, ramp, breaks, colors, noDataColor } = value;
  if (typeof attribute !== "string" || (method !== "equalInterval" && method !== "quantile"))
    return null;
  if (!isNumber(classes) || classes < 2 || classes > 10 || typeof ramp !== "string") return null;
  if (!Array.isArray(breaks) || !breaks.every(isNumber)) return null;
  if (!Array.isArray(colors) || !colors.every(isColor) || !isColor(noDataColor)) return null;
  return {
    attribute,
    method,
    classes,
    ramp: ramp as RampName,
    breaks: breaks as number[],
    colors: colors as string[],
    noDataColor,
  };
}

const isPair = (value: unknown): value is [number, number] =>
  Array.isArray(value) && value.length === 2 && value.every(isNumber);

function readSize(value: unknown): SizeSettings | null {
  if (!isObject(value)) return null;
  const { attribute, min, max, radius, width } = value;
  if (typeof attribute !== "string" || !isNumber(min) || !isNumber(max)) return null;
  if (!isPair(radius) || !isPair(width)) return null;
  return { attribute, min, max, radius: [radius[0], radius[1]], width: [width[0], width[1]] };
}

function readZoom(value: unknown): ZoomSettings | null {
  if (!isObject(value)) return null;
  const { from, to, factor } = value;
  return isNumber(from) && isNumber(to) && isNumber(factor) ? { from, to, factor } : null;
}

/** The model in a style's metadata, or null when there is none or it is not one we can read. */
export function readModel(metadata: StyleSpec["metadata"]): EditorModel | null {
  const value = metadata?.[EDITOR_KEY];
  if (!isObject(value) || value.version !== 1) return null;
  const { kind, color, opacity, strokeColor, strokeWidth, lineWidth, radius } = value;
  if (kind !== "simple" && kind !== "categorized" && kind !== "graduated") return null;
  if (!isColor(color) || !isColor(strokeColor)) return null;
  if (![opacity, strokeWidth, lineWidth, radius].every(isNumber)) return null;
  const model: EditorModel = {
    version: 1,
    kind,
    color,
    opacity: opacity as number,
    strokeColor,
    strokeWidth: strokeWidth as number,
    lineWidth: lineWidth as number,
    radius: radius as number,
    categorized: readCategorized(value.categorized),
    graduated: readGraduated(value.graduated),
    label: readLabel(value.label),
    icon: readIcon(value.icon),
  };
  if (typeof value.sourceLayer === "string" && value.sourceLayer !== "")
    model.sourceLayer = value.sourceLayer;
  const size = readSize(value.size);
  if (size) model.size = size;
  else if (value.size !== undefined && value.size !== null) return null;
  const zoom = readZoom(value.zoom);
  if (zoom) model.zoom = zoom;
  else if (value.zoom !== undefined && value.zoom !== null) return null;
  if (kind === "categorized" && !model.categorized) return null;
  if (kind === "graduated" && !model.graduated) return null;
  return model;
}

// ------------------------------------------------------------ model → layers

const POLYGONS = ["Polygon", "MultiPolygon"];
const LINES = ["LineString", "MultiLineString"];
const POINTS = ["Point", "MultiPoint"];

const geometryFilter = (types: string[]) => ["in", ["geometry-type"], ["literal", types]];

/**
 * `match` labels must be all strings or all (integer) numbers. Integers compare
 * as numbers; anything else compares as text, with the value turned into a string.
 */
function categorizedColor(settings: CategorizedSettings): unknown {
  const seen = new Set<string>();
  const categories = settings.categories.filter((category) => {
    const key = String(category.value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (categories.length === 0) return settings.otherColor;
  // MapLibre's number labels must be integers; anything else compares as text.
  const numeric = categories.every(
    (category) => typeof category.value === "number" && Number.isSafeInteger(category.value),
  );
  const input = numeric ? ["get", settings.attribute] : ["to-string", ["get", settings.attribute]];
  const pairs = categories.flatMap((category) => [
    numeric ? category.value : String(category.value),
    category.color,
  ]);
  return ["match", input, ...pairs, settings.otherColor];
}

/**
 * `step` over the class edges: below the first edge the first colour, from each
 * edge on the next. Edges that do not increase (a quantile on skewed data) are
 * skipped with their class. Features without a value get the no-data colour.
 */
function graduatedColor(settings: GraduatedSettings): unknown {
  const colors = settings.colors;
  const first = colors[0] ?? settings.noDataColor;
  const stops: unknown[] = [];
  let last = Number.NEGATIVE_INFINITY;
  settings.breaks.forEach((edge, index) => {
    const color = colors[index + 1];
    if (color === undefined || !(edge > last)) return;
    stops.push(edge, color);
    last = edge;
  });
  const value = ["get", settings.attribute];
  const step = stops.length > 0 ? ["step", ["to-number", value], first, ...stops] : first;
  return ["case", ["==", value, null], settings.noDataColor, step];
}

/** The main colour as a constant or an expression, for the model's kind. */
export function mainColor(model: EditorModel): unknown {
  if (model.kind === "categorized" && model.categorized) return categorizedColor(model.categorized);
  if (model.kind === "graduated" && model.graduated) return graduatedColor(model.graduated);
  return model.color;
}

/** The `icon-image` name of an icon: `karta-<set slug>:<icon name>` (D-063). */
export const iconImage = (icon: Pick<IconSettings, "set" | "name">) =>
  `karta-${icon.set}:${icon.name}`;

function withFilter(layer: StyleLayer, types: string[] | null): StyleLayer {
  return types ? { ...layer, filter: geometryFilter(types) } : layer;
}

/** Points are drawn with an icon: a simple style with an icon chosen. */
export function usesIcon(model: EditorModel): model is EditorModel & { icon: IconSettings } {
  return model.kind === "simple" && model.icon !== null && model.icon.name !== "";
}

// ------------------------------------------------------------ sizes

export const DEFAULT_ZOOM: ZoomSettings = { from: 6, to: 14, factor: 3 };

/** The size settings that draw: a field is chosen and the range has two ends. */
export function sizeOf(model: EditorModel): SizeSettings | null {
  const size = model.size;
  return size && size.attribute !== "" && size.max > size.min ? size : null;
}

/** The zoom settings that draw: two zooms in order and a factor that changes something. */
export function zoomOf(model: EditorModel): ZoomSettings | null {
  const zoom = model.zoom;
  return zoom && zoom.to > zoom.from && zoom.factor > 0 && zoom.factor !== 1 ? zoom : null;
}

const times = (size: number, factor: number) =>
  factor === 1 ? size : Math.round(size * factor * 100) / 100;

/**
 * The field's value as a number. Without a value, or with one that is no
 * number, it is `min`: the smallest size. Tiles may carry a number as text.
 */
const sizeValue = (size: SizeSettings) => [
  "to-number",
  ["coalesce", ["get", size.attribute], size.min],
  size.min,
];

/**
 * A size that grows with zoom. MapLibre takes `["zoom"]` only in an
 * `interpolate` or `step` at the top of an expression, so the zoom curve is
 * the outside and the size, a number or an expression over the data, is its
 * output at each end.
 */
function byZoom(model: EditorModel, sizeAt: (factor: number) => unknown): unknown {
  const zoom = zoomOf(model);
  if (!zoom) return sizeAt(1);
  return ["interpolate", ["linear"], ["zoom"], zoom.from, sizeAt(1), zoom.to, sizeAt(zoom.factor)];
}

/**
 * The circle radius. From a field it is by area: the radius follows the square
 * root of the value's place in the range, so that a circle's area, which is
 * what the eye compares, follows the value. `interpolate` holds the largest
 * size above the range, and `max` the smallest below it.
 */
export function circleRadius(model: EditorModel): unknown {
  const size = sizeOf(model);
  if (!size) return byZoom(model, (factor) => times(model.radius, factor));
  const place = ["/", ["-", sizeValue(size), size.min], ["-", size.max, size.min]];
  const [smallest, largest] = size.radius;
  return byZoom(model, (factor) => [
    "interpolate",
    ["linear"],
    ["sqrt", ["max", 0, place]],
    0,
    times(smallest, factor),
    1,
    times(largest, factor),
  ]);
}

/** The line width; from a field it is in proportion to the value, held at both ends of the range. */
export function lineWidth(model: EditorModel): unknown {
  const size = sizeOf(model);
  if (!size) return byZoom(model, (factor) => times(model.lineWidth, factor));
  const [smallest, largest] = size.width;
  return byZoom(model, (factor) => [
    "interpolate",
    ["linear"],
    sizeValue(size),
    size.min,
    times(smallest, factor),
    size.max,
    times(largest, factor),
  ]);
}

const strokeWidth = (model: EditorModel) =>
  byZoom(model, (factor) => times(model.strokeWidth, factor));

function pointLayer(model: EditorModel, color: unknown, types: string[] | null): StyleLayer {
  if (usesIcon(model)) {
    return withFilter(
      {
        id: "icon",
        type: "symbol",
        layout: {
          "icon-image": iconImage(model.icon),
          "icon-size": byZoom(model, (factor) => times(model.icon.size, factor)),
          "icon-allow-overlap": true,
        },
        // MapLibre ignores the colour of an icon that is not recolourable (D-149).
        paint: { "icon-color": color, "icon-opacity": model.opacity },
      },
      types,
    );
  }
  const size = sizeOf(model);
  return withFilter(
    {
      id: "circle",
      type: "circle",
      // Small circles over large ones, so that they can still be seen and clicked.
      ...(size ? { layout: { "circle-sort-key": ["-", sizeValue(size)] } } : {}),
      paint: {
        "circle-radius": circleRadius(model),
        "circle-color": color,
        "circle-opacity": model.opacity,
        "circle-stroke-width": strokeWidth(model),
        "circle-stroke-color": model.strokeColor,
      },
    },
    types,
  );
}

function lineLayer(model: EditorModel, color: unknown, types: string[] | null): StyleLayer {
  return withFilter(
    {
      id: "line",
      type: "line",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": color,
        "line-width": lineWidth(model),
        "line-opacity": model.opacity,
      },
    },
    types,
  );
}

function polygonLayers(model: EditorModel, color: unknown, types: string[] | null): StyleLayer[] {
  return [
    withFilter(
      { id: "fill", type: "fill", paint: { "fill-color": color, "fill-opacity": model.opacity } },
      types,
    ),
    withFilter(
      {
        id: "outline",
        type: "line",
        paint: { "line-color": model.strokeColor, "line-width": strokeWidth(model) },
      },
      types,
    ),
  ];
}

function labelLayer(label: LabelSettings, family: GeometryFamily): StyleLayer {
  return {
    id: "label",
    type: "symbol",
    layout: {
      "text-field": ["to-string", ["get", label.attribute]],
      "text-font": [label.font],
      "text-size": label.size,
      ...(family === "line" ? { "symbol-placement": "line" } : {}),
      ...(family === "point" ? { "text-offset": [0, 1.2], "text-anchor": "top" } : {}),
    },
    paint: {
      "text-color": label.color,
      "text-halo-color": label.haloColor,
      "text-halo-width": label.haloWidth,
    },
  };
}

/** The MapLibre layers (without source) a model draws for a geometry family. */
export function modelToLayers(model: EditorModel, family: GeometryFamily): StyleLayer[] {
  const color = mainColor(model);
  const layers: StyleLayer[] = [];
  switch (family) {
    case "point":
      layers.push(pointLayer(model, color, null));
      break;
    case "line":
      layers.push(lineLayer(model, color, null));
      break;
    case "polygon":
      layers.push(...polygonLayers(model, color, null));
      break;
    case "geometry":
      layers.push(
        ...polygonLayers(model, color, POLYGONS),
        lineLayer(model, color, LINES),
        pointLayer(model, color, POINTS),
      );
      break;
  }
  if (model.label?.attribute) layers.push(labelLayer(model.label, family));
  const sourceLayer = model.sourceLayer;
  return sourceLayer ? layers.map((layer) => ({ ...layer, "source-layer": sourceLayer })) : layers;
}

/**
 * The style document a model saves as: its layers, the model under
 * `karta:editor`, and any other metadata the style already had.
 */
export function modelToSpec(
  model: EditorModel,
  family: GeometryFamily,
  metadata?: StyleSpec["metadata"],
): StyleSpec {
  return {
    layers: modelToLayers(model, family),
    metadata: { ...(metadata ?? {}), [EDITOR_KEY]: model },
  };
}

/** The spec without the editor model: what saving from the JSON editor sends (D-062). */
export function withoutModel(spec: StyleSpec): StyleSpec {
  if (!spec.metadata || !(EDITOR_KEY in spec.metadata)) return spec;
  const { [EDITOR_KEY]: _dropped, ...rest } = spec.metadata;
  const result: StyleSpec = { ...spec };
  if (Object.keys(rest).length > 0) result.metadata = rest;
  else delete result.metadata;
  return result;
}

// ------------------------------------------------------------ inferring a model

/** Only these keys may appear on a layer we infer from, so nothing a user added is lost. */
const PLAIN_LAYER_KEYS = new Set(["id", "type", "paint", "layout", "filter"]);

function plainPaint(layer: StyleLayer, allowed: string[]): Record<string, unknown> | null {
  if (Object.keys(layer).some((key) => !PLAIN_LAYER_KEYS.has(key))) return null;
  const paint = layer.paint ?? {};
  if (!isObject(paint)) return null;
  for (const [key, value] of Object.entries(paint)) {
    if (!allowed.includes(key)) return null;
    if (!isNumber(value) && !isColor(value)) return null;
  }
  return paint;
}

const sameFilter = (layer: StyleLayer, types: string[]) =>
  JSON.stringify(layer.filter) === JSON.stringify(geometryFilter(types));

const LINE_LAYOUT = JSON.stringify({ "line-cap": "round", "line-join": "round" });

function layoutIs(layer: StyleLayer, expected: string | null): boolean {
  if (layer.layout === undefined) return expected === null;
  return JSON.stringify(layer.layout) === expected;
}

const num = (value: unknown, fallback: number) => (isNumber(value) ? value : fallback);
const col = (value: unknown, fallback: string) => (isColor(value) ? value.toLowerCase() : fallback);

const CIRCLE_PAINT = [
  "circle-radius",
  "circle-color",
  "circle-opacity",
  "circle-stroke-width",
  "circle-stroke-color",
];

function inferPoint(layer: StyleLayer, base: EditorModel): EditorModel | null {
  if (layer.type !== "circle" || layer.layout !== undefined) return null;
  const paint = plainPaint(layer, CIRCLE_PAINT);
  if (!paint) return null;
  return {
    ...base,
    color: col(paint["circle-color"], base.color),
    radius: num(paint["circle-radius"], base.radius),
    opacity: num(paint["circle-opacity"], 1),
    strokeWidth: num(paint["circle-stroke-width"], 0),
    strokeColor: col(paint["circle-stroke-color"], base.strokeColor),
  };
}

/**
 * A simple model read from a style that has no `karta:editor`, when its layers
 * are clearly one of the four starting styles' shapes with plain colours and
 * numbers (any values); otherwise null and the style stays JSON-only.
 */
export function inferModel(spec: StyleSpec, family: GeometryFamily): EditorModel | null {
  const layers = spec.layers;
  const base = defaultModel(family);
  if (family === "point") {
    const [circle] = layers;
    if (layers.length !== 1 || !circle || circle.id !== "circle" || circle.filter !== undefined)
      return null;
    return inferPoint(circle, base);
  }
  if (family === "line") {
    const [line] = layers;
    if (layers.length !== 1 || !line || line.type !== "line" || line.filter !== undefined)
      return null;
    if (!layoutIs(line, LINE_LAYOUT) && !layoutIs(line, null)) return null;
    const paint = plainPaint(line, ["line-color", "line-width", "line-opacity"]);
    if (!paint) return null;
    return {
      ...base,
      color: col(paint["line-color"], base.color),
      lineWidth: num(paint["line-width"], 1),
      opacity: num(paint["line-opacity"], 1),
    };
  }
  if (family === "polygon") {
    const [fill, outline] = layers;
    if (layers.length !== 2 || !fill || !outline) return null;
    if (fill.type !== "fill" || outline.type !== "line") return null;
    if (fill.filter !== undefined || outline.filter !== undefined) return null;
    if (!layoutIs(fill, null) || !layoutIs(outline, null)) return null;
    const fillPaint = plainPaint(fill, ["fill-color", "fill-opacity"]);
    const linePaint = plainPaint(outline, ["line-color", "line-width"]);
    if (!fillPaint || !linePaint) return null;
    return {
      ...base,
      color: col(fillPaint["fill-color"], base.color),
      opacity: num(fillPaint["fill-opacity"], 1),
      strokeColor: col(linePaint["line-color"], base.strokeColor),
      strokeWidth: num(linePaint["line-width"], 1),
    };
  }
  // geometry: fill (polygons), line (polygons and lines), circle (points).
  const [fill, line, circle] = layers;
  if (layers.length !== 3 || !fill || !line || !circle) return null;
  if (fill.type !== "fill" || line.type !== "line" || circle.type !== "circle") return null;
  if (!sameFilter(fill, POLYGONS) || !sameFilter(line, [...POLYGONS, ...LINES])) return null;
  if (!sameFilter(circle, POINTS)) return null;
  if (!layoutIs(fill, null) || !layoutIs(line, null)) return null;
  const fillPaint = plainPaint(fill, ["fill-color", "fill-opacity"]);
  const linePaint = plainPaint(line, ["line-color", "line-width"]);
  if (!fillPaint || !linePaint) return null;
  const point = inferPoint(circle, base);
  if (!point) return null;
  const lineColor = col(linePaint["line-color"], base.strokeColor);
  const lineWidth = num(linePaint["line-width"], 1);
  return {
    ...point,
    color: col(fillPaint["fill-color"], base.color),
    opacity: num(fillPaint["fill-opacity"], 1),
    // The starting style draws outlines and lines with one layer; the visual
    // style has one for each, starting alike.
    strokeColor: lineColor,
    strokeWidth: lineWidth,
    lineWidth,
  };
}

/** What the visual editor can do with a stored style. */
export type VisualState =
  { kind: "model"; model: EditorModel; inferred: boolean } | { kind: "json-only" };

/**
 * The one `source-layer` all of a remote vector style's layers read, and the
 * spec without it; null when they read several or none.
 */
function splitSourceLayer(spec: StyleSpec): { sourceLayer: string; spec: StyleSpec } | null {
  const names = new Set(spec.layers.map((layer) => layer["source-layer"]));
  const [name] = [...names];
  if (names.size !== 1 || typeof name !== "string" || name === "") return null;
  return {
    sourceLayer: name,
    spec: {
      ...spec,
      layers: spec.layers.map(({ "source-layer": _dropped, ...layer }) => layer as StyleLayer),
    },
  };
}

/**
 * What the visual editor can do with a stored style. `sourceLayers` is set for
 * a remote vector layer, whose style layers name their own `source-layer`.
 */
export function visualState(
  spec: StyleSpec,
  family: GeometryFamily,
  sourceLayers?: string[],
): VisualState {
  const stored = readModel(spec.metadata);
  if (stored) return { kind: "model", model: stored, inferred: false };
  if (spec.metadata && EDITOR_KEY in spec.metadata) return { kind: "json-only" };
  if (sourceLayers !== undefined) {
    const split = splitSourceLayer(spec);
    const inferred = split ? inferModel(split.spec, family) : null;
    return inferred && split
      ? { kind: "model", model: { ...inferred, sourceLayer: split.sourceLayer }, inferred: true }
      : { kind: "json-only" };
  }
  const inferred = inferModel(spec, family);
  return inferred ? { kind: "model", model: inferred, inferred: true } : { kind: "json-only" };
}

// ------------------------------------------------------------ helpers for the form

export { classColors };

/** Categories from the stats values: the most common first, at most `limit`, no nulls. */
export function categoriesFromValues(
  values: { value: string | number | boolean | null }[],
  palette: (index: number) => string,
  limit = 12,
): Category[] {
  const categories: Category[] = [];
  const seen = new Set<string>();
  for (const { value } of values) {
    if (value === null) continue;
    const normalized: CategoryValue = typeof value === "boolean" ? String(value) : value;
    const key = String(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    categories.push({ value: normalized, color: palette(categories.length) });
    if (categories.length >= limit) break;
  }
  return categories;
}

const NUMERIC_TYPES =
  /^(smallint|integer|bigint|int2|int4|int8|int|real|float4|float8|double precision|numeric|decimal)(\(.*\))?$/i;

/** True for attribute types the graduated style can classify. */
export const isNumericType = (type: string) => NUMERIC_TYPES.test(type.trim());
