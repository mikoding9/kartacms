/**
 * The label of a drawing beyond its text, font and colours (D-231): where it
 * stands, a second line, capitals and spacing, and what happens where labels
 * don't all fit. Every setting is optional; a label without any writes the same
 * layer as before.
 *
 * MapLibre measures a text's offset in ems, the form in pixels, so an offset is
 * written as pixels over the text size.
 */
import {
  areaPlace,
  type Drawing,
  type GeometryFamily,
  type LabelSettings,
  sizeOf,
  sizeValue,
  usesIcon,
  zoomOf,
} from "./model.ts";

/**
 * Where a label stands. The first five are around a point: the point itself, a
 * polygon's middle, or the middle of a line, where the text is level. The
 * others run along a line.
 */
export const LABEL_PLACES = [
  "above",
  "below",
  "left",
  "right",
  "center",
  "line",
  "line-above",
  "line-below",
] as const;
export type LabelPlace = (typeof LABEL_PLACES)[number];

export interface LabelOptions {
  /** Absent: where 0.9.0 put it. Below a point, along a line, in the middle of a polygon. */
  place?: LabelPlace;
  /** Pixels between the feature, as the drawing draws it, and the text. */
  distance?: number;
  capitals?: boolean;
  /** In text sizes, as MapLibre: 0.1 is a tenth of one between two letters. */
  letterSpacing?: number;
  /** A second, smaller line. Nothing is drawn of it for a feature without the value. */
  secondAttribute?: string;
  /** Drawn also where it covers other labels. */
  overlap?: boolean;
  /** The number that says which label is drawn where there is no room for all. */
  sortAttribute?: string;
  /** Absent: the largest first. */
  sortOrder?: "largest" | "smallest";
}

export const MAX_DISTANCE = 100;
/** Farther from a line that bends, the letters of a word come apart or run together. */
export const MAX_DISTANCE_ALONG = 20;
export const MAX_LETTER_SPACING = 2;
/** The second line's size, as a part of the first's. */
const SECOND_SCALE = 0.8;
/** Between the two texts along a line, where MapLibre has room for one line only. */
const BESIDE = " · ";
/** Half of an icon at size 1, in pixels: its picture's own size is not in the style. */
const ICON_HALF = 10;
/** The value of features without one, so that their labels come last. */
const NONE = 1e30;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;

export const runsAlong = (place: LabelPlace | undefined) =>
  place === "line" || place === "line-above" || place === "line-below";

// ------------------------------------------------------------ the model

/** The options in a stored label; null when one of them is not one we can read. */
export function readLabelOptions(value: Record<string, unknown>): LabelOptions | null {
  const options: LabelOptions = {};
  const { place, distance, capitals, letterSpacing, overlap, sortOrder } = value;
  const has = (item: unknown) => item !== undefined && item !== null;
  if (has(place)) {
    if (!LABEL_PLACES.includes(place as LabelPlace)) return null;
    options.place = place as LabelPlace;
  }
  if (has(distance)) {
    if (!isNumber(distance)) return null;
    options.distance = distance;
  }
  if (has(capitals)) {
    if (typeof capitals !== "boolean") return null;
    options.capitals = capitals;
  }
  if (has(letterSpacing)) {
    if (!isNumber(letterSpacing)) return null;
    options.letterSpacing = letterSpacing;
  }
  if (has(overlap)) {
    if (typeof overlap !== "boolean") return null;
    options.overlap = overlap;
  }
  if (has(sortOrder)) {
    if (sortOrder !== "largest" && sortOrder !== "smallest") return null;
    options.sortOrder = sortOrder;
  }
  for (const key of ["secondAttribute", "sortAttribute"] as const) {
    const name = value[key];
    if (!has(name)) continue;
    if (typeof name !== "string") return null;
    options[key] = name;
  }
  return options;
}

/** The places a label of this geometry can have. */
export const placesFor = (family: GeometryFamily): LabelPlace[] =>
  family === "line"
    ? ["line", "line-above", "line-below", "center", "above", "below", "left", "right"]
    : ["center", "above", "below", "left", "right"];

/** Where the label stands; a place this geometry doesn't have is its usual one. */
export function placeOf(label: LabelOptions, family: GeometryFamily): LabelPlace {
  if (label.place && placesFor(family).includes(label.place)) return label.place;
  return family === "line" ? "line" : family === "point" ? "below" : "center";
}

