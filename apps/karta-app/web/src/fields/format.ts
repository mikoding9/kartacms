/**
 * How one attribute's value is shown (D-158, D-159), for the viewer, the admin's
 * maps and the Data tab. No React and nothing heavy: the viewer includes it. The
 * Markdown parser is behind showMarkdown (markdown.ts).
 *
 * - Without settings a value shows as stored. Settings that do not suit the
 *   attribute's kind are ignored.
 * - Tiles, GeoJSON and published files write the same value differently: a number
 *   may be a string, a timestamp `2026-12-23 10:00:00+00` or ISO 8601. Both are read;
 *   what cannot be, or would lose digits as a double, shows as stored.
 * - A `date` never shifts by a time zone and a `timestamp` keeps its own clock; only
 *   `timestamptz` is converted to the reader's zone.
 */
import { fillTemplate } from "@karta/job-types/address-template";
import type { AttributeKind } from "@karta/job-types/row-rule";
import type { LayerField } from "../api/types.ts";
import { markdownLine } from "./markdown.ts";

export type FieldKind = AttributeKind;
export type FieldView = { name: string; kind: FieldKind } & Omit<LayerField, "name">;

export interface Formatted {
  text: string;
  isNull: boolean;
  /** The stored value, when `text` shows it differently or rounded: for a tooltip. */
  full?: string;
  /** A checked http(s) address. An image has it too, for where only a link fits. */
  href?: string;
  /** A checked https address to load as an image. */
  image?: string;
  /** `text` is Markdown (D-189): where it can't be drawn as such, `formatLine` has a line. */
  markdown?: true;
}

export interface FormatOptions {
  /** Defaults to the browser's. */
  locale?: string;
  /** For `timestamptz`; defaults to the browser's. */
  timeZone?: string;
}

export function formatField(
  value: unknown,
  field: FieldView | undefined,
  options: FormatOptions = {},
): Formatted {
  if (value === null || value === undefined) return { text: "—", isNull: true };
  const stored = typeof value === "object" ? JSON.stringify(value) : String(value);
  const written = typeof value === "number" ? String(withoutNoise(value)) : stored;
  const plain = { text: written, isNull: false };
  if (!field || stored.trim() === "") return plain;
  const { kind, format, display, template } = field;
  const label = choiceLabel(stored, value, field);
  if (label !== undefined) {
    const address = template === undefined ? undefined : addressOf(value, stored, field);
    return { text: label, isNull: false, full: stored, ...address };
  }
  if (kind === "text") {
    return display === "markdown"
      ? { ...plain, markdown: true }
      : { ...plain, ...addressOf(value, stored, field) };
  }
  if (kind === "number") {
    const address = addressOf(value, stored, field);
    if (!format) return { ...plain, ...address };
    const number = formatNumber(written, format, options.locale);
    return {
      ...plain,
      ...number,
      ...address,
      text: `${format.prefix ?? ""}${number.text}${format.suffix ?? ""}`,
    };
  }
  if (format?.date && (kind === "date" || kind === "timestamp" || kind === "timestamptz")) {
    const text = formatDate(stored, kind, format.date, options);
    if (text !== null && text !== stored) return { ...plain, text, full: stored };
  }
  return plain;
}

/** The value in one line, for a title or a legend: Markdown without its marks. */
/**
 * A 4-byte number (`real`) arrives as an 8-byte one: 5.2 as 5.199999809265137. This gives back
 * the shortest number that is the same one in 4 bytes. Others, and those of few digits, stay.
 */
export function withoutNoise(value: number): number {
  if (Number.isInteger(value) || Math.fround(value) !== value) return value;
  if (String(value).replace(/\D/g, "").length <= 12) return value;
  for (let digits = 1; digits <= 9; digits += 1) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === value) return short;
  }
  return value;
}

export function formatLine(
  value: unknown,
  field: FieldView | undefined,
  options: FormatOptions = {},
): string {
  const { text, markdown } = formatField(value, field, options);
  return markdown ? markdownLine(text) : text;
}

/** Where a link or an image leads: the value itself, or the template filled with it (D-188). */
function addressOf(
  value: unknown,
  stored: string,
  { kind, display, template }: FieldView,
): Pick<Formatted, "href" | "image"> | undefined {
  if (display !== "link" && display !== "image") return undefined;
  let address: string | undefined = stored;
  if (template !== undefined) {
    const fits = kind === "number" ? isWhole(value, stored) : kind === "text";
    address = fits ? fillTemplate(template, stored) : undefined;
  } else if (kind !== "text") return undefined;
  const href = address && webAddress(address, display === "image");
  if (!href) return undefined;
  return display === "image" ? { href, image: href } : { href };
}

/** Digits only, and not a double that may stand for another number. */
const isWhole = (value: unknown, stored: string) =>
  /^-?\d+$/.test(stored) && (typeof value !== "number" || Number.isSafeInteger(value));

/**
 * The label of the choice with this value (D-180), or undefined. A whole number that a
 * double can't hold may stand for another one, so it gets none.
 */
export function choiceLabel(
  stored: string,
  value: unknown,
  { kind, rules }: FieldView,
): string | undefined {
  if (!rules?.choices) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    return undefined;
  }
  const same =
    kind === "number"
      ? (choice: string) => choice === stored || numberKey(choice) === numberKey(stored)
      : (choice: string) => choice === stored;
  return rules.choices.find((choice) => same(String(choice.value)))?.label;
}

/** The same for every way to write a number; the text itself for what isn't one. */
function numberKey(text: string): string {
  const digits = text.length > 400 ? null : digitsOf(text);
  if (!digits) return text;
  return text.startsWith("-") && digits.key !== "0" ? `-${digits.key}` : digits.key;
}

