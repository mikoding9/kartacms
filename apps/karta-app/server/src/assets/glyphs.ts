/**
 * Glyphs (D-064): the bundled fonts, read from disk, and the rules every glyph
 * request follows. Uploaded fonts are read from storage by the /pub route,
 * through the catalog snapshot.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** apps/karta-app/server/glyphs, from src/assets or dist/assets alike (gitignored). */
export const DEFAULT_GLYPHS_DIR = fileURLToPath(new URL("../../glyphs", import.meta.url));

/** The 256 standard ranges: 0-255, 256-511, ..., 65280-65535. */
export const GLYPH_RANGES: readonly string[] = Array.from(
  { length: 256 },
  (_, i) => `${i * 256}-${i * 256 + 255}`,
);
const RANGE_SET = new Set(GLYPH_RANGES);

/** True for one of the 256 standard ranges, written exactly as `<start>-<end>`. */
export function isGlyphRange(range: string): boolean {
  return /^\d+-\d+$/.test(range) && RANGE_SET.has(range);
}

/**
 * The font names of a MapLibre font stack, as in `/fonts/{fontstack}/...`:
 * comma-separated, already URL-decoded. Empty names are dropped.
 */
export function parseFontStack(fontstack: string): string[] {
  return fontstack
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n.length > 0);
}

export interface BundledGlyphs {
  /** Font-stack names, sorted. */
  readonly fonts: readonly string[];
  has(font: string): boolean;
  /** The PBF of one range, or undefined if the font or the file is missing. */
  read(font: string, range: string): Promise<Uint8Array | undefined>;
}

/**
 * Lists the bundled fonts in `dir`: each subdirectory holding `0-255.pbf` is a
 * font, named after the directory. A missing dir means no bundled fonts, with
 * a warning: the app still starts (D-064).
 */
export function loadBundledGlyphs(
  dir: string = DEFAULT_GLYPHS_DIR,
  log: (message: string) => void = () => {},
): BundledGlyphs {
  let fonts: string[] = [];
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    log(
      `No bundled glyphs at ${dir}: labels need an uploaded font or a vector basemap. ` +
        "Run scripts/build-glyphs.sh, or set KARTA_GLYPHS_DIR.",
    );
  } else {
    fonts = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "0-255.pbf")))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
    if (fonts.length === 0) log(`The glyphs dir ${dir} holds no fonts.`);
  }
  const known = new Set(fonts);
  return {
    fonts,
    has: (font) => known.has(font),
    async read(font, range) {
      // Only names read from the dir and standard ranges ever reach the path.
      if (!known.has(font) || !RANGE_SET.has(range)) return undefined;
      try {
        return await readFile(join(dir, font, `${range}.pbf`));
      } catch {
        return undefined;
      }
    },
  };
}
