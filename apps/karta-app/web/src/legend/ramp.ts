/**
 * The colours between an `interpolate`'s stops, as MapLibre mixes them. The
 * page and the canvas only blend evenly between stops, so a ramp that bends is
 * given extra ones.
 */

/** Red, green, blue and alpha, 0 to 1. */
type Color = [number, number, number, number];

export interface Ramp {
  values: number[];
  outputs: string[];
}

/** The names a style is likely to use; a bending ramp with another one is not read. */
const NAMES: Record<string, string> = {
  black: "#000",
  white: "#fff",
  red: "#f00",
  green: "#008000",
  blue: "#00f",
  yellow: "#ff0",
  orange: "#ffa500",
  purple: "#800080",
  gray: "#808080",
  grey: "#808080",
  cyan: "#0ff",
  magenta: "#f0f",
  lime: "#0f0",
  transparent: "#0000",
};

/** Hex, `rgb()`, `hsl()` or a common name; null for anything else. */
export function parseColor(text: string): Color | null {
  const color = NAMES[text.toLowerCase()] ?? text.toLowerCase();
  if (color[0] === "#") {
    const digits = color.length < 6 ? color.replace(/[^#]/g, "$&$&") : color;
    const [r, g, b, a = 1] = (digits.match(/[\da-f]{2}/g) ?? []).map(
      (part) => Number.parseInt(part, 16) / 255,
    );
    return r === undefined || g === undefined || b === undefined ? null : [r, g, b, a];
  }
  const parts = color
    .slice(color.indexOf("(") + 1, -1)
    .replace("deg", "")
    .split(/[\s,/]+/)
    .filter(Boolean);
  const [x, y, z, w = "1"] = parts;
  if (x === undefined || y === undefined || z === undefined || parts.length > 4) return null;
  const share = (part: string, whole: number) =>
    part.endsWith("%") ? Number(part.slice(0, -1)) / 100 : Number(part) / whole;
  let rgb: number[] | null = null;
  if (color.startsWith("rgb")) rgb = [x, y, z].map((part) => share(part, 255));
  if (color.startsWith("hsl")) {
    const [s, l] = [share(y, 100), share(z, 100)];
    rgb = [0, 8, 4].map((n) => {
      const k = (((n + Number(x) / 30) % 12) + 12) % 12;
      return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    });
  }
  const all = rgb && [...rgb, share(w, 1)].map((part) => Math.min(1, Math.max(0, part)));
  return all?.every(Number.isFinite) ? (all as Color) : null;
}

const format = ([r, g, b, a]: Color) => {
  const byte = (part: number) => Math.round(Math.min(1, Math.max(0, part)) * 255);
  return `rgba(${byte(r)},${byte(g)},${byte(b)},${Number(a.toFixed(3))})`;
};

const mixed = (a: number[], b: number[], t: number) =>
  a.map((part, index) => part + ((b[index] as number) - part) * t) as Color;

// CIE Lab with a D50 white, as MapLibre's `interpolate-lab` and `-hcl` use it.
const WHITE = [0.96422, 1, 0.82521] as const;
const EDGE = 6 / 29;

function toLab([r, g, b, alpha]: Color): Color {
  const [lr, lg, lb] = [r, g, b].map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  const f = (t: number) => (t > EDGE ** 3 ? Math.cbrt(t) : t / (3 * EDGE * EDGE) + 4 / 29);
  const y = f(0.2225045 * lr + 0.7168786 * lg + 0.0606169 * lb);
  const grey = r === g && g === b;
  const x = grey ? y : f((0.4360747 * lr + 0.3850649 * lg + 0.1430804 * lb) / WHITE[0]);
  const z = grey ? y : f((0.0139322 * lr + 0.0971045 * lg + 0.7141733 * lb) / WHITE[2]);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z), alpha];
}

function fromLab([l, a, b, alpha]: Color): Color {
  const f = (t: number) => (t > EDGE ? t ** 3 : 3 * EDGE * EDGE * (t - 4 / 29));
  const middle = (l + 16) / 116;
  const x = WHITE[0] * f(middle + a / 500);
  const y = f(middle);
  const z = WHITE[2] * f(middle - b / 200);
  const c = (t: number) => (t <= 0.00304 ? 12.92 * t : 1.055 * t ** (1 / 2.4) - 0.055);
  return [
    c(3.1338561 * x - 1.6168667 * y - 0.4906146 * z),
    c(-0.9787684 * x + 1.9161415 * y + 0.033454 * z),
    c(0.0719453 * x - 0.2289914 * y + 1.4052427 * z),
    alpha,
  ];
}

/** Lab in polar form; no hue for a grey. */
function toHcl(color: Color): [hue: number | null, ...rest: [number, number, number]] {
  const [l, a, b, alpha] = toLab(color);
  const chroma = Math.hypot(a, b);
  const hue = (Math.atan2(b, a) * 180) / Math.PI;
  return [Math.round(chroma * 10_000) ? (hue + 360) % 360 : null, chroma, l, alpha];
}