/** Whether a distance means something there: not in the middle of something. */
export const hasDistance = (place: LabelPlace) => place !== "center" && place !== "line";

/** From 0.9.0 and before: a point's label 1.2 text sizes from the point, whatever its circle is. */
export const isFromMiddle = (label: LabelOptions, family: GeometryFamily) =>
  family === "point" && label.place === undefined;

/** A label's distance as the form shows it, also for one that has none stored. */
export function distanceOf(label: LabelSettings, drawing: Drawing, family: GeometryFamily): number {
  if (label.distance !== undefined) return label.distance;
  if (!isFromMiddle(label, family)) return 0;
  return Math.max(0, Math.round(1.2 * label.size - plainEdge(drawing, family)));
}

// ------------------------------------------------------------ model → layout

const shown = (attribute: string) => ["to-string", ["get", attribute]];
const isEmpty = (attribute: string) => ["==", shown(attribute), ""];

/**
 * The text: one field, or two of which the second is smaller. The line break is
 * written with the second text only, so that a feature without it has no empty
 * line; and one without the first has no label, as ever.
 */
function textField(attribute: string, second: string | undefined, along: boolean): unknown {
  if (!second) return shown(attribute);
  return [
    "format",
    shown(attribute),
    {},
    [
      "case",
      ["any", isEmpty(attribute), isEmpty(second)],
      "",
      ["concat", along ? BESIDE : "\n", shown(second)],
    ],
    { "font-scale": SECOND_SCALE },
  ];
}

/**
 * MapLibre places the lowest key first, and keeps it. Where labels may overlap
 * none is left out, and the highest key is drawn last, on top: there the
 * winner's is the highest.
 */
function sortKey(attribute: string, order: "largest" | "smallest", overlap: boolean): unknown {
  const missing = order === "largest" ? -NONE : NONE;
  const value = ["to-number", ["coalesce", ["get", attribute], missing], missing];
  return (order === "largest") === overlap ? value : ["-", value];
}

/** How far a drawing with plain sizes reaches from the feature's middle, in pixels. */
export function plainEdge(drawing: Drawing, family: GeometryFamily, factor = 1): number {
  if (drawing.mark !== "shape" || family === "polygon") return 0;
  if (family === "line") return (drawing.lineWidth * factor) / 2;
  if (usesIcon(drawing)) return drawing.icon.size * ICON_HALF * factor;
  return (drawing.radius + drawing.strokeWidth) * factor;
}

/**
 * How far the text is from the feature's middle: what the drawing draws there,
 * and the distance. A circle or a line that follows a field or grows with the
 * zoom takes its label along.
 *
 * Around a point it is `text-radial-offset`, in ems. Along a line MapLibre
 * counts an offset from the side the line was drawn to, so that "above" would be
 * below on each line drawn from right to left. A text of one line stands half a
 * line height from its anchor, on the side it is read: so there the distance is
 * the line height. That can't differ by feature, so a width that follows a
 * field counts as its widest.
 */
function offset(
  label: LabelSettings,
  drawing: Drawing,
  family: GeometryFamily,
  along: boolean,
): unknown {
  const ems = (pixels: number) => {
    const gap = (pixels + (label.distance ?? 0)) / label.size;
    return round(along ? 2 * gap + 1 : gap, 4);
  };
  const drawn = drawing.mark === "shape" && family !== "polygon";
  const size = drawn && !usesIcon(drawing) ? sizeOf(drawing) : null;
  const at = (factor: number): unknown => {
    if (!size) return ems(plainEdge(drawing, family, factor));
    if (family === "line") {
      const half = size.width.map((width) => (width * factor) / 2) as [number, number];
      if (along) return ems(Math.max(...half));
      const { min, max } = size;
      return ["interpolate", ["linear"], sizeValue(size), min, ems(half[0]), max, ems(half[1])];
    }
    const [smallest, largest] = size.radius.map((radius) =>
      ems((radius + drawing.strokeWidth) * factor),
    );
    return ["interpolate", ["linear"], areaPlace(size), 0, smallest, 1, largest];
  };
  const zoom = drawn ? zoomOf(drawing) : null;
  if (!zoom) return at(1);
  // MapLibre works it out once for each whole zoom, and a circle grows on until
  // the next: it is the next zoom's, so that it is never too small.
  const ahead = zoom.factor > 1 ? 1 : 0;
  return [
    "interpolate",
    ["linear"],
    ["zoom"],
    zoom.from - ahead,
    at(1),
    zoom.to - ahead,
    at(zoom.factor),
  ];
}

