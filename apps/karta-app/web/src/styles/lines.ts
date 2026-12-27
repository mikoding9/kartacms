/**
 * How a drawing's lines look beside colour and width, and which of its features
 * lie on top (D-232): what is stored in the model, what it writes into a layer,
 * and how it is read back from one. Pure, and without the rest of the model.
 *
 * A setting that is absent is drawn as before D-232: a line has round ends and
 * corners, a polygon's outline MapLibre's own flat ends and sharp corners.
 */
import type { StyleLayer } from "../api/types.ts";

export type LineCap = "butt" | "round" | "square";
export type LineJoin = "miter" | "round" | "bevel";

/** The look of a line layer. Only what differs from its usual look is kept. */
export interface LineLook {
  /** Dash, gap, dash, gap… in line widths, as MapLibre's `line-dasharray`. */
  dash?: number[];
  cap?: LineCap;
  join?: LineJoin;
  /** Pixels at each edge that fade out. */
  blur?: number;
  /** Pixels to the right of the line's direction; for a polygon's outline, inwards. */
  offset?: number;
}

/** What a look is for: a line, or the outline of a polygon. */
export type LineKind = "line" | "outline";

/** Which features of a drawing lie on top of the others. */
export interface OrderSettings {
  /** A number field. Empty: as the data has them, also where the size would order circles. */
  attribute: string;
  top: "small" | "large";
}

export const USUAL_LOOK: Record<LineKind, { cap: LineCap; join: LineJoin }> = {
  line: { cap: "round", join: "round" },
  outline: { cap: "butt", join: "miter" },
};

const CAPS: readonly unknown[] = ["butt", "round", "square"] satisfies LineCap[];
const JOINS: readonly unknown[] = ["miter", "round", "bevel"] satisfies LineJoin[];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

// ------------------------------------------------------------ dashes

export const MAX_DASHES = 8;
export const MAX_DASH = 100;

/** A list of dashes and gaps the form takes: pairs, with some gap. */
const isDash = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.length >= 2 &&
  value.length <= MAX_DASHES &&
  value.length % 2 === 0 &&
  value.every((item) => isNumber(item) && item >= 0 && item <= MAX_DASH) &&
  value.some((item, index) => index % 2 === 1 && item > 0);

export type DashPattern = "short" | "long" | "dots" | "dashDot";

/** The patterns as they are seen: the lengths of dash, gap… in line widths. */
const SEEN: Record<DashPattern, number[]> = {
  short: [2, 2],
  long: [5, 2],
  dots: [1, 1.5],
  dashDot: [4, 1.5, 1, 1.5],
};
export const DASH_PATTERNS = Object.keys(SEEN) as DashPattern[];

/**
 * A pattern's lengths for these ends. Round ends add half a width to both sides
 * of every dash, so the dash is written a width shorter and the gap a width
 * longer: a pattern looks as long with any ends, and a dot is a dash of 0.
 */
export const patternDash = (pattern: DashPattern, cap: LineCap): number[] =>
  SEEN[pattern].map((length, index) =>
    cap === "round" ? (index % 2 === 0 ? length - 1 : length + 1) : length,
  );

/** Which pattern these lengths are with these ends; null for a person's own. */
export const patternOf = (dash: readonly number[], cap: LineCap): DashPattern | null =>
  DASH_PATTERNS.find((name) => patternDash(name, cap).join() === dash.join()) ?? null;

/** The same dashes for other ends: a pattern stays that pattern, and a dot stays seen. */
export function dashFor(dash: number[], from: LineCap, to: LineCap): number[] {
  const pattern = patternOf(dash, from);
  if (pattern) return patternDash(pattern, to);
  // Only round ends draw a dash of 0.
  return to === "round" ? dash : dash.map((item, at) => (at % 2 === 0 && item === 0 ? 1 : item));
}

/**
 * What someone typed as lengths, or what is wrong with it. A decimal comma is
 * read where it can be nothing else, and asked about where it could.
 */
export function parseDash(
  text: string,
  cap: LineCap,
): { ok: true; dash: number[] } | { ok: false; error: string } {
  const no = (error: string) => ({ ok: false, error }) as const;
  let clear = text.trim();
  // A comma inside a number, beside other separators: "1,5 2,5" has decimal commas.
  if (/\d,\d/.test(clear) && /[\s;]/.test(clear)) {
    const decimals = clear.split(/\s*;\s*|\s+/).every((part) => /^\d+(,\d+)?$/.test(part));
    if (!decimals)
      return no("Use a point for decimals, 1.5 2.5, or a space after every comma, 4, 2, 1, 2.");
    clear = clear.replaceAll(",", ".");
  }
  const parts = clear.split(/[\s,;]+/).filter((part) => part !== "");
  if (parts.length === 0) return no("Type a dash and a gap, for example 4, 2.");
  if (!parts.every((part) => /^\d*\.?\d+$/.test(part)))
    return no("Use numbers with commas between them, for example 4, 2 or 1.5, 1.");
  const dash = parts.map(Number);
  if (dash.length % 2 !== 0) return no("Lengths go in pairs: after each dash, a gap.");
  if (dash.length > MAX_DASHES) return no(`At most ${MAX_DASHES} lengths.`);
  if (dash.some((item) => item > MAX_DASH)) return no(`Each length is at most ${MAX_DASH}.`);
  if (!isDash(dash)) return no("Without a gap the line is solid: make a gap longer than 0.");
  if (cap !== "round" && dash.some((item, at) => at % 2 === 0 && item === 0))
    return no("A dash of 0 is a dot with round ends, and nothing with others.");
  return { ok: true, dash };
}

