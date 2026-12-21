import type { CachedFont, CachedSpriteSet } from "../catalog/cache.js";
import type { StyleAssets } from "./types.js";

/** The sprite id of a set in assembled styles: icons are `karta-<slug>:<icon>` (D-063). */
export function spriteId(slug: string): string {
  return `karta-${slug}`;
}

/** Public base URL of one build of a sprite set, without extension (MapLibre adds it). */
export function spriteUrl(pubBaseUrl: string, set: { slug: string; revision: number }): string {
  return `${pubBaseUrl}/sprites/${encodeURIComponent(set.slug)}/${set.revision}/sprite`;
}

/** kartaCMS's glyph URL template (D-064). */
export function glyphsUrl(pubBaseUrl: string): string {
  return `${pubBaseUrl}/fonts/{fontstack}/{range}.pbf`;
}

/**
 * The sprites, glyphs and fonts every assembled style gets, from the catalog
 * snapshot and the bundled fonts: no database query (D-044).
 */
export function styleAssets(
  snapshot: { spriteSets: readonly CachedSpriteSet[]; fonts: readonly CachedFont[] },
  options: { pubBaseUrl: string; bundledFonts: readonly string[] },
): StyleAssets {
  const base = options.pubBaseUrl.replace(/\/+$/, "");
  const uploaded = snapshot.fonts
    .map((f) => f.name)
    .filter((n) => !options.bundledFonts.includes(n));
  return {
    sprites: snapshot.spriteSets.map((s) => ({ id: spriteId(s.slug), url: spriteUrl(base, s) })),
    glyphs: glyphsUrl(base),
    fonts: [...options.bundledFonts, ...uploaded],
  };
}