const offsetKey = (along: boolean) => (along ? "text-line-height" : "text-radial-offset");

/** The text's side that is at the feature, by where the text stands. */
const ANCHORS: Partial<Record<LabelPlace, string>> = {
  above: "bottom",
  below: "top",
  left: "right",
  right: "left",
  "line-above": "bottom",
  "line-below": "top",
};

/** Placed as 0.9.0 did, for a label without a place. */
const usualLayout = (family: GeometryFamily): Record<string, unknown> => ({
  ...(family === "line" ? { "symbol-placement": "line" } : {}),
  ...(family === "point" ? { "text-offset": [0, 1.2], "text-anchor": "top" } : {}),
});

/** The layout of a place, without the offset. */
function placeLayout(place: LabelPlace, family: GeometryFamily): Record<string, unknown> {
  const anchor = ANCHORS[place];
  return {
    ...(runsAlong(place) && { "symbol-placement": "line" }),
    // Level at the line's middle, also where the line bends.
    ...(family === "line" &&
      !runsAlong(place) && {
        "symbol-placement": "line-center",
        "text-rotation-alignment": "viewport",
        "text-max-angle": 180,
      }),
    ...(anchor && { "text-anchor": anchor }),
    // Several lines start, or end, at the feature.
    ...((place === "left" || place === "right") && { "text-justify": "auto" }),
  };
}

/** The text of a drawing's label. */
export function labelText(label: LabelSettings, family: GeometryFamily): unknown {
  return textField(label.attribute, label.secondAttribute, runsAlong(placeOf(label, family)));
}

/** The layout of a drawing's label, without its text, font and size. */
export function labelLayout(
  label: LabelSettings,
  family: GeometryFamily,
  drawing: Drawing,
): Record<string, unknown> {
  const known = label.place !== undefined && placesFor(family).includes(label.place);
  const place = placeOf(label, family);
  return {
    ...(known ? placeLayout(place, family) : usualLayout(family)),
    ...(known &&
      hasDistance(place) && {
        [offsetKey(runsAlong(place))]: offset(label, drawing, family, runsAlong(place)),
      }),
    ...(label.capitals && { "text-transform": "uppercase" }),
    // MapLibre leaves it out by itself for scripts that join their letters, as Arabic.
    ...(label.letterSpacing && { "text-letter-spacing": label.letterSpacing }),
    ...(label.overlap && { "text-allow-overlap": true }),
    ...(label.sortAttribute && {
      "symbol-sort-key": sortKey(
        label.sortAttribute,
        label.sortOrder ?? "largest",
        label.overlap === true,
      ),
    }),
  };
}

// ------------------------------------------------------------ layout → model

/** The field of a text that is one field and nothing else, in the three ways to write it. */
export function labelField(text: unknown): string | null {
  if (typeof text === "string") return /^\{([^{}]+)\}$/.exec(text)?.[1] ?? null;
  if (!Array.isArray(text)) return null;
  const get = text[0] === "to-string" && text.length === 2 ? text[1] : text;
  return Array.isArray(get) && get.length === 2 && get[0] === "get" && typeof get[1] === "string"
    ? get[1]
    : null;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** The same properties, in any order. */
const alike = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([key, value]) => key in b && same(value, b[key]));

/** The field, or the two, of a text the form wrote; null for any other. */
export function labelFields(
  text: unknown,
): { attribute: string; second?: string; along?: boolean } | null {
  const one = labelField(text);
  if (one !== null) return { attribute: one };
  if (!Array.isArray(text) || text[0] !== "format") return null;
  const attribute = labelField(text[1]);
  const added: unknown = Array.isArray(text[3]) ? text[3][3] : null;
  const second = Array.isArray(added) ? labelField(added[2]) : null;
  if (attribute === null || second === null) return null;
  for (const along of [false, true])
    if (same(text, textField(attribute, second, along))) return { attribute, second, along };
  return null;
}

/** The field and the order of a sort key the form wrote. */
export function readSortKey(key: unknown, overlap: boolean): LabelOptions | null {
  const value: unknown = Array.isArray(key) && key[0] === "-" ? key[1] : key;
  const get: unknown = Array.isArray(value) && Array.isArray(value[1]) ? value[1][1] : null;
  const sortAttribute = labelField(get);
  if (sortAttribute === null) return null;
  for (const sortOrder of ["largest", "smallest"] as const) {
    if (same(key, sortKey(sortAttribute, sortOrder, overlap)))
      return { sortAttribute, ...(sortOrder === "smallest" && { sortOrder }) };
  }
  return null;
}