function mixHcl(from: Color, to: Color, t: number): Color {
  const [h0, c0, l0, a0] = toHcl(from);
  const [h1, c1, l1, a1] = toHcl(to);
  const start = h0 ?? h1 ?? 0;
  let turn = (h1 ?? start) - start;
  if (turn > 180) turn -= 360;
  else if (turn < -180) turn += 360;
  const hue = ((start + turn * t) * Math.PI) / 180;
  let [chroma, light, alpha] = mixed([c0, l0, a0], [c1, l1, a1], t) as unknown as [
    number,
    number,
    number,
  ];
  // MapLibre keeps the colour's chroma on the way to black.
  if (h1 === null && h0 !== null && (l1 === 0 || l1 === 1)) chroma = c0;
  if (h0 === null && h1 !== null && (l0 === 0 || l0 === 1)) chroma = c1;
  return fromLab([light, Math.cos(hue) * chroma, Math.sin(hue) * chroma, alpha]);
}

/** Extra stops in each part of a bending ramp, fewer when it has many parts. */
const piecesFor = (parts: number) => Math.max(2, Math.min(24, Math.floor(600 / parts)));

/** Points of the way between two stops, `gap` apart: how far along, and how much of the second. */
type Curve = (gap: number, pieces: number) => [at: number, t: number][] | null;

/** Close to both ends too: an HCL ramp jumps to black there. */
const steps = (pieces: number) => [
  0.001,
  ...Array.from({ length: pieces - 1 }, (_, i) => (i + 1) / pieces),
  0.999,
];

function curveOf(type: unknown): Curve | null {
  if (!Array.isArray(type)) return null;
  const [name, ...args] = type;
  if (name === "linear" || (name === "exponential" && args[0] === 1)) {
    return (_gap, pieces) => steps(pieces).map((t) => [t, t]);
  }
  if (!args.every((arg): arg is number => typeof arg === "number" && Number.isFinite(arg))) {
    return null;
  }
  const [a, b, c, d] = args;
  if (name === "exponential" && a !== undefined && a > 0) {
    return (gap, pieces) => {
      const growth = a ** gap - 1;
      // Too steep for a number: MapLibre has none either.
      if (!Number.isFinite(growth) || growth === 0) return null;
      // Even in colour, for the steep end, and even in value, for the long flat one.
      return steps(pieces)
        .flatMap((step): [number, number][] => [
          [Math.log(1 + step * growth) / Math.log(a) / gap, step],
          [step, (a ** (step * gap) - 1) / growth],
        ])
        .sort((p, q) => p[0] - q[0]);
    };
  }
  if (name === "cubic-bezier" && a !== undefined && b !== undefined) {
    if (c === undefined || d === undefined || ![a, b, c, d].every((n) => n >= 0 && n <= 1)) {
      return null;
    }
    const along = (p: number, q: number, s: number) =>
      3 * p * s * (1 - s) ** 2 + 3 * q * s * s * (1 - s) + s ** 3;
    return (_gap, pieces) => steps(pieces).map((s) => [along(a, c, s), along(b, d, s)]);
  }
  return null;
}

/**
 * The ramp with the stops an even blend needs to look like MapLibre's; null
 * when it cannot be worked out.
 */
export function bendRamp(operator: string, type: unknown, ramp: Ramp): Ramp | null {
  const curve = curveOf(type);
  if (!curve) return null;
  const straight = Array.isArray(type) && (type[0] === "linear" || type[1] === 1);
  const mix =
    operator === "interpolate"
      ? (from: Color, to: Color, t: number) => mixed(from, to, t)
      : operator === "interpolate-lab"
        ? (from: Color, to: Color, t: number) => fromLab(mixed(toLab(from), toLab(to), t))
        : mixHcl;
  const colors = ramp.outputs.map(parseColor);
  const pieces = piecesFor(ramp.values.length - 1);
  const values = [ramp.values[0] as number];
  const outputs = [ramp.outputs[0] as string];
  for (let i = 1; i < ramp.values.length; i += 1) {
    const [from, to] = [colors[i - 1], colors[i]];
    const [low, high] = [ramp.values[i - 1] as number, ramp.values[i] as number];
    const even = straight && operator === "interpolate";
    const same = ramp.outputs[i - 1] === ramp.outputs[i];
    // The page blends colours weighted by their alpha; MapLibre does not.
    if (!same && !(even && (!from || !to || from[3] === to[3]))) {
      const points = from && to && curve(high - low, pieces);
      if (!points) return null;
      for (const [at, t] of points) {
        const value = low + at * (high - low);
        if (!(value > (values.at(-1) as number) && value < high)) continue;
        values.push(value);
        outputs.push(format(mix(from, to, t)));
      }
    }
    values.push(high);
    outputs.push(ramp.outputs[i] as string);
  }
  return { values, outputs };
}
