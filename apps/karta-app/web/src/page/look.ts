/**
 * How a map's page looks (D-204), as custom properties: the brand's own variables
 * (brand/theme.css), which every part of the page is drawn with, and `--karta-…` for
 * the boxes (page.css). Properties go down the page by themselves, from the page to its
 * panels to their blocks, and own CSS can still change what they set.
 */
import type { PageLook } from "@karta/job-types/map-design";
import type { CSSProperties } from "react";
import { fontFamily } from "./fonts.ts";

type Rgb = readonly [number, number, number];

const MOSS = "#3f4a2a";
/** The accent on dark backgrounds, as in the brand's dark theme. */
const LIGHT_MOSS = "#a6b276";
const INK = "#3b2a20";
const PAPER = "#f6f0e5";

const rgb = (hex: string): Rgb => {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
};
const hex = (color: Rgb) =>
  `#${color.map((part) => Math.round(part).toString(16).padStart(2, "0")).join("")}`;

/** `share` of the first colour, 0 to 1, and the rest of the second. */
export function mix(first: string, second: string, share: number): string {
  const [a, b] = [rgb(first), rgb(second)];
  return hex([0, 1, 2].map((i) => (a[i] ?? 0) * share + (b[i] ?? 0) * (1 - share)) as never);
}

function luminance(color: string): number {
  const [r = 0, g = 0, b = 0] = rgb(color).map((part) => {
    const value = part / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG's contrast, 1 to 21. */
export function contrast(a: string, b: string): number {
  const [low = 0, high = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

/** What reads well on a colour. */
export function readable(background: string): string {
  const better = (a: string, b: string) =>
    contrast(a, background) >= contrast(b, background) ? a : b;
  const brand = better(INK, PAPER);
  return contrast(brand, background) >= 4.5 ? brand : better("#000000", "#ffffff");
}

/**
 * A look with those around it. A background of its own takes the text from around it only
 * where that can be read.
 */
export function insideLook(outer: PageLook, look: PageLook): PageLook {
  const { text, ...rest } = outer;
  const reads = !look.background || !text || contrast(text, look.background) >= 4.5;
  return { ...(reads ? outer : rest), ...look };
}

/** The colours a look ends up with. */
export function lookColors(look: PageLook) {
  const background = look.background ?? "#ffffff";
  const text = look.text ?? (look.background ? readable(background) : INK);
  const accent = look.accent ?? (contrast(MOSS, background) < 3 ? LIGHT_MOSS : MOSS);
  return { background, text, accent };
}

/** Towards the text until it reads well on the background. */
function readableAccent(accent: string, text: string, background: string): string {
  for (let share = 1; share > 0; share -= 0.2) {
    const color = mix(accent, text, share);
    if (contrast(color, background) >= 4.5) return color;
  }
  return text;
}

const NEUTRALS = {
  50: 0.03,
  100: 0.08,
  200: 0.16,
  300: 0.28,
  400: 0.45,
  500: 0.68,
  600: 0.77,
  700: 0.86,
  800: 0.93,
  900: 1,
  950: 1,
} as const;

/** Tailwind's sizes, for texts of 14 px. */
const SIZES = { xs: 12, sm: 14, base: 16, lg: 18, xl: 20, "2xl": 24, "3xl": 30 } as const;

const SHADOWS = {
  none: "none",
  s: "0 1px 3px rgb(0 0 0 / 0.2)",
  m: "0 4px 12px rgb(0 0 0 / 0.18)",
  l: "0 12px 32px rgb(0 0 0 / 0.28)",
} as const;

const px = (value: number | undefined) => (value === undefined ? undefined : `${value}px`);

/**
 * `outer` is what the looks around it say; `box` names the box's properties, as a block
 * has a box of its own inside its panel's.
 */
export function lookStyle(
  look: PageLook | undefined,
  outer: PageLook = {},
  box: "panel" | "block" = "panel",
): CSSProperties {
  if (!look) return {};
  const all = insideLook(outer, look);
  const style: Record<string, string | undefined> = {};
  const { background, text, accent } = lookColors(all);

  if (look.background || look.text || look.accent) {
    for (const [step, share] of Object.entries(NEUTRALS)) {
      style[`--color-neutral-${step}`] = mix(text, background, share);
    }
    const dark = luminance(background) < 0.18;
    const away = dark ? "#ffffff" : "#000000";
    const link = readableAccent(accent, text, background);
    Object.assign(style, {
      "--color-surface": background,
      "--color-primary-50": mix(accent, background, 0.08),
      "--color-primary-100": mix(accent, background, 0.16),
      "--color-primary-200": mix(accent, background, 0.3),
      "--color-primary-600": accent,
      "--color-primary-700": mix(accent, away, 0.85),
      "--color-primary-800": readableAccent(accent, text, mix(accent, background, 0.16)),
      "--color-on-primary": readable(accent),
      "--color-link": link,
      "--color-link-strong": mix(link, text, 0.6),
      color: text,
      colorScheme: dark ? "dark" : "light",
    });
  }
  if (look.background || look.opacity !== undefined) {
    const [r, g, b] = rgb(background);
    style[`--karta-${box}-background`] = `rgb(${r} ${g} ${b} / ${all.opacity ?? 100}%)`;
  }
  if (look.border || look.background) {
    style[`--karta-${box}-border`] = all.border ?? mix(text, background, 0.16);
  }
  Object.assign(style, {
    [`--karta-${box}-border-width`]: px(look.borderWidth),
    [`--karta-${box}-radius`]: px(look.radius),
    [`--karta-${box}-shadow`]: look.shadow && SHADOWS[look.shadow],
    [`--karta-${box}-blur`]: look.blur === undefined ? undefined : `blur(${look.blur}px)`,
    [`--karta-${box}-padding`]: px(look.padding),
    "--karta-gap": px(look.gap),
  });
  if (look.radius !== undefined) {
    // The small things in a round box are round too, within reason.
    style["--radius-md"] = `${Math.min(look.radius, 12)}px`;
    style["--radius-lg"] = `${Math.min(look.radius, 16)}px`;
  }
  const font = look.font && fontFamily(look.font);
  if (font) style["--font-sans"] = style.fontFamily = font;
  const heading = look.headingFont ? fontFamily(look.headingFont) : outer.headingFont ? null : font;
  if (heading) style["--font-heading"] = heading;
  if (look.fontSize) {
    for (const [name, size] of Object.entries(SIZES)) {
      style[`--text-${name}`] = `${Math.round((size * look.fontSize * 100) / 14) / 100}px`;
    }
    style.fontSize = `${look.fontSize}px`;
  }
  return Object.fromEntries(Object.entries(style).filter(([, value]) => value !== undefined));
}