const PLACE_KEYS = [
  "symbol-placement",
  "text-rotation-alignment",
  "text-max-angle",
  "text-anchor",
  "text-offset",
  "text-justify",
];

/** A label's own properties that `readLabelLayout` reads. */
export const LABEL_KEYS = [
  ...PLACE_KEYS,
  "text-field",
  "text-radial-offset",
  "text-line-height",
  "text-transform",
  "text-letter-spacing",
  "text-allow-overlap",
  "symbol-sort-key",
];

/**
 * A place from the layout, with its distance as if the drawing had no shape;
 * null for a place the form doesn't write, or an offset that follows a circle.
 */
export function readPlace(
  layout: Record<string, unknown>,
  family: GeometryFamily,
  size: number,
): Pick<LabelOptions, "place" | "distance"> | null {
  const placed = Object.fromEntries(
    Object.entries(layout).filter(([key]) => PLACE_KEYS.includes(key)),
  );
  const offsets = ["text-radial-offset", "text-line-height"].filter((key) => key in layout);
  if (offsets.length === 0 && alike(placed, usualLayout(family))) return {};
  for (const place of placesFor(family)) {
    if (!alike(placed, placeLayout(place, family))) continue;
    if (!hasDistance(place)) return offsets.length === 0 ? { place } : null;
    const along = runsAlong(place);
    const key = offsetKey(along);
    const ems = layout[key];
    if (offsets.length !== 1 || !isNumber(ems)) return null;
    const distance = round((along ? (ems - 1) / 2 : ems) * size, 2);
    return distance >= 0 ? { place, distance } : null;
  }
  return null;
}

/**
 * The properties that put a label where the form can't; null when it can. The
 * ones with a value the form never writes, or else all that place it.
 */
export function placeProblem(
  layout: Record<string, unknown>,
  family: GeometryFamily,
  size: number,
): string[] | null {
  if (readPlace(layout, family, size) !== null) return null;
  const written = [
    usualLayout(family),
    ...placesFor(family).map((item) => placeLayout(item, family)),
  ];
  const keys = PLACE_KEYS.filter((key) => key in layout);
  const strange = keys.filter((key) => !written.some((item) => same(item[key], layout[key])));
  return strange.length > 0 ? strange : keys;
}

/** A label's field and options from a layout; null when it says more than the form writes. */
export function readLabelLayout(
  layout: Record<string, unknown>,
  family: GeometryFamily,
  size: number,
): ({ attribute: string } & LabelOptions) | null {
  const fields = labelFields(layout["text-field"]);
  const place = readPlace(layout, family, size);
  if (!fields || !place) return null;
  if (fields.second !== undefined && fields.along !== runsAlong(placeOf(place, family)))
    return null;
  const transform = layout["text-transform"];
  const spacing = layout["text-letter-spacing"];
  const overlap = layout["text-allow-overlap"];
  if (transform !== undefined && transform !== "none" && transform !== "uppercase") return null;
  if (spacing !== undefined && !isNumber(spacing)) return null;
  if (overlap !== undefined && typeof overlap !== "boolean") return null;
  const key = layout["symbol-sort-key"];
  const order = key === undefined ? {} : readSortKey(key, overlap === true);
  if (!order) return null;
  return {
    attribute: fields.attribute,
    ...(fields.second !== undefined && { secondAttribute: fields.second }),
    ...place,
    ...(transform === "uppercase" && { capitals: true }),
    ...(spacing && { letterSpacing: spacing }),
    ...(overlap && { overlap }),
    ...order,
  };
}

/**
 * A label read by itself as the label of a drawing that has a shape: its
 * distance is counted from the shape's edge. Null when it is nearer than that,
 * so that it can't be this drawing's.
 */
export function labelOn(
  label: LabelSettings,
  drawing: Drawing,
  family: GeometryFamily,
): LabelSettings | null {
  if (label.distance === undefined) return label;
  const distance = round(label.distance - plainEdge(drawing, family), 2);
  return distance >= 0 ? { ...label, distance } : null;
}

/** Whether a stored label's options are ones we can read, or there is no label. */
export const labelIsKnown = (label: unknown) =>
  !isObject(label) || readLabelOptions(label) !== null;
