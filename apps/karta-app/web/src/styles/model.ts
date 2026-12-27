/**
 * The visual style editor's model and the pure functions around it (D-062, D-229).
 *
 * The model is stored in a style's `metadata["karta:editor"]`; the server keeps
 * it as opaque JSON. The MapLibre layers are always written from the model, so
 * the model is the truth for a visual style and the layers follow from it.
 *
 * A model is a list of drawings (version 2, D-229). Each draws the layer's
 * features once: all of them or those of a filter, at all zooms or some. The
 * first in the list is drawn on top. Version 1 held what is now one drawing,
 * and is read as that.
 *
 * - `modelToLayers` writes the layers of each drawing for a geometry family:
 *   point → circle (or a symbol with an icon), line → line,
 *   polygon → fill + outline, geometry → all of them with geometry-type filters;
 *   plus a symbol layer for labels. Labels are written after every shape, so
 *   that no shape covers a label.
 * - `inferModel` reads a model from a style without `karta:editor` when its
 *   layers are plain ones the form can write; else the style is JSON-only.
 *
 * A setting that names a field is called `attribute`, or ends in `Attribute`;
 * a filter's conditions name theirs as `attr`. The server and the worker find
 * and rename fields by those keys (registry/columns.ts, field_names.py), so a
 * new setting needs no change there, only a place in the shared fixture
 * (packages/schemas/rules/fixtures/style_fields.json).
 */
import { HIDE_ALL, type MapFilterLayer, mapFilterExpression } from "@karta/job-types/map-filter";
import type { RowRule } from "@karta/job-types/row-rule";
import type { StyleLayer, StyleSpec } from "../api/types.ts";
import { DRAWING_NAME_KEY, IN_LEGEND_KEY } from "../legend/derive.ts";
import { smoothColor } from "./classes.ts";
import { categoryColor, classColors, type RampName } from "./colors.ts";
import {
  LABEL_KEYS,
  type LabelOptions,
  labelIsKnown,
  labelLayout,
  labelOn,
  labelText,
  readLabelLayout,
  readLabelOptions,
} from "./labels.ts";
import {
  type LineLook,
  type OrderSettings,
  readLook,
  readOrder,
  takeLineSettings,
  withLook,
  withOrder,
} from "./lines.ts";
import {
  DEFAULT_HEAT,
  DEFAULT_RAISED,
  type HeatSettings,
  heatLayer,
  inferRaisedOrHeat,
  type RaisedSettings,
  raisedLayer,
  readHeat,
  readRaised,
} from "./marks.ts";
import { ruleFromExpression } from "./readFilter.ts";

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
  /** Values that a person put back to the others: loading the values again leaves them there (D-233). */
  others?: CategoryValue[];
}

/** `own`: the edges are typed (D-233). */
export type BreakMethod = "equalInterval" | "quantile" | "own";

export interface GraduatedSettings {
  attribute: string;
  method: BreakMethod;
  /** 2 to 10. */
  classes: number;
  ramp: RampName;
  /** The edges between classes, from the stats endpoint or typed: `classes - 1` numbers. */
  breaks: number[];
  /** One colour per class: the ramp's, or changed by hand (classes.ts). */
  colors: string[];
  /** The colour runs evenly between these values, one per colour, instead of in steps (D-233). */
  smooth?: number[] | null;
  /** For features without a value. */
  noDataColor: string;
}