// ------------------------------------------------------------ the stored settings

/** A look without what is usual; null when nothing is left. */
export function tidyLook(look: LineLook, kind: LineKind): LineLook | null {
  const usual = USUAL_LOOK[kind];
  const tidy: LineLook = {
    ...(look.dash && { dash: look.dash }),
    ...(look.cap && look.cap !== usual.cap && { cap: look.cap }),
    ...(look.join && look.join !== usual.join && { join: look.join }),
    ...(look.blur && { blur: look.blur }),
    ...(look.offset && { offset: look.offset }),
  };
  return Object.keys(tidy).length > 0 ? tidy : null;
}

/** A look as stored, null when there is none, undefined when it is not one we can read. */
export function readLook(value: unknown): LineLook | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) return undefined;
  const { dash, cap, join, blur, offset } = value;
  if (dash !== undefined && !isDash(dash)) return undefined;
  if (cap !== undefined && !CAPS.includes(cap)) return undefined;
  if (join !== undefined && !JOINS.includes(join)) return undefined;
  if (blur !== undefined && !(isNumber(blur) && blur >= 0)) return undefined;
  if (offset !== undefined && !isNumber(offset)) return undefined;
  return {
    ...(dash !== undefined && { dash }),
    ...(cap !== undefined && { cap: cap as LineCap }),
    ...(join !== undefined && { join: join as LineJoin }),
    ...(blur !== undefined && { blur }),
    ...(offset !== undefined && { offset }),
  };
}

/** An order as stored, null when there is none, undefined when it is not one we can read. */
export function readOrder(value: unknown): OrderSettings | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) return undefined;
  const { attribute, top } = value;
  if (typeof attribute !== "string" || (top !== "small" && top !== "large")) return undefined;
  return { attribute, top };
}

// ------------------------------------------------------------ into a layer

/** A line layer with a look. `grow` writes pixels as the drawing's zoom settings make them. */
export function withLook(
  layer: StyleLayer,
  look: LineLook | null | undefined,
  grow: (pixels: number) => unknown,
): StyleLayer {
  if (!look) return layer;
  const { paint, layout, ...rest } = layer;
  const own = {
    ...(layout as object | undefined),
    ...(look.cap && { "line-cap": look.cap }),
    ...(look.join && { "line-join": look.join }),
  };
  return {
    ...rest,
    ...(Object.keys(own).length > 0 && { layout: own }),
    paint: {
      ...(paint as object | undefined),
      ...(look.dash && { "line-dasharray": look.dash }),
      ...(look.blur && { "line-blur": grow(look.blur) }),
      ...(look.offset && { "line-offset": grow(look.offset) }),
    },
  } as StyleLayer;
}

const SORT_KEYS: Record<string, string> = {
  circle: "circle-sort-key",
  line: "line-sort-key",
  fill: "fill-sort-key",
};

/** Below every value in the data: what a feature without a value counts as. */
const LOWEST = -1e15;

/** MapLibre draws the highest key last, on top. Without a value a feature lies at the bottom. */
function sortKey({ attribute, top }: OrderSettings): unknown[] {
  const none = top === "large" ? LOWEST : -LOWEST;
  const value = ["to-number", ["coalesce", ["get", attribute], none], none];
  return top === "large" ? value : ["-", value];
}

/** A circle, line or fill layer with an order, which takes the place of one from the size. */
export function withOrder(layer: StyleLayer, order: OrderSettings | null | undefined): StyleLayer {
  const property = SORT_KEYS[layer.type];
  if (!order || !property) return layer;
  const { layout, paint, ...rest } = layer;
  const { [property]: _bySize, ...others } = (layout ?? {}) as Record<string, unknown>;
  const own = { ...others, ...(order.attribute && { [property]: sortKey(order) }) };
  return {
    ...rest,
    ...(Object.keys(own).length > 0 && { layout: own }),
    ...(paint !== undefined && { paint }),
  } as StyleLayer;
}

/** How far from its place a line reaches where it is largest: its offset and half its width. */
export const reachOf = (offset: number, width: number, factor: number): number =>
  (Math.abs(offset) + width / 2) * Math.max(1, factor);

