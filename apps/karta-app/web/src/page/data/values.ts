/** How values and numbers of the data blocks read (D-214), and which colour a value has. */
import type { ChartBlock, DataPart, DataValue, LineStep, Measure } from "@karta/job-types/map-data";
import { type FieldView, formatLine } from "../../fields/format.ts";
import type { Legend, LegendSymbol } from "../../legend/types.ts";

export function valueText(value: DataValue, field: FieldView | undefined): string {
  if (value === null) return "No value";
  if (value === "") return "Empty text";
  if (typeof value === "boolean" && !field?.rules?.choices) return value ? "Yes" : "No";
  return formatLine(value, field);
}

/**
 * The number of a block (D-214). The smallest and the largest are values of the field, so
 * they are written as the field is everywhere: separators only where its settings ask for
 * them, as a year has none. A count, a sum and an average are Karta's own numbers: they
 * have separators, unless the field has a format, which then says.
 */
export function totalText(
  value: number | string | null,
  measure: Measure | undefined,
  field: FieldView | undefined,
  decimals: number | undefined,
): string {
  if (value === null) return "—";
  const own = measure !== undefined && measure.of !== "count" ? field : undefined;
  if (typeof value === "string") return formatLine(value, own);
  if (own?.format && decimals === undefined) return formatLine(value, own);
  if (measure?.of === "min" || measure?.of === "max") {
    // A visitor's page knows only the fields that have settings.
    const view: FieldView = own ?? { name: measure.field ?? "", kind: "number" };
    return decimals === undefined
      ? formatLine(Number(value.toFixed(Math.abs(value) < 100 ? 2 : 0)), view)
      : formatLine(value, { ...view, format: { ...view.format, decimals } });
  }
  const text = new Intl.NumberFormat(undefined, {
    minimumFractionDigits: decimals ?? 0,
    maximumFractionDigits: decimals ?? (Math.abs(value) < 100 ? 2 : 0),
  }).format(value);
  return own ? `${own.format?.prefix ?? ""}${text}${own.format?.suffix ?? ""}` : text;
}

export const shortNumber = (value: number) =>
  new Intl.NumberFormat(undefined, {
    notation: Math.abs(value) >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: Math.abs(value) < 10 ? 2 : 1,
  }).format(value);

export const shareText = (share: number) =>
  share > 0 && share < 0.01
    ? "<1%"
    : new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 0 }).format(
        share,
      );

/** The first day of a step, as text. */
export function stepText(day: string, every: LineStep): string {
  const options: Intl.DateTimeFormatOptions =
    every === "year"
      ? { year: "numeric" }
      : every === "month"
        ? { year: "numeric", month: "short" }
        : { year: "numeric", month: "short", day: "numeric" };
  const date = new Date(`${day}T00:00:00Z`);
  return new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" }).format(date);
}

/** Every step from the first to the last, also those without rows. */
export function allSteps(first: string, last: string, every: LineStep): string[] {
  const steps: string[] = [];
  const date = new Date(`${first}T00:00:00Z`);
  const end = Date.parse(`${last}T00:00:00Z`);
  while (date.getTime() <= end && steps.length < 12_000) {
    steps.push(date.toISOString().slice(0, 10));
    if (every === "year") date.setUTCFullYear(date.getUTCFullYear() + 1);
    else if (every === "month") date.setUTCMonth(date.getUTCMonth() + 1);
    else date.setUTCDate(date.getUTCDate() + (every === "week" ? 7 : 1));
  }
  return steps;
}

/** Round numbers from 0, or below it, to above the largest. */
export function ticks(low: number, high: number, wanted = 3): number[] {
  const from = Math.min(0, low);
  const to = Math.max(0, high);
  const raw = (to - from) / wanted;
  if (!(raw > 0)) return [0, 1];
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((m) => m * power >= raw) ?? 10) * power;
  const out: number[] = [];
  for (let n = Math.floor(from / step); n <= Math.ceil(to / step); n++) {
    out.push(Number((n * step).toPrecision(12)));
  }
  return out;
}

export const REST_COLOUR = "var(--color-neutral-400)";
/** The fixed order of page.css; past them everything is the rest. */
export const seriesColour = (at: number) =>
  at < 6 ? `var(--karta-series-${at + 1})` : REST_COLOUR;

const symbolColour = (symbol: LegendSymbol | undefined): string | null => {
  if (!symbol || symbol.kind === "unknown") return null;
  return symbol.kind === "line" ? (symbol.strokes.at(-1)?.color ?? null) : symbol.color;
};

/** What a value is compared by; no value is another than the text "null". */
export const textOf = (value: DataValue) => (value === null ? null : String(value));

/** The colours that the block's author chose for values (D-233), by the same texts as a legend's. */
export function ownColours({ colors = [] }: ChartBlock): (value: DataValue) => string | undefined {
  const own = new Map(colors.map(({ value, color }) => [textOf(value), color]));
  return (value) => own.get(textOf(value));
}

/** The colours a legend gives to values, as text; null is no value. */
export interface LegendColours {
  named: ReadonlyMap<string | null, string>;
  /** For each rule with a colour for all other values: that colour, and the values it is not for. */
  others: readonly { colour: string; except: ReadonlySet<string | null> }[];
}

export function legendColours(legend: Legend | null | undefined): LegendColours {
  const named = new Map<string | null, string>();
  const others: { colour: string; except: Set<string | null> }[] = [];
  for (const block of legend?.blocks ?? []) {
    if (block.kind !== "rows") continue;
    for (const { key, symbols, values } of block.rows) {
      const colour = symbolColour(symbols[0]);
      if (!values || !colour) continue;
      const texts = values.map(textOf);
      if (key === "other") others.push({ colour, except: new Set(texts) });
      else for (const text of texts) named.set(text, colour);
    }
  }
  return { named, others };
}

/**
 * A colour for each part. The map's own where its legend knows most of the values,
 * as the chart then is about the same thing; a value that the map draws in the colour
 * for all others has that one here too. Else the fixed order, by when a value was
 * first seen: `seen` keeps that, so that filtering repaints nothing.
 */
export function partColours(
  parts: readonly Pick<DataPart, "value">[],
  { named, others }: LegendColours,
  seen: Map<DataValue, number>,
): string[] {
  const values = parts.map((part) => part.value);
  const texts = values.map(textOf);
  const some = texts.filter((text) => text !== null);
  const known = some.filter((text) => named.has(text)).length;
  if (known > 0 && known * 2 >= some.length) {
    // The rule that these values are about; with several, which one draws the rest is not known.
    const about = others.filter(({ except }) => some.some((text) => except.has(text)));
    const other = about.length === 1 ? about[0] : undefined;
    return texts.map(
      (text) => named.get(text) ?? (other && !other.except.has(text) ? other.colour : REST_COLOUR),
    );
  }
  const taken = new Set(values.flatMap((v) => seen.get(v) ?? []));
  return values.map((value) => {
    let at = seen.get(value);
    if (at === undefined || at >= 6) {
      at = [0, 1, 2, 3, 4, 5].find((slot) => !taken.has(slot)) ?? 6;
      taken.add(at);
      seen.set(value, at);
    }
    return seriesColour(at);
  });
}
