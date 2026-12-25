/**
 * The catalogue owner's colour (D-199), as the shades the pages use. Mixed towards
 * white or black until they can be read, so a pale yellow can't hide a button:
 * - `primary-600` fills buttons and marks focus: 3:1 on the page, 4.5:1 with its text;
 * - `primary-700`, its hover, is also text: 4.5:1 on the page and with that text;
 * - 200 to 400, for borders and icons that only decorate, as clear as Karta's own;
 * - links 4.5:1 on every ground of theme.css, labels (800) 7:1 on their tint (50).
 */
type Rgb = readonly [number, number, number];

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
/** `surface` and the ground hardest to read on, from brand/theme.css. */
const LIGHT = { surface: "#ffffff", ground: "#f1e9da" };
const DARK = { surface: "#271f19", ground: "#271f19" };
/** Karta's green: the plain heading's ground without a colour of the owner's. */
const DEFAULT = "#3f4a2a";

const parse = (hex: string): Rgb => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];
const format = (rgb: Rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;

const mix = (a: Rgb, b: Rgb, share: number): Rgb => {
  const at = (i: 0 | 1 | 2) => Math.round(a[i] + (b[i] - a[i]) * share);
  return [at(0), at(1), at(2)];
};

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** The contrast of two `#rrggbb` colours (WCAG), 1 to 21. */
export const contrast = (a: string, b: string): number => ratio(parse(a), parse(b));

/** The colour, mixed towards `to` only as far as the contrast with `ground` needs. */
function mixUntil(colour: Rgb, ground: Rgb, to: Rgb, wanted: number): Rgb {
  for (let share = 0; share < 1; share += 0.005) {
    const mixed = mix(colour, to, share);
    if (ratio(mixed, ground) >= wanted) return mixed;
  }
  return to;
}

export type Shades = Record<string, string>;

export function shades(accent: string, dark: boolean): Shades {
  const own = parse(accent);
  const surface = parse((dark ? DARK : LIGHT).surface);
  const ground = parse((dark ? DARK : LIGHT).ground);
  const away = dark ? WHITE : BLACK;

  let fill: Rgb;
  let hover: Rgb;
  let text: Rgb;
  if (dark) {
    text = BLACK;
    fill = mixUntil(own, surface, WHITE, 4.6);
    hover = mix(fill, WHITE, 0.2);
  } else if (ratio(own, WHITE) >= 4.6) {
    text = WHITE;
    fill = own;
    hover = mix(own, BLACK, 0.2);
  } else {
    // Black text: the hover is as dark as still leaves 4.5:1 on both sides.
    text = BLACK;
    fill = mixUntil(own, surface, BLACK, 3);
    hover = mixUntil(own, surface, BLACK, 4.52);
  }
  const tint = (share: number) => mix(surface, fill, share);
  const faint = tint(dark ? 0.14 : 0.08);
  const clear = (share: number, wanted: number) =>
    format(mixUntil(tint(share), surface, away, wanted));
  const link = mixUntil(own, ground, away, 4.6);
  return {
    "on-primary": format(text),
    link: format(link),
    "link-strong": format(mix(link, away, 0.2)),
    "primary-50": format(faint),
    "primary-100": format(tint(0.16)),
    "primary-200": clear(0.3, 1.5),
    "primary-300": clear(0.5, 2),
    "primary-400": clear(0.7, 2.8),
    "primary-500": format(tint(0.85)),
    "primary-600": format(fill),
    "primary-700": format(hover),
    "primary-800": format(mixUntil(own, faint, away, 7)),
    "primary-900": format(mixUntil(own, faint, away, 10)),
    "primary-950": format(mixUntil(own, faint, away, 13)),
  };
}

/** The shades as CSS for the whole page; stronger than theme.css wherever it stands. */
export function accentCss(accent: string): string {
  const block = (selector: string, dark: boolean) =>
    `${selector}{${Object.entries(shades(accent, dark))
      .map(([name, value]) => `--color-${name}:${value}`)
      .join(";")}}`;
  return `${block(":root:root", false)}${block(":root:root.dark", true)}`;
}

/** The plain heading's ground: the colour, dark enough for white text (7:1). */
export const heroColour = (accent: string | null): string =>
  format(mixUntil(parse(accent ?? DEFAULT), WHITE, BLACK, 7));
