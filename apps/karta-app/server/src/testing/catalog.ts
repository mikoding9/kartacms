/** Catalog snapshots for tests. */
import type { BundledGlyphs } from "../assets/glyphs.js";
import type { CatalogSnapshot } from "../catalog/cache.js";

/** An empty snapshot, with the given parts replaced. */
export function snapshotOf(parts: Partial<CatalogSnapshot> = {}): CatalogSnapshot {
  return {
    layersById: new Map(),
    layersBySlug: new Map(),
    defaultStyles: new Map(),
    stylesByLayer: new Map(),
    basemaps: [],
    spriteSets: [],
    fonts: [],
    mapsById: new Map(),
    mapsBySlug: new Map(),
    apiKeysByHash: new Map(),
    permissionsByTeam: new Map(),
    remoteSecrets: new Map(),
    ...parts,
  };
}

/** No bundled fonts, as when the glyphs dir is missing. */
export const noBundledGlyphs: BundledGlyphs = {
  fonts: [],
  has: () => false,
  read: async () => undefined,
};

/** Services a test does not use: every method rejects. */
export function unusedService<T>(): T {
  return new Proxy(
    {},
    { get: () => () => Promise.reject(new Error("not used in this test")) },
  ) as T;
}