/** The names in display order: the configured ones first, in their order, then the rest. */
export function orderFields(names: readonly string[], fields: readonly FieldView[]): string[] {
  const known = new Set(names);
  const configured = fields.map((field) => field.name).filter((name) => known.has(name));
  return [...new Set([...configured, ...names])];
}

/** The address if it is a full http(s) one (https only for an image), else undefined. */
export function webAddress(text: string, httpsOnly: boolean): string | undefined {
  // `URL` also takes `https:host` and `https:\\host`: ask for the slashes.
  if (!(httpsOnly ? /^\s*https:\/\//i : /^\s*https?:\/\//i).test(text)) return undefined;
  try {
    return new URL(text).href;
  } catch {
    return undefined;
  }
}

// Creating an Intl formatter is slow, and the Data tab formats every cell.
const formatters = new Map<string, Intl.NumberFormat | Intl.DateTimeFormat>();
function cached<T extends Intl.NumberFormat | Intl.DateTimeFormat>(
  create: new (locale: string | undefined, options: object) => T,
  locale: string | undefined,
  options: object,
): T {
  const key = JSON.stringify([locale, options]);
  let formatter = formatters.get(key) as T | undefined;
  if (!formatter) {
    formatter = new create(locale, options);
    formatters.set(key, formatter);
  }
  return formatter;
}

/** A decimal number's significant digits and exponent, so `12.50` and `12.5` compare equal. */
function digitsOf(text: string) {
  const match = /^[+-]?(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(text);
  if (!match || !(match[1] || match[2])) return null;
  const [, whole = "", fraction = "", exponent = "0"] = match;
  const digits = (whole + fraction).replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  const scale = Number(exponent) - fraction.length + digits.length - significant.length;
  return significant
    ? { key: `${significant}e${scale}`, whole: significant.length + scale, places: -scale }
    : { key: "0", whole: 0, places: 0 };
}

function formatNumber(
  stored: string,
  { decimals, thousands }: NonNullable<LayerField["format"]>,
  locale: string | undefined,
): { text: string; full?: string } {
  // Far longer than any number shown, and slow to take apart.
  if (stored.length > 400) return { text: stored };
  const digits = digitsOf(stored);
  if ((decimals === undefined && !thousands) || !digits) return { text: stored };
  const number = Number(stored);
  const exact = digitsOf(String(number))?.key === digits.key;
  // A double holds 15 digits: enough for what is shown, or the value stays as stored.
  const fits =
    decimals === undefined
      ? exact && digits.places <= 20
      : exact || Math.max(digits.whole, 0) + decimals <= 15;
  if (!fits || (digits.whole > 15 && !Number.isSafeInteger(Math.trunc(number)))) {
    return { text: stored };
  }
  const text = cached(Intl.NumberFormat, locale, {
    minimumFractionDigits: decimals ?? 0,
    maximumFractionDigits: decimals ?? Math.max(digits.places, 0),
    useGrouping: thousands === true,
    // No "-0" for a small negative number.
    signDisplay: "negative",
  }).format(number);
  return decimals !== undefined && digits.places > decimals ? { text, full: stored } : { text };
}

const DATE_TIME =
  /^(\d{4})[-/](\d\d)[-/](\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?\s*(?:(Z)|([+-])(\d\d):?(\d\d)?)?)?$/i;

/** The date in the asked style, or null when it cannot be read. */
function formatDate(
  stored: string,
  kind: "date" | "timestamp" | "timestamptz",
  style: "short" | "medium" | "long" | "iso",
  { locale, timeZone }: FormatOptions,
): string | null {
  const match = DATE_TIME.exec(stored.trim());
  if (!match) return null;
  const [, year, month, day, hour = "00", minute = "00", second = "00"] = match;
  const [, , , , , , , utc, sign, zoneHours, zoneMinutes = "0"] = match;
  const isDate = kind === "date";
  const wall = isDate
    ? `${year}-${month}-${day}T00:00:00`
    : `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  let time = Date.parse(`${wall}Z`);
  // Some engines roll 31 February over instead of refusing it.
  if (Number.isNaN(time) || isoWall(time) !== wall) return null;
  const zoned = kind === "timestamptz";
  if (zoned) {
    // Without its offset, the moment is unknown.
    if (!utc && !sign) return null;
    const offset = Number(zoneHours ?? 0) * 60 + Number(zoneMinutes);
    time -= (sign === "-" ? -offset : offset) * 60_000;
  }
  if (style === "iso") {
    if (isDate) return wall.slice(0, 10);
    return zoned ? isoInZone(time, timeZone) : wall;
  }
  return cached(Intl.DateTimeFormat, locale, {
    dateStyle: style,
    ...(isDate ? {} : { timeStyle: "short" }),
    timeZone: zoned ? timeZone : "UTC",
  }).format(time);
}

const isoWall = (time: number) => new Date(time).toISOString().slice(0, 19);

/** `2026-12-23T11:00:00+01:00`: the moment on the zone's clock, with its offset. */
function isoInZone(time: number, timeZone: string | undefined): string {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  const clock = cached(Intl.DateTimeFormat, "en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZone,
  });
  for (const { type, value } of clock.formatToParts(time)) parts[type] = value;
  const date = `${parts.year?.padStart(4, "0")}-${parts.month}-${parts.day}`;
  const wall = `${date}T${parts.hour}:${parts.minute}:${parts.second}`;
  const offset = Math.round((Date.parse(`${wall}Z`) - time) / 60_000);
  const two = (n: number) => String(n).padStart(2, "0");
  const size = Math.abs(offset);
  return `${wall}${offset < 0 ? "-" : "+"}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}
