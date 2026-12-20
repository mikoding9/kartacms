/**
 * Contracts of the style service: assembling a MapLibre style from a basemap
 * and kartaCMS layers (D-027, D-028). Implemented in src/styles/assemble.ts and
 * src/styles/basemap-cache.ts.
 */
import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import type { CachedLayer } from "../catalog/cache.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";

export interface Basemap {
  id: string;
  name: string;
  type: "vector_style" | "raster_tiles";
  /** vector_style: URL of a MapLibre style. raster_tiles: an XYZ URL template with {z}/{x}/{y}. */
  url: string;
  attribution: string | null;
  isDefault: boolean;
}

/** One kartaCMS layer to draw, with its style and where its tiles are. */
export interface StyledLayer {
  layer: CachedLayer;
  spec: LayerStyleSpec;
  /** Tile URL template in MapLibre form, {z}/{x}/{y} placeholders, credentials already added. */
  tilesUrl: string;
}

export type BaseStyle =
  /** A remote vector style: used as the base document (its sprite, glyphs, sources). */
  | { kind: "vector"; basemap: Basemap; style: StyleSpecification; styleUrl: string }
  | { kind: "raster"; basemap: Basemap }
  /** No basemap, or it could not be fetched. */
  | { kind: "none"; reason?: "not_requested" | "unavailable" };

export interface AssembleInput {
  name: string;
  base: BaseStyle;
  /** Drawn in this order, above the basemap. */
  layers: StyledLayer[];
}

/** Remote basemap styles, cached in memory. */
export interface BasemapStyleCache {
  /** The parsed, checked style, or undefined if it cannot be had right now. Never throws. */
  get(url: string): Promise<{ style: StyleSpecification; styleUrl: string } | undefined>;
}
