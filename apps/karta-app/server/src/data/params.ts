/**
 * Request filters as row rules (D-088, D-090), shared by the OGC routes and
 * the item API. Every rule is compiled by `compileRowRule`, so a filter is
 * bound and cast exactly as a team's row rule is.
 */
import { attributeKind, type RowRule } from "@karta/job-types/row-rule";
import type { LayerAttribute } from "../db/schema.js";
import type { ParsedCrs } from "./crs.js";

/** A request parameter that does not parse or does not fit the layer: 400. */
export class ParamError extends Error {
  constructor(
    message: string,
    /** Machine-readable code, e.g. `invalid_parameter`, `invalid_cursor`, `offset_too_large`. */
    readonly code: string = "invalid_parameter",
  ) {
    super(message);
  }
}

/** What the converters read of a layer. */
export interface ParamLayer {
  attributes: readonly LayerAttribute[];
  geometryColumn: string | null;
  timeAttribute?: string | null;
}

/** Query parameters of OGC API Features and kartaCMS that an attribute cannot shadow. */
export const RESERVED_PARAMETERS: ReadonlySet<string> = new Set([
  "limit",
  "bbox",
  "bbox-crs",
  "filter",
  "filter-lang",
  "filter-crs",
  "datetime",
  "crs",
  "f",
  "cursor",
  "token",
  "api_key",
  "map",
]);

const NUMBER = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:[eE][+-]?\d{1,3})?$/;
const MAX_NUMBER = 100;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?)?(?:[Zz]|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)?$/;
/** RFC 3339 date-time: seconds and an offset are required. */
const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT = 1000;
const MAX_CONTAINS = 200;

function validDate(y: string, m: string, d: string): boolean {
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return (
    date.getUTCFullYear() === Number(y) &&
    date.getUTCMonth() === Number(m) - 1 &&
    date.getUTCDate() === Number(d)
  );
}

function validTime(h?: string, mi?: string, s?: string): boolean {
  return (
    (h === undefined || Number(h) <= 23) &&
    (mi === undefined || Number(mi) <= 59) &&
    (s === undefined || Number(s) <= 60)
  );
}

function attribute(layer: ParamLayer, attr: string): LayerAttribute {
  const found =
    attr !== layer.geometryColumn ? layer.attributes.find((a) => a.name === attr) : undefined;
  if (!found) throw new ParamError(`“${attr}” is not an attribute of this collection.`);
  return found;
}

/**
 * Whether text is a number PostgreSQL can compare with any numeric column: one
 * that a double can hold, since numeric is converted to it for real and double
 * precision columns, and that conversion fails outside its range.
 */
export function isNumberText(text: string): boolean {
  if (text.length > MAX_NUMBER) return false;
  const mantissa = NUMBER.exec(text)?.[1];
  if (mantissa === undefined) return false;
  const value = Number(text);
  return Number.isFinite(value) && (value !== 0 || !/[1-9]/.test(mantissa));
}

/** PostgreSQL text holds no NUL, and UTF-8 no half of a surrogate pair. */
const isStorable = (text: string) => !text.includes("\0") && !/\p{Surrogate}/u.test(text);
const NOT_STORABLE = "cannot be compared with a NUL character or half a character.";

/**
 * Text as a constant for an attribute, parsed by its kind. A number is kept as
 * its text: it is bound and cast to numeric in SQL, so a bigint keeps every
 * digit.
 */
export function attributeValue(a: LayerAttribute, text: string): string | boolean {
  const attr = a.name;
  switch (attributeKind(a.type)) {
    case "number": {
      const t = text.trim();
      if (isNumberText(t)) return t;
      throw new ParamError(`“${attr}” must be a number.`);
    }
    case "boolean": {
      const t = text.trim().toLowerCase();
      if (t === "true" || t === "false") return t === "true";
      throw new ParamError(`“${attr}” must be true or false.`);
    }
    case "date": {
      const m = DATE.exec(text.trim());
      if (m?.[1] && m[2] && m[3] && validDate(m[1], m[2], m[3])) return text.trim();
      throw new ParamError(`“${attr}” must be a date, as YYYY-MM-DD.`);
    }
    case "timestamp":
    case "timestamptz": {
      const t = text.trim();
      const m = TIMESTAMP.exec(t);
      if (m?.[1] && m[2] && m[3] && validDate(m[1], m[2], m[3]) && validTime(m[4], m[5], m[6]))
        return t;
      throw new ParamError(`“${attr}” must be a date and time, as in 2024-05-01T12:00:00Z.`);
    }
    case "uuid":
      if (UUID.test(text.trim())) return text.trim();
      throw new ParamError(`“${attr}” must be a UUID.`);
    case "text":
      if (text.length > MAX_TEXT)
        throw new ParamError(`“${attr}” must be at most ${MAX_TEXT} characters.`);
      if (!isStorable(text)) throw new ParamError(`“${attr}” ${NOT_STORABLE}`);
      return text;
    default:
      throw new ParamError(`“${attr}” cannot be filtered on.`);
  }
}

/** `attr = value`, the text parsed by the attribute's kind. */
export function equalityRule(layer: ParamLayer, attr: string, text: string): RowRule {
  const a = attribute(layer, attr);
  return { attr, op: "eq", value: attributeValue(a, text) };
}

/** Case-insensitive substring match on a text attribute (item API only). */
export function containsRule(layer: ParamLayer, attr: string, text: string): RowRule {
  const a = attribute(layer, attr);
  if (attributeKind(a.type) !== "text") {
    throw new ParamError(`“${attr}” is not text: use an equality filter.`);
  }
  if (text.length > MAX_CONTAINS) {
    throw new ParamError(`A contains filter must be at most ${MAX_CONTAINS} characters.`);
  }
  if (!isStorable(text)) throw new ParamError(`A contains filter ${NOT_STORABLE}`);
  return { attr, op: "contains", value: text };
}