/**
 * The order of circles after their size's field changed from one to another
 * (empty: none). An order by the size's own field goes along with it, and a
 * size that is new gets one, small on top. Circles that were sized before
 * D-232 have none, and keep the order that is in their size.
 */
export function orderAlong(
  order: OrderSettings | null | undefined,
  from: string,
  to: string,
): OrderSettings | null | undefined {
  if (from === to) return order;
  if (order && (from === "" || order.attribute !== from)) return order;
  if (!order && from !== "") return order;
  return to === "" ? null : { attribute: to, top: order?.top ?? "small" };
}

// ------------------------------------------------------------ out of a layer

/** The order a sort key was written for; null for any other key. */
function orderOf(key: unknown): OrderSettings | null {
  if (!Array.isArray(key)) return null;
  const top = key[0] === "-" ? "small" : "large";
  const value: unknown = top === "small" ? key[1] : key;
  const attribute: unknown = Array.isArray(value) ? value[1]?.[1]?.[1] : undefined;
  if (typeof attribute !== "string" || attribute === "") return null;
  const order: OrderSettings = { attribute, top };
  return JSON.stringify(sortKey(order)) === JSON.stringify(key) ? order : null;
}

/** Whether the form writes and reads back a dash or a sort key of this value. */
export const isFormsOwn = (key: string, value: unknown): boolean =>
  key === "line-dasharray" ? isDash(value) : key.endsWith("-sort-key") && orderOf(value) !== null;

/** A layer without its order, and that order; null when the form could not have written it. */
function takeOrder(layer: StyleLayer): { layer: StyleLayer; order: OrderSettings | null } | null {
  const property = SORT_KEYS[layer.type];
  if (!property || !isObject(layer.layout) || !(property in layer.layout))
    return { layer, order: null };
  const { layout, ...rest } = layer;
  const { [property]: key, ...others } = layout as Record<string, unknown>;
  const order = orderOf(key);
  if (!order) return null;
  const left = Object.keys(others).length > 0 ? { ...rest, layout: others } : rest;
  return { layer: left as StyleLayer, order };
}

/** A line layer as one of the usual look, and what it had instead; null when it is more than a look. */
function takeLook(
  layer: StyleLayer,
  kind: LineKind,
): { layer: StyleLayer; look: LineLook | null } | null {
  const { layout = {}, paint = {}, ...rest } = layer;
  if (!isObject(layout) || !isObject(paint)) return null;
  // MapLibre's own ends and corners where the layer says nothing.
  const { "line-cap": cap = "butt", "line-join": join = "miter", ...others } = layout;
  const { "line-dasharray": dash, "line-blur": blur, "line-offset": offset, ...plain } = paint;
  if (Object.keys(others).length > 0) return null;
  const look = readLook({ dash, cap, join, blur, offset });
  if (!look) return null;
  const usual = USUAL_LOOK[kind];
  return {
    layer: {
      ...rest,
      ...(kind === "line" && { layout: { "line-cap": usual.cap, "line-join": usual.join } }),
      paint: plain,
    } as StyleLayer,
    look: tidyLook(look, kind),
  };
}

export interface LineSettings {
  line?: LineLook | null;
  outline?: LineLook | null;
  order?: OrderSettings | null;
}

/**
 * The layers of one drawing's shape without what this file writes, and the
 * settings that write it; null when a layer has more than the form writes.
 * `parts` says what each layer is, where it is a line.
 */
export function takeLineSettings(
  layers: StyleLayer[],
  parts: readonly (LineKind | "both" | null)[],
): { layers: StyleLayer[]; settings: LineSettings } | null {
  const settings: LineSettings = {};
  const orders = new Set<string>();
  const plain: StyleLayer[] = [];
  for (const [index, given] of layers.entries()) {
    const part = given.type === "line" ? parts[index] : null;
    // The form orders fills, lines and circles, never outlines: they have one colour.
    const taken = part === "outline" || part === "both" ? null : takeOrder(given);
    if (part !== "outline" && part !== "both") {
      if (!taken) return null;
      orders.add(JSON.stringify(taken.order));
    }
    const layer = taken?.layer ?? given;
    if (!part) {
      plain.push(layer);
      continue;
    }
    const look = takeLook(layer, part === "line" ? "line" : "outline");
    if (!look) return null;
    plain.push(look.layer);
    if (part === "both") {
      // One layer for lines and outlines, as the starting style has: both look like it. Also
      // where it says nothing, which is usual for an outline and not for a line.
      const line = takeLook(layer, "line")?.look;
      if (line) settings.line = line;
    }
    if (look.look) settings[part === "line" ? "line" : "outline"] = look.look;
  }
  if (orders.size > 1) return null;
  const order = JSON.parse([...orders][0] ?? "null") as OrderSettings | null;
  if (order) settings.order = order;
  return { layers: plain, settings };
}
