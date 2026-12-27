/**
 * The colours of classes (D-233): edges that a person types, colours changed
 * by hand, and a colour that runs smoothly with the number. Pure: the form is
 * ColourEditors.tsx, and the layers are written in model.ts.
 *
 * Nothing says in the model which colours were changed by hand: they are the
 * ones that the chosen ramp would not give. So a style saved before has none.
 */
import { classColors, type RampName } from "./colors.ts";
import type { GraduatedSettings } from "./model.ts";

export const MIN_CLASSES = 2;
export const MAX_CLASSES = 10;

const rises = (values: readonly number[]) =>
  values.every((value, index) => index === 0 || value > (values[index - 1] as number));

/**
 * The colour between the values of `smooth`, each of which has its colour;
 * below the first and above the last it stays. In the form the legend draws as
 * a gradient (legend/derive.ts). Values that do not rise are skipped with their
 * colour, as edges are.
 */
export function smoothColor(value: unknown, settings: GraduatedSettings): unknown {
  const stops: unknown[] = [];
  let last = Number.NEGATIVE_INFINITY;
  settings.smooth?.forEach((at, index) => {
    const color = settings.colors[index];
    if (color === undefined || !(at > last)) return;
    stops.push(at, color);
    last = at;
  });
  if (stops.length < 4) return settings.colors[0] ?? settings.noDataColor;
  return ["interpolate", ["linear"], ["to-number", value], ...stops];
}

/** The numbers a person sees and can type: the edges, or with a smooth colour the value of each colour. */
export const pointsOf = (settings: GraduatedSettings) => settings.smooth ?? settings.breaks;

/** The settings with other edges or values. */
export const withPoints = (settings: GraduatedSettings, points: number[]): GraduatedSettings =>
  settings.smooth ? { ...settings, smooth: points } : { ...settings, breaks: points };

/** For each colour, whether it was changed by hand. */
export function changedByHand({ ramp, colors }: GraduatedSettings): boolean[] {
  const usual = classColors(ramp, colors.length);
  return colors.map((color, index) => color.toLowerCase() !== usual[index]);
}

export interface Recoloured {
  settings: GraduatedSettings;
  /** Colours changed by hand whose class is gone. */
  lost: string[];
}

/**
 * The settings with a colour of the ramp for each class, but where a class had
 * one changed by hand, that one. `from` says for each new class which of the
 * present ones it was; null for a new one.
 */
function recolour(
  settings: GraduatedSettings,
  from: readonly (number | null)[],
  ramp: RampName = settings.ramp,
): Recoloured {
  const byHand = changedByHand(settings);
  const usual = classColors(ramp, from.length);
  const colors = from.map((old, index) =>
    old !== null && byHand[old] ? (settings.colors[old] as string) : (usual[index] as string),
  );
  return {
    settings: { ...settings, ramp, classes: from.length, colors },
    lost: settings.colors.filter((_, index) => byHand[index] && !from.includes(index)),
  };
}

const each = (count: number) => Array.from({ length: count }, (_, index) => index);

/** Another ramp, or another number of classes; colours changed by hand stay with their class. */
export const withRamp = (settings: GraduatedSettings, ramp: RampName) =>
  recolour(settings, each(settings.colors.length), ramp).settings;
/** The top class stays the top one, as its colour is often about "the most"; the others stay by place. */
export const withCount = (settings: GraduatedSettings, count: number) => {
  const top = settings.colors.length - 1;
  return recolour(
    settings,
    each(count).map((index) => (index === count - 1 ? top : index < top ? index : null)),
  );
};
/**
 * Typed edges, or values, for another number of classes: they come and go at the
 * top end, and the others stay as they were typed. New ones go on in the last
 * step, or in smaller even ones where the data ends before.
 */