/** One end of a datetime value: a date, or an RFC 3339 date-time. */
interface Instant {
  /** The text as given (trimmed). */
  text: string;
  dateOnly: boolean;
  /** Milliseconds since the epoch; a date counts from 00:00 UTC. */
  ms: number;
}

function parseInstant(text: string): Instant | undefined {
  const d = DATE.exec(text);
  if (d?.[1] && d[2] && d[3]) {
    return validDate(d[1], d[2], d[3])
      ? { text, dateOnly: true, ms: Date.parse(`${text}T00:00:00Z`) }
      : undefined;
  }
  const t = RFC3339.exec(text);
  if (!t?.[1] || !t[2] || !t[3] || !validDate(t[1], t[2], t[3]) || !validTime(t[4], t[5], t[6])) {
    return undefined;
  }
  const ms = Date.parse(text.replace(" ", "T").toUpperCase());
  return Number.isNaN(ms) ? undefined : { text, dateOnly: false, ms };
}

/**
 * The `datetime` parameter (OGC API Features Part 1) as a rule on the layer's
 * time attribute: an instant, or an interval `a/b`, `../b`, `a/..`, `a/`, `/b`.
 * Null when there is nothing to filter: no time attribute (D-088), or an
 * interval open at both ends. A malformed value throws `ParamError`, with or
 * without a time attribute.
 */
export function datetimeRule(layer: ParamLayer, text: string): RowRule | null {
  const value = text.trim();
  const bad = () =>
    new ParamError(
      "datetime must be an RFC 3339 date-time or date, or an interval such as 2024-01-01T00:00:00Z/.. .",
    );
  let start: Instant | undefined;
  let end: Instant | undefined;
  let instant = false;
  const parts = value.split("/");
  if (parts.length === 1) {
    start = parseInstant(value);
    if (!start) throw bad();
    end = start;
    instant = true;
  } else if (parts.length === 2) {
    const [a = "", b = ""] = parts.map((p) => p.trim());
    const open = (p: string) => p === "" || p === "..";
    start = open(a) ? undefined : parseInstant(a);
    end = open(b) ? undefined : parseInstant(b);
    if ((!open(a) && !start) || (!open(b) && !end)) throw bad();
    if (start && end && start.ms > end.ms) {
      throw new ParamError("datetime: the interval ends before it starts.");
    }
  } else {
    throw bad();
  }

  const attr = layer.timeAttribute;
  if (!attr) return null;
  const found = layer.attributes.find((a) => a.name === attr);
  const kind = found ? attributeKind(found.type) : "other";
  if (kind !== "date" && kind !== "timestamp" && kind !== "timestamptz") return null;

  // A date-only end on a timestamp covers its whole day.
  const from = (i: Instant) =>
    kind === "date" ? i.text.slice(0, 10) : i.dateOnly ? `${i.text}T00:00:00Z` : i.text;
  const to = (i: Instant) =>
    kind === "date" ? i.text.slice(0, 10) : i.dateOnly ? `${i.text}T23:59:59.999999Z` : i.text;

  if (instant && start && (kind === "date" || !start.dateOnly)) {
    return { all: [{ attr, op: "eq", value: from(start) }] };
  }
  const rules: RowRule[] = [];
  if (start) rules.push({ attr, op: "ge", value: from(start) });
  if (end) rules.push({ attr, op: "le", value: to(end) });
  const [first, ...rest] = rules;
  return first ? { all: [first, ...rest] } : null;
}

/**
 * A box of 4 numbers, or of 6 whose heights are dropped (2D only), in the CRS's
 * axis order; `name` starts the messages. Boxes in degrees may cross the
 * antimeridian (west > east) but not the poles; one reaching past a pole is
 * clamped to it, as clients often build boxes from rough extents.
 */
export function boxOf(
  n: readonly number[],
  crs: ParsedCrs,
  name: string,
): [number, number, number, number] {
  if ((n.length !== 4 && n.length !== 6) || !n.every(Number.isFinite)) {
    throw new ParamError(`${name} must be 4 or 6 comma-separated numbers.`);
  }
  const box = (n.length === 6 ? [n[0], n[1], n[3], n[4]] : [...n]) as [
    number,
    number,
    number,
    number,
  ];
  const [a, b, c, d] = box;
  if (crs.latLon || crs.srid === 4326) {
    // The latitude is the first axis when latLon.
    const [si, ni] = crs.latLon ? ([0, 2] as const) : ([1, 3] as const);
    if (box[si] > box[ni]) {
      throw new ParamError(`${name}: the south edge must be at most the north edge.`);
    }
    box[si] = Math.max(box[si], -90);
    box[ni] = Math.min(box[ni], 90);
    if (box[si] > box[ni]) throw new ParamError(`${name}: the box lies beyond a pole.`);
  } else if (a > c || b > d) {
    throw new ParamError(`${name}: each lower corner value must be at most the upper one.`);
  }
  return box;
}

/** Attributes that can be filtered with `?name=value` (OGC API Features Part 3). */
export function queryableAttributes(layer: ParamLayer): LayerAttribute[] {
  return layer.attributes.filter(
    (a) =>
      a.name !== layer.geometryColumn &&
      !RESERVED_PARAMETERS.has(a.name) &&
      attributeKind(a.type) !== "other",
  );
}