export interface LabelSettings extends LabelOptions {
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

/** What a drawing draws by itself: the settings of version 1, without the source layer. */
export interface DrawingSettings {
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
  /** Circle radius and line width from a number, instead of `radius` and `lineWidth`. */
  size?: SizeSettings | null;
  /** Radius, widths and the icon grow when zooming in. */
  zoom?: ZoomSettings | null;
  /** Dashes, ends, corners, blur and offset of lines (lines.ts, D-232). */
  line?: LineLook | null;
  /** The same of a polygon's outline. */
  outline?: LineLook | null;
  /** Which features lie on top, by a number field. */
  order?: OrderSettings | null;
}

/** The model of 0.9.0 and before: one drawing of every feature. */
export interface EditorModelV1 extends DrawingSettings {
  version: 1;
  /** Remote vector layers only (D-095): the source layer every style layer reads. */
  sourceLayer?: string | null;
}

/**
 * How a drawing marks the features. `shape` is the circle, line or fill of the
 * layer's geometry, `none` draws their labels only, `raised` raises polygons to
 * a height and `heat` draws points as a heat map (marks.ts, D-234).
 */
export type DrawingMark = "shape" | "none" | "raised" | "heat";

/** One drawing of the layer's features (D-229). */
export interface Drawing extends DrawingSettings {
  /**
   * Unique in the style and never changed: the ids of the drawing's MapLibre
   * layers come from it (`layerId`), and the legend, the viewer and feature
   * editing find layers by id.
   */
  id: string;
  /** For people: in the list of drawings and in the legend. */
  name: string;
  mark: DrawingMark;
  /** What `raised` and `heat` draw by; kept while another mark is chosen. */
  raised?: RaisedSettings | null;
  heat?: HeatSettings | null;
  /** Which features it draws: all of them, or those of a filter as a map layer has (D-175). */
  filter: RowRule | null;
  /** Drawn from this zoom on. */
  minZoom?: number | null;
  /** Drawn below this zoom, as MapLibre's `maxzoom`. */
  maxZoom?: number | null;
  /** Whether it is in the legend. */
  legend: boolean;
}

export interface EditorModelV2 {
  version: 2;
  /** The first is drawn on top. At least one, at most `MAX_DRAWINGS`. */
  drawings: Drawing[];
  /** Remote vector layers only (D-095): the source layer every style layer reads. */
  sourceLayer?: string | null;
}

export type EditorModel = EditorModelV2;

export const MAX_DRAWINGS = 8;
/** The id of the drawing whose layers have the plain ids of version 1: `circle`, `fill`, `label`… */
export const MAIN_DRAWING = "main";
export { DRAWING_NAME_KEY, IN_LEGEND_KEY };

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

/** A new simple drawing in the colours of the starting styles. */
export function defaultDrawing(
  family: GeometryFamily,
  id = MAIN_DRAWING,
  name = "Drawing 1",
): Drawing {
  return {
    id,
    name,
    mark: "shape",
    filter: null,
    legend: true,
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

/** A model of these drawings. */
export const modelOf = (...drawings: Drawing[]): EditorModel => ({ version: 2, drawings });

/** A new model: one simple drawing. */
export const defaultModel = (family: GeometryFamily): EditorModel =>
  modelOf(defaultDrawing(family));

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
  return { attribute, font, size, color, haloColor, haloWidth, ...readLabelOptions(value) };
}

function readIcon(value: unknown): IconSettings | null {
  if (!isObject(value)) return null;
  const { set, name, size } = value;
  if (typeof set !== "string" || typeof name !== "string" || !isNumber(size)) return null;
  return { set, name, size };
}

function readCategorized(value: unknown): CategorizedSettings | null {
  if (!isObject(value)) return null;
  const { attribute, categories, otherColor, others } = value;
  if (typeof attribute !== "string" || !Array.isArray(categories) || !isColor(otherColor))
    return null;
  const read: Category[] = [];
  for (const category of categories) {
    if (!isObject(category) || !isColor(category.color)) return null;
    if (typeof category.value !== "string" && !isNumber(category.value)) return null;
    read.push({ value: category.value, color: category.color });
  }
  const kept = Array.isArray(others)
    ? others.filter((item) => typeof item === "string" || isNumber(item))
    : [];
  return { attribute, categories: read, otherColor, ...(kept.length > 0 && { others: kept }) };
}

function readGraduated(value: unknown): GraduatedSettings | null {
  if (!isObject(value)) return null;
  const { attribute, method, classes, ramp, breaks, colors, smooth, noDataColor } = value;
  if (typeof attribute !== "string") return null;
  if (method !== "equalInterval" && method !== "quantile" && method !== "own") return null;
  if (!isNumber(classes) || classes < 2 || classes > 10 || typeof ramp !== "string") return null;
  if (!Array.isArray(breaks) || !breaks.every(isNumber)) return null;
  if (!Array.isArray(colors) || !colors.every(isColor) || !isColor(noDataColor)) return null;
  const isSmooth = smooth !== undefined && smooth !== null;
  if (isSmooth && (!Array.isArray(smooth) || !smooth.every(isNumber))) return null;
  return {
    attribute,
    method,
    classes,
    ramp: ramp as RampName,
    breaks: breaks as number[],
    colors: colors as string[],
    ...(isSmooth && { smooth: smooth as number[] }),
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

/** The settings of version 1, which every drawing has; null when they are not ones we can read. */
function readSettings(value: Record<string, unknown>): DrawingSettings | null {
  const { kind, color, opacity, strokeColor, strokeWidth, lineWidth, radius } = value;
  if (kind !== "simple" && kind !== "categorized" && kind !== "graduated") return null;
  if (!isColor(color) || !isColor(strokeColor)) return null;
  if (![opacity, strokeWidth, lineWidth, radius].every(isNumber)) return null;
  const settings: DrawingSettings = {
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
  if (!labelIsKnown(value.label)) return null;
  const size = readSize(value.size);
  if (size) settings.size = size;
  else if (value.size !== undefined && value.size !== null) return null;
  const zoom = readZoom(value.zoom);
  if (zoom) settings.zoom = zoom;
  else if (value.zoom !== undefined && value.zoom !== null) return null;
  const line = readLook(value.line);
  const outline = readLook(value.outline);
  const order = readOrder(value.order);
  if (line === undefined || outline === undefined || order === undefined) return null;
  if (line) settings.line = line;
  if (outline) settings.outline = outline;
  if (order) settings.order = order;
  if (kind === "categorized" && !settings.categorized) return null;
  if (kind === "graduated" && !settings.graduated) return null;
  return settings;
}

const DRAWING_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MAX_DRAWING_NAME = 60;
const isMark = (value: unknown): value is DrawingMark =>
  value === "shape" || value === "none" || value === "raised" || value === "heat";
const isZoomLevel = (value: unknown): value is number =>
  isNumber(value) && value >= 0 && value <= 24;

function readDrawing(value: unknown): Drawing | null {
  if (!isObject(value)) return null;
  const settings = readSettings(value);
  const { id, name, mark, filter, minZoom, maxZoom, legend } = value;
  if (!settings || typeof id !== "string" || !DRAWING_ID.test(id)) return null;
  if (typeof name !== "string" || name.length > MAX_DRAWING_NAME) return null;
  // A mark this version does not know is one it must not rewrite.
  if (!isMark(mark) || typeof legend !== "boolean") return null;
  if (filter !== null && filter !== undefined && !isObject(filter)) return null;
  const drawing: Drawing = {
    id,
    name,
    mark,
    filter: (filter ?? null) as RowRule | null,
    legend,
    ...settings,
  };
  for (const [key, zoom] of [
    ["minZoom", minZoom],
    ["maxZoom", maxZoom],
  ] as const) {
    if (zoom === undefined || zoom === null) continue;
    if (!isZoomLevel(zoom)) return null;
    drawing[key] = zoom;
  }
  if (value.raised !== undefined && value.raised !== null) {
    drawing.raised = readRaised(value.raised);
    if (!drawing.raised) return null;
  }
  if (value.heat !== undefined && value.heat !== null) {
    drawing.heat = readHeat(value.heat);
    if (!drawing.heat) return null;
  }
  return drawing;
}

/**
 * The model in a style's metadata, or null when there is none or it is not one
 * we can read. Version 1 is read as one drawing, whose layers keep their ids.
 */
export function readModel(metadata: StyleSpec["metadata"]): EditorModel | null {
  const value = metadata?.[EDITOR_KEY];
  if (!isObject(value)) return null;
  let drawings: Drawing[];
  if (value.version === 1) {
    const settings = readSettings(value);
    if (!settings) return null;
    drawings = [{ ...defaultDrawing("point"), ...settings }];
  } else if (value.version === 2) {
    const list = value.drawings;
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_DRAWINGS) return null;
    drawings = [];
    for (const item of list) {
      const drawing = readDrawing(item);
      if (!drawing || drawings.some((other) => other.id === drawing.id)) return null;
      drawings.push(drawing);
    }
  } else return null;
  const model: EditorModel = { version: 2, drawings };
  if (typeof value.sourceLayer === "string" && value.sourceLayer !== "")
    model.sourceLayer = value.sourceLayer;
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
  if (settings.smooth) {
    return ["case", ["==", value, null], settings.noDataColor, smoothColor(value, settings)];
  }
  const step = stops.length > 0 ? ["step", ["to-number", value], first, ...stops] : first;
  return ["case", ["==", value, null], settings.noDataColor, step];
}

/** The main colour as a constant or an expression, for the model's kind. */
export function mainColor(model: DrawingSettings): unknown {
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
export function usesIcon<D extends DrawingSettings>(model: D): model is D & { icon: IconSettings } {
  return model.kind === "simple" && model.icon !== null && model.icon.name !== "";
}

// ------------------------------------------------------------ sizes

export const DEFAULT_ZOOM: ZoomSettings = { from: 6, to: 14, factor: 3 };

/** The size settings that draw: a field is chosen and the range has two ends. */
export function sizeOf(model: DrawingSettings): SizeSettings | null {
  const size = model.size;
  return size && size.attribute !== "" && size.max > size.min ? size : null;
}

/** The zoom settings that draw: two zooms in order and a factor that changes something. */
export function zoomOf(model: DrawingSettings): ZoomSettings | null {
  const zoom = model.zoom;
  return zoom && zoom.to > zoom.from && zoom.factor > 0 && zoom.factor !== 1 ? zoom : null;
}

const times = (size: number, factor: number) =>
  factor === 1 ? size : Math.round(size * factor * 100) / 100;

/**
 * The field's value as a number. Without a value, or with one that is no
 * number, it is `min`: the smallest size. Tiles may carry a number as text.
 */
export const sizeValue = (size: SizeSettings) => [
  "to-number",
  ["coalesce", ["get", size.attribute], size.min],
  size.min,
];

/** The value's place in the range, 0 to 1, as a circle's radius follows it. */
export const areaPlace = (size: SizeSettings) => [
  "sqrt",
  ["max", 0, ["/", ["-", sizeValue(size), size.min], ["-", size.max, size.min]]],
];

/**
 * A size that grows with zoom. MapLibre takes `["zoom"]` only in an
 * `interpolate` or `step` at the top of an expression, so the zoom curve is
 * the outside and the size, a number or an expression over the data, is its
 * output at each end.
 */
function byZoom(model: DrawingSettings, sizeAt: (factor: number) => unknown): unknown {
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
export function circleRadius(model: DrawingSettings): unknown {
  const size = sizeOf(model);
  if (!size) return byZoom(model, (factor) => times(model.radius, factor));
  const [smallest, largest] = size.radius;
  return byZoom(model, (factor) => [
    "interpolate",
    ["linear"],
    areaPlace(size),
    0,
    times(smallest, factor),
    1,
    times(largest, factor),
  ]);
}

/** The line width; from a field it is in proportion to the value, held at both ends of the range. */
export function lineWidth(model: DrawingSettings): unknown {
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

const strokeWidth = (model: DrawingSettings) =>
  byZoom(model, (factor) => times(model.strokeWidth, factor));

/** Pixels of a line's look, which grow with zoom as its width does. */
const lookPixels = (model: DrawingSettings) => (pixels: number) =>
  byZoom(model, (factor) => times(pixels, factor));

function pointLayer(model: DrawingSettings, color: unknown, types: string[] | null): StyleLayer {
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
  const circle = withFilter(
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
  return withOrder(circle, model.order);
}

function lineLayer(model: DrawingSettings, color: unknown, types: string[] | null): StyleLayer {
  const line = withFilter(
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
  return withOrder(withLook(line, model.line, lookPixels(model)), model.order);
}

function polygonLayers(
  model: DrawingSettings,
  color: unknown,
  types: string[] | null,
): StyleLayer[] {
  const [fill, outline] = [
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
  ] as const;
  return [withOrder(fill, model.order), withLook(outline, model.outline, lookPixels(model))];
}

function labelLayer(label: LabelSettings, family: GeometryFamily, drawing: Drawing): StyleLayer {
  return {
    id: "label",
    type: "symbol",
    layout: {
      "text-field": labelText(label, family),
      "text-font": [label.font],
      "text-size": label.size,
      ...labelLayout(label, family, drawing),
    },
    paint: {
      "text-color": label.color,
      "text-halo-color": label.haloColor,
      "text-halo-width": label.haloWidth,
    },
  };
}

/** The layers of a drawing's mark, bottom first, with the plain ids of version 1. */
function markLayers(drawing: Drawing, family: GeometryFamily): StyleLayer[] {
  switch (drawing.mark) {
    case "none":
      return [];
    case "raised":
      if (family !== "polygon" && family !== "geometry") return [];
      return [
        withFilter(
          raisedLayer(drawing.raised ?? DEFAULT_RAISED, mainColor(drawing)),
          family === "geometry" ? POLYGONS : null,
        ),
      ];
    case "heat":
      if (family !== "point" && family !== "geometry") return [];
      return [
        withFilter(heatLayer(drawing.heat ?? DEFAULT_HEAT), family === "geometry" ? POINTS : null),
      ];
    case "shape": {
      const color = mainColor(drawing);
      switch (family) {
        case "point":
          return [pointLayer(drawing, color, null)];
        case "line":
          return [lineLayer(drawing, color, null)];
        case "polygon":
          return polygonLayers(drawing, color, null);
        case "geometry":
          return [
            ...polygonLayers(drawing, color, POLYGONS),
            lineLayer(drawing, color, LINES),
            pointLayer(drawing, color, POINTS),
          ];
      }
    }
  }
}

/**
 * The id of one of a drawing's layers. The main drawing's are plain, as
 * version 1 wrote them; another's start with its id.
 */
export const layerId = (drawing: Pick<Drawing, "id">, part: string) =>
  drawing.id === MAIN_DRAWING ? part : `${drawing.id}-${part}`;

export interface LayersOptions {
  /**
   * What a filter needs to know of the layer. Without it, or with a filter that
   * its tiles can't answer, a filtered drawing shows nothing, as a map layer
   * with such a filter does (D-175).
   */
  layer?: MapFilterLayer | null | undefined;
  /** Drawings left out: hidden in the form while working. Never for what is saved. */
  hidden?: ReadonlySet<string> | undefined;
}

/** A drawing's filter as MapLibre's; null when it draws every feature. */
export function drawingFilter(
  drawing: Pick<Drawing, "filter">,
  layer: MapFilterLayer | null | undefined,
): unknown[] | null {
  if (!drawing.filter) return null;
  const result = layer ? mapFilterExpression(drawing.filter, layer) : null;
  return result?.ok ? result.expression : HIDE_ALL;
}

/** The MapLibre layers (without source) a model draws for a geometry family, bottom first. */
export function modelToLayers(
  model: EditorModel,
  family: GeometryFamily,
  options: LayersOptions = {},
): StyleLayer[] {
  const several = model.drawings.length > 1;
  const sourceLayer = model.sourceLayer;
  const marks: StyleLayer[] = [];
  const labels: StyleLayer[] = [];
  // The first of the list is on top, so it is written last.
  for (const drawing of [...model.drawings].reverse()) {
    if (options.hidden?.has(drawing.id)) continue;
    const filter = drawingFilter(drawing, options.layer);
    const metadata = {
      ...(several && { [DRAWING_NAME_KEY]: drawing.name }),
      ...(!drawing.legend && { [IN_LEGEND_KEY]: false }),
    };
    const finish = (layer: StyleLayer): StyleLayer => ({
      ...layer,
      id: layerId(drawing, layer.id),
      ...(filter && { filter: layer.filter ? ["all", layer.filter, filter] : filter }),
      ...(isNumber(drawing.minZoom) && drawing.minZoom > 0 && { minzoom: drawing.minZoom }),
      ...(isNumber(drawing.maxZoom) && { maxzoom: drawing.maxZoom }),
      ...(Object.keys(metadata).length > 0 && { metadata }),
      ...(sourceLayer && { "source-layer": sourceLayer }),
    });
    marks.push(...markLayers(drawing, family).map(finish));
    if (drawing.label?.attribute) labels.push(finish(labelLayer(drawing.label, family, drawing)));
  }
  return [...marks, ...labels];
}

/** Every field the model names, in any drawing: what a rename or a removal has to walk. */
export function modelFields(model: EditorModel): string[] {
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (isObject(node)) {
      for (const [key, value] of Object.entries(node)) {
        if (isFieldKey(key) && typeof value === "string" && value !== "") found.add(value);
        else walk(value);
      }
    }
  };
  walk(model.drawings);
  return [...found];
}

/** The keys whose text names a field, as the server and the worker know them. */
export const isFieldKey = (key: string) =>
  key === "attribute" || key === "attr" || key.endsWith("Attribute");

/**
 * The style document a model saves as: its layers, the model under
 * `karta:editor`, and any other metadata the style already had.
 */
export function modelToSpec(
  model: EditorModel,
  family: GeometryFamily,
  metadata?: StyleSpec["metadata"],
  layer?: MapFilterLayer | null,
): StyleSpec {
  return {
    layers: modelToLayers(model, family, { layer }),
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

/** Only these keys may appear on a layer's shape, so nothing a user added is lost. */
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

function inferPoint(layer: StyleLayer, base: Drawing): Drawing | null {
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
 * One simple drawing read from layers that are clearly one of the four starting
 * styles' shapes with plain colours and numbers (any values); otherwise null.
 */
function inferOne(layers: StyleLayer[], family: GeometryFamily): Drawing | null {
  const base = defaultDrawing(family);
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

const FONT_LAYOUT = ["text-font", "text-size"];
const TEXT_PAINT = ["text-color", "text-halo-color", "text-halo-width"];

/** A label read from a symbol layer that the form could have written; else null. */
function inferLabel(layer: StyleLayer, family: GeometryFamily): LabelSettings | null {
  if (layer.type !== "symbol" || layer.filter !== undefined) return null;
  const layout = layer.layout;
  if (!isObject(layout)) return null;
  if (Object.keys(layout).some((key) => !LABEL_KEYS.includes(key) && !FONT_LAYOUT.includes(key)))
    return null;
  if (layout["text-size"] !== undefined && !isNumber(layout["text-size"])) return null;
  // MapLibre's own size, for a layer without one.
  const size = num(layout["text-size"], 16);
  const read = readLabelLayout(layout, family, size);
  const fonts = layout["text-font"];
  const paint = plainPaint(layer, TEXT_PAINT);
  if (!read || !paint) return null;
  if (!Array.isArray(fonts) || fonts.length !== 1 || typeof fonts[0] !== "string") return null;
  const base = defaultLabel(read.attribute, [fonts[0]]);
  return {
    ...base,
    ...read,
    size,
    color: col(paint["text-color"], "#000000"),
    // MapLibre's own: no halo.
    haloColor: col(paint["text-halo-color"], base.haloColor),
    haloWidth: num(paint["text-halo-width"], 0),
  };
}

/** How many layers one drawing of a family is at most, without its label. */
const MARK_LAYERS: Record<GeometryFamily, number> = { point: 1, line: 1, polygon: 2, geometry: 4 };
/** What the form calls the layers of a drawing's shape, in the order it writes them. */
const MARK_PARTS: Record<GeometryFamily, string[]> = {
  point: ["circle"],
  line: ["line"],
  polygon: ["fill", "outline"],
  geometry: ["fill", "outline", "line", "circle"],
};

/** A polygon layer by itself: a fill without an outline, or an outline without a fill. */
function inferPolygonPart(layer: StyleLayer, base: Drawing): Drawing | null {
  if (layer.filter !== undefined || !layoutIs(layer, null)) return null;
  if (layer.type === "fill") {
    const paint = plainPaint(layer, ["fill-color", "fill-opacity"]);
    return (
      paint && {
        ...base,
        color: col(paint["fill-color"], base.color),
        opacity: num(paint["fill-opacity"], 1),
        strokeWidth: 0,
      }
    );
  }
  if (layer.type !== "line") return null;
  const paint = plainPaint(layer, ["line-color", "line-width"]);
  return (
    paint && {
      ...base,
      opacity: 0,
      strokeColor: col(paint["line-color"], base.strokeColor),
      strokeWidth: num(paint["line-width"], 1),
    }
  );
}

/** The four layers the form writes for mixed geometry, which share a colour and an opacity. */
function inferMixed(layers: StyleLayer[], base: Drawing): Drawing | null {
  const [fill, outline, line, circle] = layers;
  if (layers.length !== 4 || !fill || !outline || !line || !circle) return null;
  if (fill.type !== "fill" || outline.type !== "line" || line.type !== "line") return null;
  if (!sameFilter(fill, POLYGONS) || !sameFilter(outline, POLYGONS)) return null;
  if (!sameFilter(line, LINES) || !sameFilter(circle, POINTS)) return null;
  if (!layoutIs(fill, null) || !layoutIs(outline, null) || !layoutIs(line, LINE_LAYOUT))
    return null;
  const fillPaint = plainPaint(fill, ["fill-color", "fill-opacity"]);
  const edgePaint = plainPaint(outline, ["line-color", "line-width"]);
  const linePaint = plainPaint(line, ["line-color", "line-width", "line-opacity"]);
  const point = inferPoint(circle, base);
  if (!fillPaint || !edgePaint || !linePaint || !point) return null;
  const drawing: Drawing = {
    ...point,
    color: col(fillPaint["fill-color"], "#000000"),
    opacity: num(fillPaint["fill-opacity"], 1),
    strokeColor: col(edgePaint["line-color"], "#000000"),
    strokeWidth: num(edgePaint["line-width"], 1),
    lineWidth: num(linePaint["line-width"], 1),
  };
  // One drawing has one colour, one opacity and one outline for all three shapes.
  const alike =
    col(linePaint["line-color"], "#000000") === drawing.color &&
    num(linePaint["line-opacity"], 1) === drawing.opacity &&
    point.color === drawing.color &&
    point.opacity === drawing.opacity &&
    point.strokeColor === drawing.strokeColor &&
    point.strokeWidth === drawing.strokeWidth;
  return alike ? drawing : null;
}

/** What a layer says of its drawing, beside what it draws. */
interface DrawingPlace {
  zooms: Pick<Drawing, "minZoom" | "maxZoom">;
  /** From the layer's metadata; null when it has none. */
  name: string | null;
  legend: boolean;
  filter: RowRule | null;
  /** The same for layers of one drawing. */
  key: string;
}

const PLACED_LAYER_KEYS = new Set([...PLAIN_LAYER_KEYS, "minzoom", "maxzoom", "metadata"]);

const isGeometryFilter = (filter: unknown) =>
  [POLYGONS, LINES, POINTS, [...POLYGONS, ...LINES]].some(
    (types) => JSON.stringify(filter) === JSON.stringify(geometryFilter(types)),
  );

/**
 * A layer split into what it draws, as a layer of the plain shapes above, and
 * its drawing's place: zooms, name, legend and filter. Null when one of them is
 * more than the form writes.
 */
export function splitPlace(
  layer: StyleLayer,
  family: GeometryFamily,
  filterLayer: MapFilterLayer | null | undefined,
): { layer: StyleLayer; place: DrawingPlace } | null {
  if (Object.keys(layer).some((key) => !PLACED_LAYER_KEYS.has(key))) return null;
  const { minzoom, maxzoom, metadata, filter, ...rest } = layer;
  const zooms: DrawingPlace["zooms"] = {};
  if (minzoom !== undefined) {
    if (!isZoomLevel(minzoom)) return null;
    zooms.minZoom = minzoom;
  }
  if (maxzoom !== undefined) {
    if (!isZoomLevel(maxzoom)) return null;
    zooms.maxZoom = maxzoom;
  }
  let name: string | null = null;
  let legend = true;
  if (metadata !== undefined) {
    if (!isObject(metadata)) return null;
    for (const [key, value] of Object.entries(metadata)) {
      if (key === DRAWING_NAME_KEY && typeof value === "string" && value.length <= MAX_DRAWING_NAME)
        name = value;
      else if (key === IN_LEGEND_KEY && value === false) legend = false;
      else return null;
    }
  }
  // Mixed geometry: the shape's own filter stands first, the drawing's beside it.
  let own: unknown;
  let rest_: unknown = filter;
  if (family === "geometry" && filter !== undefined) {
    if (isGeometryFilter(filter)) {
      own = filter;
      rest_ = undefined;
    } else if (
      Array.isArray(filter) &&
      filter.length === 3 &&
      filter[0] === "all" &&
      isGeometryFilter(filter[1])
    ) {
      own = filter[1];
      rest_ = filter[2];
    }
  }
  let rule: RowRule | null = null;
  if (rest_ !== undefined) {
    rule = filterLayer ? ruleFromExpression(rest_, filterLayer) : null;
    if (!rule) return null;
  }
  return {
    layer: { ...rest, ...(own !== undefined && { filter: own }) } as StyleLayer,
    place: {
      zooms,
      name,
      legend,
      filter: rule,
      key: JSON.stringify([zooms.minZoom ?? null, zooms.maxZoom ?? null, name, legend, rule]),
    },
  };
}

/**
 * The id of the drawing whose layers the form wrote under these ids: `main`
 * for the plain ones, the start of `d2-fill`. Null for other ids.
 */
function writtenId(ids: string[], parts: string[]): string | null {
  if (ids.length !== parts.length) return null;
  if (ids.every((id, index) => id === parts[index])) return MAIN_DRAWING;
  const [first] = ids;
  const [part] = parts;
  if (first === undefined || part === undefined || !first.endsWith(`-${part}`)) return null;
  const start = first.slice(0, -part.length - 1);
  if (start === MAIN_DRAWING || !DRAWING_ID.test(start)) return null;
  return ids.every((id, index) => id === `${start}-${parts[index]}`) ? start : null;
}

/** A drawing as it is read: with its place, and the id its layers were written under. */
interface Read {
  drawing: Drawing;
  place: DrawingPlace;
  written: string | null;
}

/** A raised or a heat map layer as a drawing, where the family has such features. */
function inferOwnMark(layer: StyleLayer, family: GeometryFamily): Drawing | null {
  const { filter, ...rest } = layer;
  const read = inferRaisedOrHeat(rest as StyleLayer);
  if (!read) return null;
  const mixed = family === "geometry";
  if (!mixed && family !== (read.mark === "raised" ? "polygon" : "point")) return null;
  const types = mixed ? geometryFilter(read.mark === "raised" ? POLYGONS : POINTS) : undefined;
  if (JSON.stringify(filter) !== JSON.stringify(types)) return null;
  return { ...defaultDrawing(family), ...read };
}

/** The layers of one shape as a drawing: its lines' look and its order (lines.ts), and the rest. */
function inferMark(layers: StyleLayer[], family: GeometryFamily): Drawing | null {
  const mixed = layers.length === 4 ? "outline" : "both";
  const taken = takeLineSettings(
    layers,
    family === "geometry"
      ? [null, mixed, "line", null]
      : layers.map(() => (family === "line" ? "line" : "outline")),
  );
  const drawing = taken && inferPlainMark(taken.layers, family);
  return drawing && { ...drawing, ...taken.settings };
}

/** The plain layers of one shape as a drawing, by how many there are. */
function inferPlainMark(layers: StyleLayer[], family: GeometryFamily): Drawing | null {
  const base = defaultDrawing(family);
  const [first] = layers;
  if (!first) return null;
  switch (family) {
    case "point":
      // Any id will do for a circle.
      return inferOne([{ ...first, id: "circle" }], family);
    case "line":
      return inferOne(layers, family);
    case "polygon":
      return layers.length === 2 ? inferOne(layers, family) : inferPolygonPart(first, base);
    case "geometry":
      return layers.length === 4
        ? inferMixed(layers, base)
        : layers.length === 3
          ? inferOne(layers, family)
          : null;
  }
}

/**
 * A model read from a style that has no `karta:editor`; null when a layer is
 * not one the form can write, and the style stays JSON-only.
 *
 * - What the form writes for drawings of one colour is read back as those
 *   drawings: their names and places in the legend from the layers' metadata,
 *   their zooms, and their filters where `layer` says what the fields are
 *   (readFilter.ts). So a style stays visual after its JSON was edited.
 * - One of the four starting styles' shapes, with any plain colours and
 *   numbers, is one drawing; several plain layers are several: circles on
 *   circles, a line on its glow, a fill and its outline, labels of one field.
 * - A layer with categories, classes, a size from a field or an icon is not
 *   read, nor a filter that the form's chips could not have written.
 */
export function inferModel(
  spec: StyleSpec,
  family: GeometryFamily,
  layer?: MapFilterLayer | null,
): EditorModel | null {
  const split = [];
  for (const item of spec.layers) {
    const part = splitPlace(item, family, layer);
    if (!part) return null;
    split.push(part);
  }
  // Bottom first, as the layers are.
  const marks: Read[] = [];
  const labels: (Read & { label: LabelSettings })[] = [];
  for (let at = 0; at < split.length; ) {
    const first = split[at];
    if (!first) break;
    const label = inferLabel(first.layer, family);
    if (label) {
      labels.push({
        drawing: { ...defaultDrawing(family), mark: "none", label },
        place: first.place,
        written: writtenId([first.layer.id], ["label"]),
        label,
      });
      at += 1;
      continue;
    }
    const mark = inferOwnMark(first.layer, family);
    if (mark) {
      const written = writtenId([first.layer.id], [mark.mark]);
      marks.push({ drawing: mark, place: first.place, written });
      at += 1;
      continue;
    }
    let read: Read | null = null;
    // The most layers that make one drawing: a fill with its outline before a fill alone.
    for (let count = MARK_LAYERS[family]; count >= 1 && !read; count -= 1) {
      const group = split.slice(at, at + count);
      if (group.length < count || group.some((part) => part.place.key !== first.place.key))
        continue;
      const parts = group.map((part) => part.layer);
      const drawing = inferMark(parts, family);
      if (!drawing) continue;
      const names = count === MARK_PARTS[family].length ? MARK_PARTS[family] : [];
      const ids = parts.map((part) => part.id);
      read = { drawing, place: first.place, written: writtenId(ids, names) };
      at += count;
    }
    if (!read) return null;
    marks.push(read);
  }

  // A label belongs to the drawing it was written with; without such ids, to the
  // nearest drawing below it that is drawn for the same features and zooms.
  const list = [...marks];
  let before: Read | null = null;
  for (const label of labels) {
    const fits = marks.filter(
      (mark) =>
        !mark.drawing.label &&
        mark.place.key === label.place.key &&
        labelOn(label.label, mark.drawing, family) !== null,
    );
    const own =
      label.written !== null
        ? (fits.find((mark) => mark.written === label.written) ??
          (fits.every((mark) => mark.written !== null) ? undefined : fits.at(-1)))
        : fits.at(-1);
    if (own) {
      own.drawing.label = labelOn(label.label, own.drawing, family);
      before = own;
      continue;
    }
    // Labels alone: above the drawing whose label is under its own, or under the next one's.
    const next = labels
      .slice(labels.indexOf(label) + 1)
      .map((other) => marks.find((mark) => mark.written !== null && mark.written === other.written))
      .find((mark) => mark !== undefined);
    const place = before ? list.indexOf(before) + 1 : next ? list.indexOf(next) : list.length;
    list.splice(place, 0, label);
    before = label;
  }
  if (list.length === 0 || list.length > MAX_DRAWINGS) return null;

  // The list has the top first. A drawing keeps the id its layers were written under.
  list.reverse();
  const taken = new Set<string>();
  for (const read of list) {
    if (read.written !== null && taken.has(read.written)) read.written = null;
    if (read.written !== null) taken.add(read.written);
  }
  const fresh = () => {
    let id = MAIN_DRAWING;
    for (let number = 2; taken.has(id); number += 1) id = `d${number}`;
    taken.add(id);
    return id;
  };
  return modelOf(
    ...list.map(({ drawing, place, written }, index) => ({
      ...drawing,
      ...place.zooms,
      id: written ?? fresh(),
      name: place.name ?? `Drawing ${index + 1}`,
      legend: place.legend,
      filter: place.filter,
    })),
  );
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
  /** The layer the style draws: a drawing's filter is read back for its fields. */
  layer?: MapFilterLayer | null,
): VisualState {
  const stored = readModel(spec.metadata);
  if (stored) return { kind: "model", model: stored, inferred: false };
  if (spec.metadata && EDITOR_KEY in spec.metadata) return { kind: "json-only" };
  if (sourceLayers !== undefined) {
    const split = splitSourceLayer(spec);
    const inferred = split ? inferModel(split.spec, family, layer) : null;
    return inferred && split
      ? { kind: "model", model: { ...inferred, sourceLayer: split.sourceLayer }, inferred: true }
      : { kind: "json-only" };
  }
  const inferred = inferModel(spec, family, layer);
  return inferred ? { kind: "model", model: inferred, inferred: true } : { kind: "json-only" };
}

// ------------------------------------------------------------ the list of drawings

/** The drawing with this id, or the first: the one the form shows. */
export function drawingOf(model: EditorModel, id: string | null): Drawing {
  const found = model.drawings.find((drawing) => drawing.id === id) ?? model.drawings[0];
  if (!found) throw new Error("A model has at least one drawing.");
  return found;
}

/** The model with one drawing changed. */
export const changeDrawing = (
  model: EditorModel,
  id: string,
  change: Partial<Omit<Drawing, "id">>,
): EditorModel => ({
  ...model,
  drawings: model.drawings.map((drawing) =>
    drawing.id === id ? { ...drawing, ...change } : drawing,
  ),
});

export const canAddDrawing = (model: EditorModel) => model.drawings.length < MAX_DRAWINGS;

/** An id no drawing of the model has: `d2`, `d3`… */
function freshId(model: EditorModel): string {
  const taken = new Set(model.drawings.map((drawing) => drawing.id));
  let number = 2;
  while (taken.has(`d${number}`)) number += 1;
  return `d${number}`;
}

/** A name no drawing of the model has, from `base`: "Drawing 2", "Glow copy 2". */
function freshName(model: EditorModel, base: string, first: number | null): string {
  const taken = new Set(model.drawings.map((drawing) => drawing.name));
  const cut = base.slice(0, MAX_DRAWING_NAME - 4);
  if (first === null && !taken.has(cut)) return cut;
  let number = first ?? 2;
  while (taken.has(`${cut} ${number}`)) number += 1;
  return `${cut} ${number}`;
}

/**
 * The model with a new simple drawing on top, and its id; unchanged, with a
 * null id, once it has `MAX_DRAWINGS`.
 */
export function addDrawing(
  model: EditorModel,
  family: GeometryFamily,
): { model: EditorModel; id: string | null } {
  if (!canAddDrawing(model)) return { model, id: null };
  const id = freshId(model);
  const name = freshName(model, "Drawing", 1);
  // Seen at once: a colour of the bundled palette that no drawing below has.
  const taken = new Set(model.drawings.map((drawing) => drawing.color.toLowerCase()));
  const colors = Array.from({ length: 10 }, (_, index) => categoryColor(index));
  const color = colors.find((item) => !taken.has(item.toLowerCase())) ?? colors[0];
  const drawing = { ...defaultDrawing(family, id, name), ...(color && { color }) };
  return { model: { ...model, drawings: [drawing, ...model.drawings] }, id };
}

/** The name a drawing is shown by: its own, or a few words for one without. */
export const shownName = (drawing: Pick<Drawing, "name">) =>
  drawing.name.trim() || "Drawing without a name";

/**
 * The names the list's buttons say, by id: the shown name, and "Glow, 2 of 2"
 * where several drawings have the same, so that no two controls are called alike.
 */
export function spokenNames(model: EditorModel): Map<string, string> {
  const names = model.drawings.map(shownName);
  return new Map(
    model.drawings.map((drawing, index) => {
      const name = names[index] ?? "";
      const alike = names.filter((other) => other === name).length;
      const place = names.slice(0, index + 1).filter((other) => other === name).length;
      return [drawing.id, alike > 1 ? `${name}, ${place} of ${alike}` : name];
    }),
  );
}

/** The fields a drawing names, in its filter, colours, sizes or label, that the layer does not have. */
export function missingFields(drawing: Drawing, fields: readonly { name: string }[]): string[] {
  const known = new Set(fields.map((field) => field.name));
  return modelFields(modelOf(drawing)).filter((name) => !known.has(name));
}

/** The model with a copy of a drawing above it, and the copy's id. */
export function duplicateDrawing(
  model: EditorModel,
  id: string,
): { model: EditorModel; id: string | null } {
  const at = model.drawings.findIndex((drawing) => drawing.id === id);
  const source = model.drawings[at];
  if (!source || !canAddDrawing(model)) return { model, id: null };
  const copy: Drawing = {
    ...structuredClone(source),
    id: freshId(model),
    name: freshName(model, `${source.name} copy`, null),
  };
  const drawings = [...model.drawings];
  drawings.splice(at, 0, copy);
  return { model: { ...model, drawings }, id: copy.id };
}

/** The model without a drawing; the last one stays. */
export function removeDrawing(model: EditorModel, id: string): EditorModel {
  if (model.drawings.length <= 1) return model;
  return { ...model, drawings: model.drawings.filter((drawing) => drawing.id !== id) };
}

/** The model with a drawing at another place in the list, counted from the top. */
export function moveDrawing(model: EditorModel, id: string, to: number): EditorModel {
  const from = model.drawings.findIndex((drawing) => drawing.id === id);
  const target = Math.max(0, Math.min(model.drawings.length - 1, to));
  const moved = model.drawings[from];
  if (!moved || target === from) return model;
  const drawings = model.drawings.filter((drawing) => drawing.id !== id);
  drawings.splice(target, 0, moved);
  return { ...model, drawings };
}

/**
 * Whether a drawing has something only the form's "This drawing" section
 * shows: with one plain drawing that section and the list stay away, and the
 * form is as simple as it was with version 1.
 */
export const hasOwnPlace = (drawing: Drawing) =>
  drawing.filter !== null ||
  isNumber(drawing.minZoom) ||
  isNumber(drawing.maxZoom) ||
  !drawing.legend ||
  drawing.mark !== "shape";

// ------------------------------------------------------------ helpers for the form

export { classColors };

/** Beyond twelve categories, only while their values have fewer characters than this together: a saved model has a limit. */
const MAX_VALUE_TEXT = 6000;

/** Whether a value more fits: long texts take room, but twelve always do. */
export const hasRoom = (categories: readonly Category[], value: CategoryValue) =>
  categories.length < 12 ||
  categories.reduce((sum, item) => sum + String(item.value).length, String(value).length) <=
    MAX_VALUE_TEXT;

/** The values that a category can have, each once, in order. */
export function distinctValues(
  values: readonly { value: string | number | boolean | null }[],
): CategoryValue[] {
  const found = new Map<string, CategoryValue>();
  for (const { value } of values) {
    if (value === null || found.has(String(value))) continue;
    found.set(String(value), typeof value === "boolean" ? String(value) : value);
  }
  return [...found.values()];
}

/** Categories from the stats values: the most common first, at most `limit`, no nulls. */
export function categoriesFromValues(
  values: { value: string | number | boolean | null }[],
  palette: (index: number) => string,
  limit = 12,
): Category[] {
  const categories: Category[] = [];
  const seen = new Set<string>();
  let length = 0;
  for (const { value } of values) {
    if (value === null) continue;
    const normalized: CategoryValue = typeof value === "boolean" ? String(value) : value;
    const key = String(normalized);
    if (seen.has(key)) continue;
    length += key.length;
    if (categories.length >= 12 && length > MAX_VALUE_TEXT) break;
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