export function withOwnCount(settings: GraduatedSettings, count: number, max?: number): Recoloured {
  const more = count - settings.colors.length;
  const points = pointsOf(settings);
  const last = points.at(-1);
  if (last === undefined || more === 0)
    return { settings: withCount(settings, count).settings, lost: [] };
  let next: Recoloured = { settings, lost: [] };
  if (more < 0) {
    for (let left = more; left < 0; left += 1) {
      const { settings: now, lost } = removePoint(
        next.settings,
        pointsOf(next.settings).length - 1,
      );
      next = { settings: now, lost: [...next.lost, ...lost] };
    }
    return next;
  }
  const before = points.at(-2);
  let step = before === undefined ? Math.abs(last) || 1 : last - before;
  if (max !== undefined && max > last && last + step * more >= max) {
    const even = (max - last) / (more + 1);
    // Down to two digits: 116.7 is 110.
    const unit = 10 ** (Math.floor(Math.log10(even)) - 1);
    step = Math.floor(even / unit) * unit;
  }
  for (let at = 1; at <= more; at += 1) {
    const exact = last + step * at;
    const short = Number(exact.toPrecision(12));
    const above = pointsOf(next.settings).at(-1) ?? last;
    next = addPoint(next.settings, short > above ? short : exact);
  }
  return next;
}
/** Every colour as the ramp has it. */
export const withoutHandColors = (settings: GraduatedSettings): GraduatedSettings => ({
  ...settings,
  colors: classColors(settings.ramp, settings.colors.length),
});

/** An edge or value more, in its place. It splits a class, whose lower part keeps the colour. */
export function addPoint(settings: GraduatedSettings, value: number): Recoloured {
  const points = pointsOf(settings);
  const found = points.findIndex((point) => point > value);
  const at = found === -1 ? points.length : found;
  const count = settings.colors.length;
  // A value has its own colour; an edge starts the class above it.
  const place = settings.smooth ? at : at + 1;
  const from: (number | null)[] = each(count);
  from.splice(place, 0, null);
  return recolour(withPoints(settings, points.toSpliced(at, 0, value)), from);
}

/** An edge or value less. The two classes at an edge become one, with the lower one's colour if it may choose. */
export function removePoint(settings: GraduatedSettings, at: number): Recoloured {
  const from = each(settings.colors.length);
  const byHand = changedByHand(settings);
  const keepUpper = !settings.smooth && !byHand[at] && byHand[at + 1];
  from.splice(settings.smooth || keepUpper ? at : at + 1, 1);
  return recolour(withPoints(settings, pointsOf(settings).toSpliced(at, 1)), from);
}

/** Edges that were worked out, as a person would write them: six digits, and whole numbers as they are. */
function readable(points: number[]): number[] {
  const short = points.map((n) => (Number.isInteger(n) ? n : Number(n.toPrecision(6))));
  return rises(short) ? short : points;
}

/**
 * The present edges as a start for typed ones: those that rise, as only they
 * are drawn, with their classes. Without any there is one to begin with.
 */
export function toOwn(settings: GraduatedSettings): Recoloured {
  const smooth = settings.smooth != null;
  const points: number[] = [];
  const from: (number | null)[] = smooth ? [] : [0];
  pointsOf(settings).forEach((point, index) => {
    if (point <= (points.at(-1) ?? Number.NEGATIVE_INFINITY)) return;
    const color = smooth ? index : index + 1;
    if (color >= settings.colors.length) return;
    points.push(point);
    from.push(color);
  });
  while (points.length < (smooth ? MIN_CLASSES : MIN_CLASSES - 1)) {
    points.push((points.at(-1) ?? -1) + 1);
    from.push(null);
  }
  return recolour(withPoints({ ...settings, method: "own" }, readable(points)), from);
}

/**
 * Switches between steps and a smooth colour, with as many colours. A class's
 * colour is then the one at the value where the class began; the first one's
 * is at `low`, the smallest value there is, when that is known.
 */
export function withSmooth(
  settings: GraduatedSettings,
  smooth: boolean,
  low?: number,
): GraduatedSettings {
  const { smooth: values, ...steps } = settings;
  if (!smooth) return values ? { ...steps, breaks: values.slice(1) } : steps;
  if (values) return settings;
  const [first, second] = steps.breaks;
  if (first === undefined) return { ...steps, smooth: [] };
  const gap = second !== undefined && second > first ? second - first : 1;
  const start = low !== undefined && low < first ? low : first - gap;
  return { ...steps, smooth: [start, ...steps.breaks] };
}

/** How many classes to ask the statistics for: a smooth colour has one value more than edges between them. */
export const classesToAsk = (settings: Pick<GraduatedSettings, "classes" | "smooth">) =>
  settings.smooth ? Math.max(MIN_CLASSES, settings.classes - 1) : settings.classes;

/** The settings with the edges, or the values, that the statistics gave for `classesToAsk`. */
export function withStatistics(
  settings: GraduatedSettings,
  { min, max, breaks }: { min: number; max: number; breaks: number[] },
): GraduatedSettings {
  if (!settings.smooth) return { ...settings, breaks };
  return { ...settings, smooth: settings.classes === 2 ? [min, max] : [min, ...breaks, max] };
}

// ------------------------------------------------------------ typed numbers

const PLAIN = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i;
/** `1,234,567.8`: marks between thousands, then a decimal sign. */
const grouped = (mark: string, decimal: string) =>
  new RegExp(`^[+-]?\\d{1,3}(\\${mark}\\d{3})+(\\${decimal}\\d*)?$`);

/**
 * A number as people type it: with a decimal point or comma, and with spaces,
 * points or commas between thousands. `1,234` is either, so it is asked about.
 */
export function readTyped(text: string): { value: number } | { problem: string } {
  const plain = text
    .trim()
    .replace(/[−–]/g, "-")
    .replace(/(\d)[\s'’](?=\d{3}(\D|$))/g, "$1");
  if (plain === "") return { problem: "Type a number." };
  if (/^[+-]?[1-9]\d{0,2},\d{3}$/.test(plain)) {
    const decimal = plain.replace(",", ".");
    return { problem: `Write ${plain.replace(",", "")} or ${decimal}: the comma could mean both.` };
  }
  let number = plain;
  if (/^[^,.]*,[^,.]*$/.test(plain)) number = plain.replace(",", ".");
  else if (grouped(",", ".").test(plain)) number = plain.replaceAll(",", "");
  else if (/\..*[.,]/.test(plain) && grouped(".", ",").test(plain))
    number = plain.replaceAll(".", "").replace(",", ".");
  const value = Number(number);
  return PLAIN.test(number) && Number.isFinite(value)
    ? { value: value === 0 ? 0 : value }
    : { problem: "This is not a number." };
}

export interface TypedPoints {
  /** All of them, once each is a number and they rise; else null. */
  values: number[] | null;
  /** What is wrong with each; null where nothing is. */
  problems: (string | null)[];
}

/** Checks a list of typed numbers. What is out of order is said at the one being typed. */
export function readPoints(texts: readonly string[], typing: number | null): TypedPoints {
  const read = texts.map(readTyped);
  const problems: (string | null)[] = read.map((item) => ("problem" in item ? item.problem : null));
  const values = read.map((item) => ("value" in item ? item.value : Number.NaN));
  for (let index = 1; index < values.length; index += 1) {
    const [before, value] = [values[index - 1] as number, values[index] as number];
    // Not a number is told already.
    if (Number.isNaN(before) || Number.isNaN(value) || value > before) continue;
    if (typing === index - 1) problems[typing] ??= `Must be less than ${value}, the next one.`;
    else problems[index] ??= `Must be more than ${before}, the one before.`;
  }
  const fine = problems.every((problem) => problem === null) && rises(values);
  return { values: fine ? values : null, problems };
}
